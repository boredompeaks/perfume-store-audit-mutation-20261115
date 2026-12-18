'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { validateVerdict, buildVerdict, dbDelta } = require('../verdict');

function minimalVerdict(overrides = {}) {
  return {
    run_id: 'run-1',
    platform: 'saleor',
    version: '3.23.55',
    profile: 'oob',
    family: 'combined_survey',
    steps: [{
      offered_rps: 1, achieved_rps: 1, p50_ms: 10, p95_ms: 20, p99_ms: 30, errors: {},
    }],
    invariants: {
      negative_stock: 0, oversold_orders: 0, duplicate_captures: 0, coupon_reuse: 0,
    },
    ...overrides,
  };
}

test('minimal verdict matches schemas/verdict.schema.json', () => {
  assert.deepEqual(validateVerdict(minimalVerdict()), []);
});

test('validator reports missing required fields and bad enums', () => {
  const verdict = minimalVerdict({ platform: 'shopify' });
  delete verdict.run_id;
  const errors = validateVerdict(verdict);
  assert.ok(errors.some((e) => /run_id/.test(e)));
  assert.ok(errors.some((e) => /shopify/.test(e)));
});

test('validator checks step field types', () => {
  const verdict = minimalVerdict();
  verdict.steps[0].p95_ms = 'slow';
  const errors = validateVerdict(verdict);
  assert.ok(errors.some((e) => /steps\[0\]\.p95_ms/.test(e)));
});

test('validator rejects non-integer invariant counters', () => {
  const verdict = minimalVerdict();
  verdict.invariants.negative_stock = 1.5;
  const errors = validateVerdict(verdict);
  assert.ok(errors.some((e) => /negative_stock/.test(e)));
});

test('dbDelta computes PostgreSQL counter deltas', () => {
  const before = {
    status: 'ok', engine: 'postgres',
    data: { db: { xact_commit: 10, xact_rollback: 1, tup_returned: 100, tup_fetched: 20, tup_inserted: 5, tup_updated: 2, tup_deleted: 0, blks_read: 7, blks_hit: 1000, deadlocks: 0, temp_bytes: 0 } },
  };
  const after = {
    status: 'ok', engine: 'postgres',
    data: { db: { xact_commit: 30, xact_rollback: 1, tup_returned: 300, tup_fetched: 40, tup_inserted: 15, tup_updated: 6, tup_deleted: 2, blks_read: 9, blks_hit: 2000, deadlocks: 1, temp_bytes: 0 } },
  };
  const delta = dbDelta(before, after);
  assert.equal(delta.transactions, 20);
  assert.equal(delta.reads, 220);
  assert.equal(delta.writes, 16);
  assert.equal(delta.deadlocks, 1);
});

test('buildVerdict writes a schema-valid verdict and keeps N/A as -1', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-verdict-'));
  const write = (name, value) => fs.writeFileSync(path.join(dir, name), JSON.stringify(value));
  write('config.json', {
    platform: 'medusa', profile: 'tuned', phase: 'checkout_admin_focus', duration_seconds: 300,
  });
  write('manifest.json', { run_id: 'run-42', platform_version: '2.24.3' });
  write('k6-summary.json', {
    offered_rps: 7, achieved_rps: 6.5, p50_ms: 20, p95_ms: 200, p99_ms: -1,
    errors: { unexpected_error_rate: 0 }, status_counts: { 200: 100 }, orders_completed: 50,
  });
  write('resources-summary.json', {
    sut_cpu_pct_of_limit: { median: 55 }, sut_memory_pct_of_limit: { median: 60 },
  });
  write('invariants.json', {
    status: 'ok',
    counters: { negative_stock: 0, oversold_orders: 0, duplicate_captures: 0, coupon_reuse: 0, deadlocks: 0 },
  });
  write('db-before.json', {
    status: 'ok', engine: 'postgres',
    data: { db: { xact_commit: 0, xact_rollback: 0, tup_returned: 0, tup_fetched: 0, tup_inserted: 0, tup_updated: 0, tup_deleted: 0, blks_read: 0, blks_hit: 0, deadlocks: 0, temp_bytes: 0 } },
  });
  write('db-after.json', {
    status: 'ok', engine: 'postgres',
    data: { db: { xact_commit: 50, xact_rollback: 0, tup_returned: 500, tup_fetched: 500, tup_inserted: 100, tup_updated: 50, tup_deleted: 0, blks_read: 10, blks_hit: 900, deadlocks: 0, temp_bytes: 0 } },
  });
  write('nginx-summary.json', { five_xx: 0 });

  const verdict = buildVerdict({ 'run-dir': dir });
  assert.deepEqual(validateVerdict(verdict), []);
  assert.equal(verdict.platform, 'medusa');
  assert.equal(verdict.steps[0].p99_ms, -1);
  assert.equal(verdict.steps[0].knee, true);
  assert.equal(verdict.steps[0].db.cost_per_order.transactions, 1);
  assert.ok(verdict.limitations.some((l) => /p99/.test(l)));
});
