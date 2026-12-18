/**
 * k6 option builders.
 *
 * One open-loop scenario per phase. The arrival envelope comes from the
 * seeded shape (schedule.js); the dispatcher chooses the family per iteration
 * from the weight window, so the arrival rate never depends on responses.
 */

import { buildK6Stages, buildRampStages } from './schedule.js';

const DEFAULT_GRACEFUL_STOP = '30s';

export function buildCombinedScenario({ shape, phase = 'combined_full', profile = 'full_ramp', platform = 'mock' } = {}) {
  const { startRate, timeUnit, stages, preAllocatedVUs, maxVUs } = buildK6Stages(shape);
  return {
    executor: 'ramping-arrival-rate',
    startRate,
    timeUnit,
    stages,
    preAllocatedVUs,
    maxVUs,
    gracefulStop: DEFAULT_GRACEFUL_STOP,
    tags: { phase, profile, platform },
  };
}

export function buildFocusedScenario({ shape, phase = 'checkout_admin_focus', profile = 'focused_ramp', platform = 'mock' } = {}) {
  return {
    ...buildCombinedScenario({ shape, phase, profile, platform }),
    tags: { phase, profile, platform },
  };
}

/** Generic ramp support: one family, explicit stages. */
export function buildRampScenario({
  family, fromRps = 1, toRps = 10, durationSeconds = 300, stepSeconds = 60, mode = 'step',
  preAllocatedVUs = 10, maxVUs = 50, phase = 'ramp', platform = 'mock',
} = {}) {
  return {
    executor: 'ramping-arrival-rate',
    startRate: Math.max(0.1, fromRps),
    timeUnit: '1s',
    stages: buildRampStages({ fromRps, toRps, durationSeconds, stepSeconds, mode }),
    preAllocatedVUs,
    maxVUs,
    gracefulStop: DEFAULT_GRACEFUL_STOP,
    tags: { phase, family, platform },
  };
}

/**
 * Thresholds for the SLO. Only reference metric names the k6 script defines.
 * Per-family latency is a Trend; error and 5xx rates are Rate metrics.
 */
export function buildThresholds({ slo, families = [] } = {}) {
  const thresholds = {
    'bench_unexpected_error_rate': [`rate<${slo.unexpectedErrorRate}`],
    'bench_http_5xx_rate': [`rate<=${slo.sustained5xx}`],
  };
  for (const family of families) {
    thresholds[`bench_family_duration_ms{family:${family}}`] = [`p(95)<${slo.p95Ms}`];
  }
  return thresholds;
}

/** Complete k6 options object. */
export function buildOptions({ scenarios, slo, families = [], extra = {} } = {}) {
  return {
    scenarios,
    thresholds: buildThresholds({ slo, families }),
    summaryTrendStats: ['avg', 'min', 'med', 'max', 'p(50)', 'p(95)', 'p(99)'],
    ...extra,
  };
}

/** Family names used by a scenario set (for thresholds). */
export function familiesForScenarioSet(scenarioSet = {}) {
  const families = new Set();
  for (const scenario of Object.values(scenarioSet)) {
    if (scenario.tags?.family) families.add(scenario.tags.family);
  }
  return [...families];
}
