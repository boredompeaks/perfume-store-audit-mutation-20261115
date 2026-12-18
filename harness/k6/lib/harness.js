/**
 * k6 glue: metrics, tagged HTTP bridge, adapter handle and iteration runtime.
 *
 * All workload logic lives in harness/src (pure, testable in Node). This file
 * only adapts it to k6 APIs. No platform-specific code.
 */

import http from 'k6/http';
import { sleep } from 'k6';
import * as execution from 'k6/execution';
import { Trend, Counter, Rate, Gauge } from 'k6/metrics';

import { parseLooseYaml } from '../../src/yaml.js';
import { loadMatrix, validateMatrix } from '../../src/matrix.js';
import { buildLoadShape, selectIteration, shapeMetadata, rateAt } from '../../src/schedule.js';
import { buildOptions, buildCombinedScenario, buildFocusedScenario, buildRampScenario } from '../../src/scenarios.js';
import { createDispatcher } from '../../src/dispatch.js';
import {
  METRIC_NAMES, recordOperation, recordHttpStatus, recordThinkTime, recordScheduleRps, recordOrderCompleted,
  recordAdapterHttpStatuses, recordAdapterRetry, isSetupFamily,
} from '../../src/metrics.js';
import { classifyHttpStatus, OUTCOMES } from '../../src/classify.js';
import { encodeTags, normalizeTags, TAG_HEADER } from '../../src/tags.js';
import { buildCtx } from '../../src/ctx.js';
import { createMockAdapter } from '../../src/mock-adapter.js';
import { buildFuzzPlan, materializeFuzzCase, caseForOperation } from '../../src/fuzz.js';
import { buildVerdict, boundedJson, validateVerdict, emptyInvariants } from '../../src/verdict.js';
import { CANONICAL_DATASET } from '../../src/dataset.js';
import { createVuStateStore, createSessionState, argsForOperation, absorbRecord } from '../../src/session.js';
import { prerequisiteOperations, noteFailedOperation } from '../../src/prerequisites.js';
import {
  parseHandleManifest, defaultHandleManifest, validateHandleManifest, stateFromHandleManifest,
} from '../../src/handles.js';
import { normalizePaymentResult } from '../../src/payment.js';
import { normalizeAdminResult } from '../../src/admin.js';
import { argsForOperationPool } from '../../src/operation-args.js';
import { DEFAULT_PAGE_SIZE } from '../../src/pagination.js';

const VALID_PLATFORMS = new Set(['cartwright', 'saleor', 'medusa', 'bagisto', 'woocommerce']);

// k6 < 2 exposed the scenario through `exec.scenario`; k6 2.x exports it
// directly as `scenario`. Reading it outside a VU context throws, so resolve
// lazily from the VU code path only.
function iterationInTest() {
  try {
    const scenario = execution.scenario || execution.exec?.scenario;
    return scenario?.iterationInTest;
  } catch {
    return undefined;
  }
}

// One state object per VU. k6 gives every VU its own JS runtime, and the key
// keeps the store isolated even when a runtime is reused in tests.
const vuStates = createVuStateStore();

function currentVuId() {
  try {
    const vu = execution.vu || execution.exec?.vu;
    return vu?.idInTest ?? vu?.idInInstance ?? 0;
  } catch {
    return 0;
  }
}

function nonSecretEnv(env = {}) {
  const secret = /(password|passwd|secret|token|authorization|api[-_]?key|consumer[-_]?key|credential|cookie)/i;
  return Object.fromEntries(
    Object.entries(env).filter(([key]) => /^(BENCH_|PLATFORM$|ADAPTER_DRIVER_URL$)/.test(key) || !secret.test(key)),
  );
}

/** Parse the repository matrix. The caller (a k6 entrypoint) is responsible for
 * reading matrix.yaml with open(), because open() paths are resolved relative
 * to the entrypoint file.
 */
export function matrixFromText(text) {
  return loadMatrix(text);
}

