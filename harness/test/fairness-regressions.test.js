import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createMemoryRegistry, recordOperation, recordHttpStatus, recordAdapterHttpStatuses, recordAdapterRetry,
  METRIC_NAMES, SETUP_FAMILIES, isSetupFamily,
} from '../src/metrics.js';
import { parseK6JsonLines, collectSteps } from '../src/steps.js';
import { createDispatcher } from '../src/dispatch.js';
import { buildCtx } from '../src/ctx.js';
import { createMockAdapter } from '../src/mock-adapter.js';
import {
  createVuStateStore, createSessionState, argsForOperation, absorbRecord,
} from '../src/session.js';

function entries(snapshot, group, name) {
  return Object.values(snapshot[group]).filter((entry) => entry.name === name);
}

test('capability gaps and pre-HTTP expected negatives do not become family samples', () => {
  const registry = createMemoryRegistry();
  const base = { platform: 'p', phase: 'combined', family: 'cart', operation: 'cartAdd' };
  recordOperation(registry, { ...base, durationMs: 0, outcome: 'capability_gap' });
  recordOperation(registry, { ...base, durationMs: 0, outcome: 'expected_negative', httpRequests: 0 });
  recordOperation(registry, { ...base, durationMs: 25, outcome: 'expected_negative', httpRequests: 1 });
  recordOperation(registry, { ...base, durationMs: 40, outcome: 'ok', httpRequests: 1 });
  // Setup traffic is N/A even when the caller explicitly says skipped=false.
  recordOperation(registry, { ...base, family: 'setup', durationMs: 5, outcome: 'ok', skipped: false });

  const snapshot = registry.snapshot();
  const familyDurations = entries(snapshot, 'trends', METRIC_NAMES.FAMILY_DURATION);
  assert.equal(familyDurations.length, 1);
  assert.equal(familyDurations[0].count, 2, 'only the HTTP-backed and successful dispatches count');
  assert.equal(entries(snapshot, 'counters', METRIC_NAMES.ITERATION)[0].count, 2);
  const familyOutcomes = entries(snapshot, 'counters', METRIC_NAMES.FAMILY_OUTCOME);
  assert.equal(familyOutcomes.reduce((sum, entry) => sum + entry.count, 0), 2);

  const opOutcomes = entries(snapshot, 'counters', METRIC_NAMES.OP_OUTCOME);
  assert.equal(opOutcomes.length, 5, 'operation outcome is still recorded for N/A work');
  const skipped = opOutcomes.filter((entry) => entry.tags.skipped === 'true');
  assert.equal(skipped.length, 3);
  for (const entry of skipped) assert.equal(entry.tags.status, 'N/A');
});

test('SETUP_FAMILIES is shared and setup HTTP status is excluded from the SLO counts', () => {
  assert.deepEqual([...SETUP_FAMILIES], ['setup', 'meta', 'lifecycle', 'platform']);
  for (const family of SETUP_FAMILIES) assert.equal(isSetupFamily(family), true);
  assert.equal(isSetupFamily('cart'), false);

  const registry = createMemoryRegistry();
  for (const family of SETUP_FAMILIES) {
    recordHttpStatus(registry, {
      platform: 'p', phase: 'x', family, operation: 'init', route: '/health', status: 502,
    });
  }
  assert.equal(entries(registry.snapshot(), 'counters', METRIC_NAMES.HTTP_STATUS).length, 0);
  assert.equal(entries(registry.snapshot(), 'rates', METRIC_NAMES.HTTP_5XX_RATE).length, 0);

  recordHttpStatus(registry, { platform: 'p', phase: 'x', family: 'cart', operation: 'cartAdd', route: '/cart', status: 503 });
  const statuses = entries(registry.snapshot(), 'counters', METRIC_NAMES.HTTP_STATUS);
  assert.equal(statuses.length, 1);
  assert.equal(statuses[0].tags.status, '503');
});

