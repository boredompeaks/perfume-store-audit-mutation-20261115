/**
 * Metric contract.
 *
 * The registry interface is deliberately tiny so the same recording code runs
 * under k6 (k6/metrics objects) and under Node tests (in-memory aggregation):
 *
 *   registry.trend(name, value, tags)
 *   registry.counter(name, value, tags)
 *   registry.rate(name, value, tags)   // value 0 or 1
 *   registry.gauge(name, value, tags)
 *
 * Names are stable; the operation/family/outcome dimensions live in tags.
 */

import { summarize } from './stats.js';
import { OUTCOMES, isUnexpected } from './classify.js';

export const METRIC_NAMES = Object.freeze({
  OP_DURATION: 'bench_op_duration_ms',
  OP_OUTCOME: 'bench_op_outcome',
  FAMILY_DURATION: 'bench_family_duration_ms',
  FAMILY_OUTCOME: 'bench_family_outcome',
  ITERATION: 'bench_iteration',
  HTTP_STATUS: 'bench_http_status',
  UNEXPECTED_ERROR_RATE: 'bench_unexpected_error_rate',
  HTTP_5XX_RATE: 'bench_http_5xx_rate',
  ORDERS_COMPLETED: 'bench_orders_completed',
  THINK_TIME: 'bench_think_time_ms',
  SCHEDULE_RPS: 'bench_schedule_rps',
  ADAPTER_RETRY: 'bench_adapter_retry',
});

/**
 * Families that describe setup/meta/lifecycle/platform initialization rather
 * than measured workload. Adapters have historically used every one of these
 * names for their `init` probes, so all of them are treated as setup traffic.
 */
export const SETUP_FAMILIES = Object.freeze(['setup', 'meta', 'lifecycle', 'platform']);

export function isSetupFamily(family) {
  return SETUP_FAMILIES.includes(String(family));
}

/**
 * A dispatch is skipped (N/A) when it did no measurable workload: a capability
 * gap, or an expected negative that failed before issuing any HTTP request.
 */
export function isSkippedOutcome(outcome, { httpRequests, preHttp = false } = {}) {
  if (outcome === OUTCOMES.CAPABILITY_GAP) return true;
  if (outcome === OUTCOMES.EXPECTED_NEGATIVE && (preHttp || httpRequests === 0)) return true;
  return false;
}

function keyOf(name, tags) {
  return `${name}${JSON.stringify(Object.entries(tags || {}).sort())}`;
}

/** In-memory registry used by Node tests, the collector and the conformance CLI. */
export function createMemoryRegistry({ maxSamplesPerKey = 100000 } = {}) {
  const trends = new Map();
  const counters = new Map();
  const rates = new Map();
  const gauges = new Map();
  const bump = (map, name, tags, value, merge) => {
    const key = keyOf(name, tags);
    const entry = map.get(key) || { name, tags: { ...tags }, values: [], count: 0, sum: 0, last: 0 };
    merge(entry, value);
    map.set(key, entry);
  };
  const registry = {
    trend(name, value, tags = {}) {
      bump(trends, name, tags, value, (entry, sample) => {
        if (entry.values.length < maxSamplesPerKey) entry.values.push(sample);
        entry.count += 1;
        entry.sum += sample;
      });
    },
    counter(name, value = 1, tags = {}) {
      bump(counters, name, tags, value, (entry, sample) => {
        entry.count += sample;
      });
    },
    rate(name, value, tags = {}) {
      bump(rates, name, tags, value ? 1 : 0, (entry, sample) => {
        entry.count += 1;
        entry.sum += sample;
      });
    },
    gauge(name, value, tags = {}) {
      bump(gauges, name, tags, value, (entry, sample) => {
        entry.last = sample;
      });
    },
    snapshot() {
      const serialize = (map, transform) => Object.fromEntries(
        [...map.entries()].map(([key, entry]) => [key, transform(entry)]),
      );
      return {
        trends: serialize(trends, (entry) => ({ name: entry.name, tags: entry.tags, ...summarize(entry.values), samples: entry.values.length })),
        counters: serialize(counters, (entry) => ({ name: entry.name, tags: entry.tags, count: entry.count })),
        rates: serialize(rates, (entry) => ({ name: entry.name, tags: entry.tags, count: entry.count, ones: entry.sum, rate: entry.count ? entry.sum / entry.count : 0 })),
        gauges: serialize(gauges, (entry) => ({ name: entry.name, tags: entry.tags, value: entry.last })),
      };
    },
  };
  return registry;
}