function createK6Registry() {
  const trends = {};
  const counters = {};
  const rates = {};
  const gauges = {};
  const get = (map, name, Ctor) => {
    if (!map[name]) map[name] = new Ctor(name);
    return map[name];
  };
  const registry = {
    trend: (name, value, tags) => get(trends, name, Trend).add(value, tags),
    counter: (name, value, tags) => get(counters, name, Counter).add(value, tags),
    rate: (name, value, tags) => get(rates, name, Rate).add(value, tags),
    gauge: (name, value, tags) => get(gauges, name, Gauge).add(value, tags),
  };
  // Metrics referenced by thresholds must exist in the init context.
  get(trends, METRIC_NAMES.OP_DURATION, Trend);
  get(trends, METRIC_NAMES.FAMILY_DURATION, Trend);
  get(trends, METRIC_NAMES.THINK_TIME, Trend);
  get(counters, METRIC_NAMES.OP_OUTCOME, Counter);
  get(counters, METRIC_NAMES.FAMILY_OUTCOME, Counter);
  get(counters, METRIC_NAMES.ITERATION, Counter);
  get(counters, METRIC_NAMES.HTTP_STATUS, Counter);
  get(counters, METRIC_NAMES.ORDERS_COMPLETED, Counter);
  // The driver reports its auth-retry policy on every dispatch; k6 only allows
  // metrics to be created in the init context, so this must exist up front.
  get(counters, METRIC_NAMES.ADAPTER_RETRY, Counter);
  get(rates, METRIC_NAMES.UNEXPECTED_ERROR_RATE, Rate);
  get(rates, METRIC_NAMES.HTTP_5XX_RATE, Rate);
  get(gauges, METRIC_NAMES.SCHEDULE_RPS, Gauge);
  return registry;
}

function averageRps(shape) {
  if (!shape?.segments?.length) return 0;
  const arrivals = shape.segments.reduce((sum, segment) => sum + segment.rps * (segment.endSecond - segment.startSecond), 0);
  return arrivals / Math.max(1, shape.totalSeconds);
}

function headerGetter(headers = {}) {
  return (name) => {
    const wanted = String(name).toLowerCase();
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() === wanted) return value;
    }
    return null;
  };
}

/**
 * k6 HTTP bridge with uniform tags. Returns a fetch-compatible object so
 * adapters written against fetch and adapters written against k6 both work.
 */
export function createTaggedHttp({ platform, phase, family, operation, route, step, onTags, registry }) {
  return function taggedHttp(url, init = {}) {
    const tags = normalizeTags({
      platform,
      phase,
      family,
      operation,
      route,
      step,
      ...(init.tags || {}),
    });
    if (typeof onTags === 'function') onTags(tags);
    const params = {
      headers: { ...(init.headers || {}), [TAG_HEADER]: encodeTags(tags) },
      tags,
      timeout: init.timeout || '60s',
      redirects: init.redirects ?? 0,
    };
    const method = String(init.method || 'GET').toUpperCase();
    const body = init.body === undefined || init.body === null ? null : init.body;
    const res = method === 'GET' || method === 'HEAD'
      ? http.request(method, url, null, params)
      : http.request(method, url, body, params);
    // Setup/meta/lifecycle/platform probes are excluded from the status and
    // 5xx metrics that feed the SLO.
    const effectiveFamily = tags.family || family;
    if (!isSetupFamily(effectiveFamily)) {
      registry.counter(METRIC_NAMES.HTTP_STATUS, 1, { ...tags, status: String(res.status) });
      registry.rate(METRIC_NAMES.HTTP_5XX_RATE, Number(res.status) >= 500 ? 1 : 0, { platform, phase, family: effectiveFamily });
    }
    const get = headerGetter(res.headers);
    return {
      status: res.status,
      ok: res.status >= 200 && res.status < 300,
      headers: { get, getSetCookie: () => (get('set-cookie') ? [get('set-cookie')] : []) },
      text: async () => res.body ?? '',
      json: async () => {
        try {
          return JSON.parse(res.body ?? '{}');
        } catch {
          return null;
        }
      },
      url: res.url,
      timings: res.timings,
      k6: res,
    };
  };
}

/**
 * Driver-mode bridge: the adapter's HTTP statuses and retry policy travel in
 * the driver response body, so replay them into the shared metrics.
 */
function recordDriverResultMetrics(registry, body, tags) {
  if (!body || typeof body !== 'object') return;
  recordAdapterHttpStatuses(registry, { ...tags, statuses: body.httpStatuses });
  if (body.retry) recordAdapterRetry(registry, { ...tags, retry: body.retry });
}