test('driver-mode adapter statuses and retry policy reach the shared metrics', () => {
  const registry = createMemoryRegistry();
  const base = { platform: 'p', phase: 'x', family: 'checkout', operation: 'pay', route: 'adapter-driver' };
  recordAdapterHttpStatuses(registry, { ...base, statuses: [200, 503] });
  recordAdapterHttpStatuses(registry, { ...base, family: 'setup', statuses: [502] });

  const snapshot = registry.snapshot();
  const statuses = entries(snapshot, 'counters', METRIC_NAMES.HTTP_STATUS);
  assert.deepEqual(statuses.map((entry) => entry.tags.status).sort(), ['200', '503']);
  const fiveXx = entries(snapshot, 'rates', METRIC_NAMES.HTTP_5XX_RATE);
  assert.equal(fiveXx.length, 1);
  assert.equal(fiveXx[0].count, 2);
  assert.equal(fiveXx[0].ones, 1, 'one of two adapter responses was 5xx');

  recordAdapterRetry(registry, { ...base, retry: { policy: 'none', attempts: 1, refreshed: false } });
  const retry = entries(registry.snapshot(), 'counters', METRIC_NAMES.ADAPTER_RETRY);
  assert.equal(retry.length, 1);
  assert.equal(retry[0].tags.policy, 'none');
  assert.equal(retry[0].tags.attempts, '1');
  assert.equal(retry[0].tags.refreshed, 'false');
});

test('step collection ignores setup-family status and family samples', () => {
  const start = Date.parse('2026-01-01T00:00:00Z');
  const point = (metric, value, tags) => JSON.stringify({
    type: 'Point', metric, data: { time: new Date(start + 1000).toISOString(), value, tags },
  });
  const samples = parseK6JsonLines([
    point('bench_http_status', 1, { family: 'setup', status: '502' }),
    point('bench_http_status', 1, { family: 'cart', status: '503' }),
    point('bench_family_duration_ms', 1, { family: 'meta' }),
    point('bench_family_duration_ms', 100, { family: 'cart' }),
    point('bench_iteration', 1, { family: 'lifecycle' }),
    point('bench_iteration', 1, { family: 'cart' }),
  ].join('\n'));

  const [step] = collectSteps(samples, { bucketSeconds: 30, startTime: start });
  assert.deepEqual(step.status_counts, { 503: 1 });
  assert.equal(step.p95_ms, 100);
  assert.equal(step.achieved_rps, Math.round((1 / 30) * 1000) / 1000);
});

test('init dispatch is normalized to the setup family and restores ctx.family', async () => {
  const adapter = createMockAdapter();
  const ctx = buildCtx({ adapter, run: { runId: 'r', family: 'auth' } });
  const records = [];
  const dispatcher = createDispatcher({ adapter, ctx, onRecord: (record) => records.push(record) });
  const record = await dispatcher.dispatchCall({ operation: 'init', family: 'auth', args: [] });
  assert.equal(record.family, 'setup');
  assert.equal(ctx.family, 'auth', 'the dispatch family is restored after the call');
});

test('per-VU session store propagates login and ids without cross-VU sharing', () => {
  const base = { productIds: ['p-1'], customerEmail: 'c@example.invalid' };
  const store = createVuStateStore();
  const vu1 = store.get('vu-1', base);
  const vu2 = store.get('vu-2', base);
  assert.notEqual(vu1, vu2);
  assert.notEqual(vu1.productIds, vu2.productIds);

  absorbRecord(vu1, { ok: true, operation: 'login', result: { token: 't-1' } });
  assert.equal(vu1.session.token, 't-1');
  assert.equal(vu2.session, null);
  assert.equal(argsForOperation('cartAdd', vu1)[0], vu1.session);
  assert.equal(argsForOperation('cartAdd', vu2)[0], null);

  absorbRecord(vu1, { ok: true, operation: 'cartAdd', result: { lineId: 'line-9' } });
  assert.equal(argsForOperation('cartUpdate', vu1)[1].lineId, 'line-9');

  absorbRecord(vu1, { ok: true, operation: 'checkout', result: { orderId: 'ord-9' } });
  assert.equal(argsForOperation('pay', vu1)[1].orderId, 'ord-9');
  assert.equal(argsForOperation('orderRead', vu1)[1].orderId, 'ord-9');
  assert.equal(argsForOperation('adminRead', vu1)[0], vu1.session);

  // A failed dispatch never overwrites the stored handle.
  const before = vu1.session;
  absorbRecord(vu1, { ok: false, operation: 'login', result: { token: 'bad' } });
  assert.equal(vu1.session, before);
  assert.ok(createSessionState(base).productIds !== base.productIds);
});
