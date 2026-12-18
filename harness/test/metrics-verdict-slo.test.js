import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryRegistry, recordOperation, METRIC_NAMES } from '../src/metrics.js';
import { buildVerdict, validateVerdict, boundedJson, emptyInvariants } from '../src/verdict.js';
import { analyzeSteps, evaluateStep } from '../src/slo.js';

const slo = { p95Ms: 1000, unexpectedErrorRate: 0.01, sustained5xx: 0 };

function step(overrides = {}) {
  return {
    offered_rps: 10,
    achieved_rps: 9,
    p50_ms: 100,
    p95_ms: 900,
    p99_ms: 950,
    requests: 100,
    errors: { ok: 100 },
    status_counts: { 200: 100 },
    ...overrides,
  };
}

test('memory registry aggregates per operation and family', () => {
  const registry = createMemoryRegistry();
  recordOperation(registry, { platform: 'p', phase: 'x', family: 'cart', operation: 'cartAdd', route: 'r', step: 's', durationMs: 10, outcome: 'ok' });
  recordOperation(registry, { platform: 'p', phase: 'x', family: 'cart', operation: 'cartAdd', route: 'r', step: 's', durationMs: 20, outcome: 'unexpected_error' });
  const snapshot = registry.snapshot();
  const trends = Object.values(snapshot.trends).filter((entry) => entry.name === METRIC_NAMES.OP_DURATION);
  assert.equal(trends.length, 1);
  assert.equal(trends[0].count, 2);
  assert.equal(trends[0].p50, 15);
  const outcomes = Object.values(snapshot.counters).filter((entry) => entry.name === METRIC_NAMES.OP_OUTCOME);
  assert.equal(outcomes.length, 2);
  const unexpected = Object.values(snapshot.rates).find((entry) => entry.name === METRIC_NAMES.UNEXPECTED_ERROR_RATE);
  assert.equal(unexpected.ones, 1);
  assert.equal(unexpected.count, 2);
});

test('builds a schema-valid verdict', () => {
  const verdict = buildVerdict({
    runId: 'run-1',
    platform: 'saleor',
    version: '3.23.55',
    profile: 'oob',
    family: 'checkout',
    steps: [step()],
    invariants: emptyInvariants({ deadlocks: 1 }),
  });
  const validation = validateVerdict(verdict);
  assert.deepEqual(validation.errors, []);
  assert.equal(validation.valid, true);
  assert.equal(verdict.invariants.deadlocks, 1);
});

test('rejects invalid verdicts', () => {
  assert.equal(validateVerdict(null).valid, false);
  assert.equal(validateVerdict({}).valid, false);
  const badPlatform = buildVerdict({ runId: 'r', platform: 'mock', version: '1', profile: 'oob', family: 'f', steps: [], invariants: emptyInvariants() });
  const validation = validateVerdict(badPlatform);
  assert.equal(validation.valid, false);
  assert.ok(validation.errors.some((error) => error.includes('platform')));
  const badStep = {
    run_id: 'r', platform: 'saleor', version: '1', profile: 'oob', family: 'f',
    steps: [{ offered_rps: 1 }], invariants: emptyInvariants(),
  };
  assert.equal(validateVerdict(badStep).valid, false);
});

test('redacts secrets and bounds long values', () => {
  const verdict = buildVerdict({
    runId: `run-${'x'.repeat(500)}`,
    platform: 'saleor',
    version: '1',
    profile: 'oob',
    family: 'f',
    steps: [{ ...step(), errors: { password: 1, ok: 2 }, status_counts: Object.fromEntries(Array.from({ length: 100 }, (_, index) => [String(200 + index), index])) }],
    invariants: emptyInvariants(),
  });
  assert.ok(verdict.run_id.length <= 120);
  assert.equal(verdict.steps[0].errors.password, 1); // keys are bounded, values are counts
  assert.ok(Object.keys(verdict.steps[0].status_counts).length <= 40);
  const json = boundedJson({ a: 'x'.repeat(1000) }, { maxBytes: 100 });
  assert.ok(json.length < 200);
  assert.match(json, /truncated/);
});

test('SLO evaluation per step', () => {
  assert.equal(evaluateStep(step(), slo).meetsSlo, true);
  assert.equal(evaluateStep(step({ p95_ms: 1001 }), slo).meetsSlo, false);
  assert.equal(evaluateStep(step({ errors: { unexpected_error: 2 }, requests: 100 }), slo).meetsSlo, false);
  assert.equal(evaluateStep(step({ status_counts: { 503: 1 } }), slo).meetsSlo, false);
});

test('knee and sustained failure detection', () => {
  const steps = [
    step({ offered_rps: 10 }),
    step({ offered_rps: 20 }),
    step({ offered_rps: 30, p95_ms: 1500 }),
    step({ offered_rps: 40, p95_ms: 1600 }),
    step({ offered_rps: 50 }),
  ];
  const analysis = analyzeSteps(steps, slo, { sustainedSteps: 2 });
  assert.equal(analysis.failure.offered_rps, 30);
  assert.equal(analysis.knee.offered_rps, 20);
  assert.equal(analysis.steps.find((entry) => entry.knee).offered_rps, 20);
});

test('a single violation is not a failure when two are required', () => {
  const analysis = analyzeSteps([step({ p95_ms: 1500 }), step()], slo, { sustainedSteps: 2 });
  assert.equal(analysis.failure, null);
  assert.equal(analysis.knee.offered_rps, 10);
});

test('all-passing steps yield the highest knee and no failure', () => {
  const analysis = analyzeSteps([step({ offered_rps: 5 }), step({ offered_rps: 25 })], slo);
  assert.equal(analysis.failure, null);
  assert.equal(analysis.knee.offered_rps, 25);
});