function reviveError(payload) {
  const error = new Error(payload?.message || 'adapter driver error');
  error.name = payload?.name || 'AdapterDriverError';
  error.code = payload?.code;
  error.status = payload?.status;
  error.expected = payload?.expected;
  return error;
}

/**
 * Adapter handle.
 *   mock  (default) in-process mock adapter, no network
 *   driver          generic HTTP adapter driver supplied by the runner
 */
export function createAdapterHandle({ platform, phase, family, operation, httpImpl, onDriverResult = null }) {
  if (!platform || platform === 'mock') {
    return createMockAdapter({ platform: 'mock' });
  }
  const driverUrl = __ENV.ADAPTER_DRIVER_URL;
  if (!driverUrl) {
    throw new Error(
      `no adapter for platform "${platform}" inside k6: set ADAPTER_DRIVER_URL (runner adapter driver) or PLATFORM=mock`,
    );
  }
  return {
    platform,
    version: __ENV.ADAPTER_VERSION || 'driver',
    // The driver owns the real capability manifest. Advertise every operation
    // as present so the dispatcher forwards it; the adapter still raises a
    // typed capability gap for operations it does not support.
    operations: new Proxy({}, { get: () => () => {} }),
    capabilities: {},
    invoke: async (name, ctxArg, ...args) => {
      const dispatchFamily = name === 'init' ? 'setup' : family;
      const tags = normalizeTags({ platform, phase, family: dispatchFamily, operation: name, route: 'adapter-driver', step: 'invoke' });
      const vuId = currentVuId();
      const response = http.post(driverUrl, JSON.stringify({
        platform,
        operation: name,
        args,
        phase,
        family: dispatchFamily,
        pageSize: DEFAULT_PAGE_SIZE,
        vuId,
        sessionId: String(vuId),
        iteration: iterationInTest(),
      }), {
        headers: { 'content-type': 'application/json' },
        tags,
        timeout: '60s',
      });
      if (response.status >= 400) throw reviveError({ status: response.status, message: `driver HTTP ${response.status}` });
      const body = response.json() || {};
      if (typeof onDriverResult === 'function') {
        onDriverResult(body, {
          platform,
          phase,
          family: dispatchFamily,
          operation: name,
          route: 'adapter-driver',
        });
      }
      if (body.error) throw reviveError(body.error);
      return body.result;
    },
  };
}

function genericArgs(operation, state, productPool = 'cold') {
  if (operation === 'login' && __ENV.BENCH_CUSTOMER_PASSWORD) {
    state.customerPassword = __ENV.BENCH_CUSTOMER_PASSWORD;
  }
  return argsForOperationPool(operation, state, { productPool });
}

/** Apply the shared logical result envelope after a successful dispatch. */
function normalizeDispatchResult(record, operationArgs = []) {
  if (!record || !record.ok) return record;
  if (record.operation === 'pay') {
    record.result = normalizePaymentResult(record.result || {});
  } else if (record.operation === 'adminRead' || record.operation === 'adminMutate') {
    const params = operationArgs[1] || {};
    record.result = normalizeAdminResult(record.operation, record.result || {}, {
      resource: params.resource ?? 'orders',
      action: params.action ?? 'order.cancel',
      targetId: params.targetId ?? null,
    });
  }
  return record;
}

/**
 * Resolve canonical handles for the active platform. A real platform run must
 * supply the seed manifest (BENCH_HANDLES_JSON or the runtime option); mock
 * runs fall back to the canonical logical vocabulary.
 */
function resolveRunHandleManifest({ platform, handles = null, handlesText = null }) {
  const input = handles ?? handlesText ?? (typeof __ENV === 'object' ? __ENV.BENCH_HANDLES_JSON : null) ?? null;
  let manifest = parseHandleManifest(input, { platform });
  if (!manifest) {
    if (platform !== 'mock') {
      throw new Error(`no handle manifest for platform ${platform}: run the dataset seed or set BENCH_HANDLES_JSON`);
    }
    manifest = defaultHandleManifest(platform);
  }
  const validation = validateHandleManifest(manifest, { platform: platform === 'mock' ? null : platform });
  if (!validation.valid) {
    throw new Error(`invalid handle manifest for ${platform}: ${validation.errors.join('; ')}`);
  }
  return manifest;
}