/**
 * Record one dispatched operation into any registry.
 *
 * Capability gaps and pre-HTTP expected negatives are recorded only in the
 * operation-level outcome (tagged `skipped=true`), never in the family
 * duration/outcome/iteration trends. Otherwise a platform that does no work
 * would contribute near-zero durations and improve its family p95.
 */
export function recordOperation(registry, {
  platform, phase = 'combined', family, operation, route = '', step = 'request', durationMs, outcome,
  httpRequests, preHttp, skipped,
}) {
  const setup = isSetupFamily(family);
  const isSkipped = setup || (skipped === undefined
    ? isSkippedOutcome(outcome, { httpRequests, preHttp })
    : Boolean(skipped));
  const tags = { platform, phase, family: family || 'unspecified', operation: operation || 'unspecified', route: route || '', step: step || 'request' };
  registry.trend(METRIC_NAMES.OP_DURATION, Math.max(0, Number(durationMs) || 0), tags);
  registry.counter(METRIC_NAMES.OP_OUTCOME, 1, {
    ...tags,
    outcome,
    ...(isSkipped ? { skipped: 'true', status: 'N/A' } : {}),
  });
  if (isSkipped) return tags;
  registry.trend(METRIC_NAMES.FAMILY_DURATION, Math.max(0, Number(durationMs) || 0), {
    platform, phase, family: tags.family,
  });
  registry.counter(METRIC_NAMES.FAMILY_OUTCOME, 1, { platform, phase, family: tags.family, outcome });
  registry.rate(METRIC_NAMES.UNEXPECTED_ERROR_RATE, isUnexpected(outcome) ? 1 : 0, {
    platform, phase, family: tags.family,
  });
  registry.counter(METRIC_NAMES.ITERATION, 1, { platform, phase, family: tags.family });
  return tags;
}

export function recordHttpStatus(registry, { platform, phase, family, operation, route, status }) {
  // Setup/meta/lifecycle/platform init traffic is not workload and must not
  // feed the status counts used by the 5xx SLO.
  if (isSetupFamily(family)) return;
  registry.counter(METRIC_NAMES.HTTP_STATUS, 1, {
    platform, phase, family, operation, route, status: String(status),
  });
  registry.rate(METRIC_NAMES.HTTP_5XX_RATE, Number(status) >= 500 ? 1 : 0, { platform, phase, family });
}

/**
 * Feed adapter HTTP statuses observed behind the runner driver into the same
 * status/5xx metrics the k6 HTTP bridge uses. In driver mode the driver POST is
 * the only request k6 sees, so without this the platform's own 5xx responses
 * would be invisible to the SLO.
 */
export function recordAdapterHttpStatuses(registry, { platform, phase, family, operation, route, statuses = [] }) {
  for (const status of Array.isArray(statuses) ? statuses : []) {
    const number = Number(status);
    if (!Number.isFinite(number)) continue;
    recordHttpStatus(registry, { platform, phase, family, operation, route, status: number });
  }
}

/** Record the uniform auth retry policy the driver applied to a dispatch. */
export function recordAdapterRetry(registry, { platform, phase, family, operation, retry = {} }) {
  registry.counter(METRIC_NAMES.ADAPTER_RETRY, 1, {
    platform,
    phase,
    family: family || 'unspecified',
    operation: operation || 'unspecified',
    policy: retry.policy || 'none',
    attempts: String(retry.attempts ?? 1),
    refreshed: String(Boolean(retry.refreshed)),
  });
}

export function recordThinkTime(registry, { platform, phase, thinkTimeMs }) {
  registry.trend(METRIC_NAMES.THINK_TIME, thinkTimeMs, { platform, phase });
}

export function recordOrderCompleted(registry, { platform, phase, family }) {
  registry.counter(METRIC_NAMES.ORDERS_COMPLETED, 1, { platform, phase, family });
}

export function recordScheduleRps(registry, { platform, phase, second, rps }) {
  registry.gauge(METRIC_NAMES.SCHEDULE_RPS, rps, { platform, phase, second: String(second) });
}

export { OUTCOMES };