function baseStateFromHandles({ platform, handles = null, handlesText = null }) {
  const manifest = resolveRunHandleManifest({ platform, handles, handlesText });
  return stateFromHandleManifest(manifest, {
    customerEmail: (typeof __ENV === 'object' && __ENV.BENCH_CUSTOMER_EMAIL) || 'bench-customer-00001@example.invalid',
    ...(typeof __ENV === 'object' && __ENV.BENCH_CUSTOMER_USERNAME ? { customerUsername: __ENV.BENCH_CUSTOMER_USERNAME } : {}),
    ...(typeof __ENV === 'object' && __ENV.BENCH_CUSTOMER_LOGIN ? { customerLogin: __ENV.BENCH_CUSTOMER_LOGIN } : {}),
  });
}

function buildVerdictFromMetrics(data, { platform, version, profile, family, shape }) {
  const metrics = data.metrics || {};
  const aggregate = metrics['bench_family_duration_ms'];
  if (!aggregate) return null;
  const values = aggregate.values || {};
  const unexpectedRate = Number(metrics['bench_unexpected_error_rate']?.values?.rate || 0);
  const fiveXxRate = Number(metrics['bench_http_5xx_rate']?.values?.rate || 0);
  const iterations = Number(metrics['bench_iteration']?.values?.count || 0);
  const runSeconds = Math.max(1, Number(data.state?.testRunDurationMs || 0) / 1000);
  const step = {
    offered_rps: Math.round(averageRps(shape) * 1000) / 1000,
    achieved_rps: Math.round((iterations / runSeconds) * 1000) / 1000,
    p50_ms: Number(values.med ?? values['p(50)'] ?? 0),
    p95_ms: Number(values['p(95)'] ?? 0),
    p99_ms: Number(values['p(99)'] ?? 0),
    errors: { unexpected_error_rate: unexpectedRate, http_5xx_rate: fiveXxRate },
    status_counts: {},
  };
  const verdict = buildVerdict({
    runId: __ENV.BENCH_RUN_ID || `${platform}-${Date.now()}`,
    platform,
    version: version || 'unknown',
    profile: profile === 'tuned' ? 'tuned' : 'oob',
    family,
    steps: [step],
    invariants: emptyInvariants(),
    capabilitiesGaps: [],
    limitations: ['Single aggregate step in the k6 summary; run harness/cli/analyze.js on the k6 JSON output for per-window steps, knee and failure.'],
  });
  return validateVerdict(verdict).valid ? verdict : null;
}

function collectMetricSummary(data, names) {
  const out = {};
  for (const [name, metric] of Object.entries(data.metrics || {})) {
    if (!names.includes(name)) continue;
    out[name] = {
      type: metric.type,
      values: metric.values,
    };
  }
  return out;
}

function textSummary(data, platform, phase) {
  const lines = [`commerce-bench k6 summary platform=${platform} phase=${phase}`];
  for (const [name, metric] of Object.entries(data.metrics || {})) {
    if (!name.startsWith('bench_')) continue;
    const values = metric.values || {};
    const parts = [];
    if (values['p(95)'] !== undefined) parts.push(`p95=${values['p(95)']}`);
    if (values.rate !== undefined) parts.push(`rate=${values.rate}`);
    if (values.count !== undefined) parts.push(`count=${values.count}`);
    lines.push(`  ${name}${parts.length ? ` ${parts.join(' ')}` : ''}`);
  }
  return `${lines.join('\n')}\n`;
}

function metricNames() {
  return Object.values(METRIC_NAMES);
}

/**
 * Run the adapter's init probe exactly once, before the arrival window.
 * Init traffic is setup traffic: it is tagged `family: setup` and therefore
 * excluded from HTTP status/5xx and family SLO samples. A capability gap or a
 * platform error here must not abort the whole run.
 */
async function runSetupInit({ platform, phase, matrix, registry, baseState, metadata }) {
  const family = 'setup';
  const operation = 'init';
  const requestTags = [];
  const httpImpl = createTaggedHttp({
    platform, phase, family, operation, route: 'init', step: 'preflight', registry,
    onTags: (tags) => requestTags.push(tags),
  });
  const adapter = createAdapterHandle({
    platform, phase, family, operation, httpImpl,
    onDriverResult: (body, tags) => recordDriverResultMetrics(registry, body, tags),
  });
  const state = createSessionState(baseState);
  const ctx = buildCtx({
    env: nonSecretEnv(__ENV),
    target: { baseUrl: __ENV.BENCH_BASE_URL || 'http://127.0.0.1:8080', nginx: true },
    dataset: CANONICAL_DATASET,
    adapter,
    run: { runId: metadata.runId, platform, profile: __ENV.BENCH_DEPLOY_PROFILE || 'oob', family, phase, seed: metadata.seed, schedule: metadata.schedule },
    http: httpImpl,
    fetch: httpImpl,
    state,
    pageSize: DEFAULT_PAGE_SIZE,
  });
  const dispatcher = createDispatcher({ adapter, ctx, matrix });
  const record = await dispatcher.dispatchCall({ operation, family, args: [] });
  return { ok: record.ok, outcome: record.outcome, skipped: record.skipped };
}

/**
 * Combined/focused open-loop runtime.
 * One scenario; family chosen per iteration from the seeded weight window.
 */
export function createCombinedRuntime({
  phase = 'combined_full', profileName = 'full_ramp', matrixText = null, handles = null, handlesText = null,
} = {}) {
  if (!matrixText) throw new Error('createCombinedRuntime requires matrixText (read matrix.yaml in the entrypoint with open())');
  const matrix = matrixFromText(matrixText);
  const validation = validateMatrix(matrix);
  if (validation.errors.length) throw new Error(`matrix.yaml invalid: ${validation.errors.join('; ')}`);
  const platform = __ENV.PLATFORM || 'mock';
  const profile = matrix.profiles[profileName];
  if (!profile) throw new Error(`unknown matrix profile ${profileName}`);
  const phaseEntry = matrix.runOrder.find((entry) => entry.phase === phase) || { families: Object.keys(matrix.families) };
  const families = phaseEntry.families.filter((name) => matrix.families[name]);
  const shape = buildLoadShape(profile, {
    seed: Number(__ENV.BENCH_SEED || profile.randomization.seed),
    env: __ENV,
    matrix,
    families,
  });
  const registry = createK6Registry();
  const scenario = phase === 'checkout_admin_focus'
    ? buildFocusedScenario({ shape, phase, profile: profileName, platform })
    : buildCombinedScenario({ shape, phase, profile: profileName, platform });
  const options = buildOptions({ scenarios: { [phase]: scenario }, slo: matrix.slo, families });
  const fuzzPlan = buildFuzzPlan({
    seed: Number(__ENV.BENCH_FUZZ_SEED || shape.seed),
    routes: [],
    maxBodyBytes: Number(__ENV.BENCH_FUZZ_MAX_BODY || 8192),
    limits: { perOperation: Number(__ENV.BENCH_FUZZ_PER_OP || 60) },
  });
  const state = baseStateFromHandles({ platform, handles, handlesText });
  const metadata = {
    runId: __ENV.BENCH_RUN_ID || `${platform}-${phase}-${shape.seed}`,
    platform,
    phase,
    profile: profileName,
    seed: shape.seed,
    schedule: shapeMetadata(shape),
  };

  return {
    options,
    shape,
    matrix,
    metadata,
    async setup() {
      const init = await runSetupInit({
        platform, phase, matrix, registry, baseState: state, metadata,
      });
      // The arrival window starts when setup returns, never during init.
      return { startedAt: Date.now(), init };
    },
    async runIteration(data) {
      const startedAt = data?.startedAt || Date.now();
      const second = Math.max(0, (Date.now() - startedAt) / 1000);
      const iteration = iterationInTest() ?? 0;
      const selection = selectIteration(shape, { second, iteration });
      const family = selection.family;
      const operation = selection.operation || 'catalogList';
      const requestTags = [];
      const baseTags = { platform, phase, family, operation, route: operation, step: 'dispatch' };
      // Per-VU state: sessions and ids survive this VU's iterations and are
      // never visible to another VU.
      const vuState = vuStates.get(currentVuId(), state);

      const httpImpl = createTaggedHttp({
        ...baseTags,
        registry,
        onTags: (tags) => requestTags.push(tags),
      });
      const adapter = createAdapterHandle({
        platform, phase, family, operation, httpImpl,
        onDriverResult: (body, tags) => recordDriverResultMetrics(registry, body, tags),
      });
      const ctx = buildCtx({
        env: nonSecretEnv(__ENV),
        target: { baseUrl: __ENV.BENCH_BASE_URL || 'http://127.0.0.1:8080', nginx: true },
        dataset: CANONICAL_DATASET,
        adapter,
        run: { runId: metadata.runId, platform, profile: __ENV.BENCH_DEPLOY_PROFILE || 'oob', family, phase, seed: shape.seed, schedule: metadata.schedule },
        http: httpImpl,
        fetch: httpImpl,
        state: vuState,
        pageSize: DEFAULT_PAGE_SIZE,
        hooks: { onTag: (tags) => requestTags.push(tags) },
      });

      recordScheduleRps(registry, { platform, phase, second: Math.floor(second), rps: rateAt(shape, second) });

      if (family === 'fuzz') {
        const entry = caseForOperation(fuzzPlan, operation, iteration);
        const request = materializeFuzzCase(entry, { baseUrl: ctx.baseUrl });
        const started = Date.now();
        let outcome = OUTCOMES.OK;
        let status = 0;
        if (request) {
          const response = httpImpl(request.url, {
            method: request.method,
            headers: request.headers,
            body: request.body,
            tags: { family: 'fuzz', operation: request.operation, route: request.path, step: request.class },
          });
          status = response.status;
          outcome = classifyHttpStatus(status, { expected: [], negative: [400, 401, 403, 404, 405, 406, 409, 413, 415, 422, 429] });
          if (status >= 200 && status < 300) outcome = OUTCOMES.UNEXPECTED_ERROR;
        }
        recordOperation(registry, {
          platform, phase, family: 'fuzz', operation, route: request?.path || operation, step: request?.class || 'fuzz',
          durationMs: Date.now() - started, outcome,
        });
      } else {
        const dispatcher = createDispatcher({
          adapter,
          ctx,
          matrix,
          onRecord: (record) => {
            recordOperation(registry, {
              platform,
              phase,
              family: record.family,
              operation: record.operation,
              route: record.tags?.route || record.operation,
              step: record.tags?.step || 'dispatch',
              durationMs: record.durationMs,
              outcome: record.outcome,
              httpRequests: record.httpRequests,
              skipped: record.skipped,
            });
            if (record.ok && ['checkout', 'pay'].includes(record.operation)) {
              recordOrderCompleted(registry, { platform, phase, family: record.family });
            }
          },
        });
        // Dependent operations prime their prerequisites inside this VU with
        // real dispatches (never cached or faked): a cart line before
        // cartUpdate/cartRemove/checkout, and an owned order before
        // pay/orderRead. Checkout also addresses the selected product pool, so
        // checkout_hot contends on hot SKUs instead of duplicating checkout.
        let primed = true;
        for (const prerequisite of prerequisiteOperations(operation, vuState)) {
          const primeArgs = argsForOperationPool(prerequisite.operation, vuState, {
            productPool: selection.productPool,
          });
          const prime = await dispatcher.dispatchCall({
            operation: prerequisite.operation,
            family,
            args: primeArgs,
          });
          absorbRecord(vuState, prime);
          if (!prime.ok) {
            // The prerequisite failure is already measured. Dispatching the
            // dependent operation without its session/line/order would only
            // add a meaningless second failure.
            primed = false;
            break;
          }
        }
        if (primed) {
          const operationArgs = genericArgs(operation, vuState, selection.productPool);
          const record = normalizeDispatchResult(
            await dispatcher.dispatchCall({ operation, family, args: operationArgs }),
            operationArgs,
          );
          absorbRecord(vuState, record);
          if (!record.ok) noteFailedOperation(vuState, operation);
        } else {
          noteFailedOperation(vuState, operation);
        }
      }

      recordThinkTime(registry, { platform, phase, thinkTimeMs: selection.thinkTimeMs });
      if (selection.thinkTimeMs > 0) sleep(selection.thinkTimeMs / 1000);
    },
    handleSummary(data) {
      const verdict = VALID_PLATFORMS.has(platform)
        ? buildVerdictFromMetrics(data, { platform, version: __ENV.ADAPTER_VERSION || 'unknown', profile: __ENV.BENCH_DEPLOY_PROFILE || 'oob', family: phase, shape })
        : null;
      const payload = {
        run: metadata,
        metrics: collectMetricSummary(data, metricNames()),
        verdict,
        notes: verdict ? [] : ['platform is not one of the verdict schema platforms (mock/preflight run); no verdict.json written'],
      };
      return {
        stdout: textSummary(data, platform, phase),
        [__ENV.BENCH_SUMMARY_PATH || 'harness-summary.json']: boundedJson(payload),
      };
    },
  };
}

/** Generic ramp runtime for the `ramp` phase (one family at a time). */
export function createRampRuntime({
  family = __ENV.BENCH_FAMILY || 'catalog_reads',
  fromRps = Number(__ENV.BENCH_RAMP_FROM || 1),
  toRps = Number(__ENV.BENCH_RAMP_TO || 10),
  durationSeconds = Number(__ENV.BENCH_RAMP_DURATION || 300),
  stepSeconds = Number(__ENV.BENCH_RAMP_STEP || 60),
  mode = __ENV.BENCH_RAMP_MODE || 'step',
  matrixText = null,
  handles = null,
  handlesText = null,
} = {}) {
  if (!matrixText) throw new Error('createRampRuntime requires matrixText (read matrix.yaml in the entrypoint with open())');
  const matrix = matrixFromText(matrixText);
  const platform = __ENV.PLATFORM || 'mock';
  const phase = 'ramp';
  const scenario = buildRampScenario({
    family, fromRps, toRps, durationSeconds, stepSeconds, mode, phase, platform,
    preAllocatedVUs: Number(__ENV.BENCH_PRE_VUS || 10),
    maxVUs: Number(__ENV.BENCH_MAX_VUS || 50),
  });
  const options = buildOptions({ scenarios: { ramp: scenario }, slo: matrix.slo, families: [family] });
  const registry = createK6Registry();
  const baseState = baseStateFromHandles({ platform, handles, handlesText });
  const metadata = {
    runId: __ENV.BENCH_RUN_ID || `${platform}-ramp`,
    platform,
    phase,
    seed: Number(__ENV.BENCH_SEED || 0),
    schedule: null,
  };
  return {
    options,
    matrix,
    scenario,
    async setup() {
      const init = await runSetupInit({ platform, phase, matrix, registry, baseState, metadata });
      return { startedAt: Date.now(), init };
    },
    async runIteration() {
      const vuState = vuStates.get(currentVuId(), baseState);
      const httpImpl = createTaggedHttp({
        platform, phase, family, operation: 'catalogList', route: 'ramp', step: 'dispatch', registry,
      });
      const adapter = createAdapterHandle({
        platform, phase, family, operation: 'catalogList', httpImpl,
        onDriverResult: (body, tags) => recordDriverResultMetrics(registry, body, tags),
      });
      const ctx = buildCtx({
        target: { baseUrl: __ENV.BENCH_BASE_URL || 'http://127.0.0.1:8080' },
        dataset: CANONICAL_DATASET,
        adapter,
        run: { runId: metadata.runId, platform, family, phase },
        http: httpImpl,
        fetch: httpImpl,
        state: vuState,
        pageSize: DEFAULT_PAGE_SIZE,
      });
      const dispatcher = createDispatcher({
        adapter,
        ctx,
        matrix,
        onRecord: (record) => recordOperation(registry, {
          platform, phase, family: record.family, operation: record.operation,
          route: record.tags?.route || record.operation, step: record.tags?.step || 'dispatch',
          durationMs: record.durationMs, outcome: record.outcome,
          httpRequests: record.httpRequests, skipped: record.skipped,
        }),
      });
      const record = await dispatcher.dispatchCall({ operation: 'catalogList', family, args: argsForOperation('catalogList', vuState) });
      absorbRecord(vuState, record);
    },
    handleSummary(data) {
      return {
        stdout: textSummary(data, platform, phase),
        [__ENV.BENCH_SUMMARY_PATH || 'harness-ramp-summary.json']: boundedJson({
          run: { platform, phase, family, fromRps, toRps, durationSeconds, stepSeconds, mode },
          metrics: collectMetricSummary(data, metricNames()),
        }),
      };
    },
  };
}
