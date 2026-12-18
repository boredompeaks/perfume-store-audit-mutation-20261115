'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizeK6Summary,
  parseInvariantRows,
  parseNginxStatuses,
  parseMySqlStatus,
  parseCgroupStat,
  parseIoStat,
  parsePressure,
  deadlockCounterFromSnapshot,
  applyDeadlockDelta,
} = require('../collect');

test('normalizes a k6 summary export', () => {
  const summary = {
    metrics: {
      http_req_duration: { med: 18, avg: 25, 'p(95)': 210, 'p(99)': 340, max: 900 },
      http_reqs: { rate: 12.5, count: 750 },
      http_req_failed: { rate: 0.004 },
      vus_max: { max: 8 },
      iterations: { count: 700 },
      dropped_iterations: { count: 3 },
      checks: { passes: 99, fails: 1 },
      orders_completed: { count: 40 },
      'http_reqs{status:200}': { count: 700 },
      'http_reqs{status:500}': { count: 5 },
    },
  };
  const out = normalizeK6Summary(summary);
  assert.equal(out.achieved_rps, 12.5);
  assert.equal(out.p50_ms, 18);
  assert.equal(out.p95_ms, 210);
  assert.equal(out.p99_ms, 340);
  assert.equal(out.errors.http_req_failed_rate, 0.004);
  assert.equal(out.vus_max, 8);
  assert.equal(out.dropped_iterations, 3);
  assert.equal(out.orders_completed, 40);
  assert.equal(out.status_counts['200'], 700);
  assert.equal(out.status_counts['500'], 5);
});

test('missing k6 percentiles become the N/A sentinel (-1)', () => {
  const out = normalizeK6Summary({ metrics: { http_req_duration: { med: 5, 'p(95)': 9 } } });
  assert.equal(out.p99_ms, -1);
  assert.equal(out.achieved_rps, -1);
});

test('parses metric|value invariant rows', () => {
  const parsed = parseInvariantRows('negative_stock|0\noversold_orders|2\ndeadlocks|1\n');
  assert.equal(parsed.counters.negative_stock, 0);
  assert.equal(parsed.counters.oversold_orders, 2);
  assert.equal(parsed.counters.deadlocks, 1);
  assert.equal(parsed.counters.coupon_reuse, -1);
});

test('maps bare scalar rows to ordered @invariant names', () => {
  const parsed = parseInvariantRows('0\n1\n0\n0\n2\n', [
    'negative_stock', 'oversold_orders', 'duplicate_captures', 'coupon_reuse', 'deadlocks',
  ]);
  assert.deepEqual(parsed.counters, {
    negative_stock: 0, oversold_orders: 1, duplicate_captures: 0, coupon_reuse: 0, deadlocks: 2,
  });
});

test('reads cumulative deadlock counters from postgres and mysql snapshots', () => {
  assert.equal(deadlockCounterFromSnapshot({
    status: 'ok', data: { db: { deadlocks: 12 } },
  }), 12);
  assert.equal(deadlockCounterFromSnapshot({
    status: 'ok', data: { status: { Innodb_deadlocks: 7 } },
  }), 7);
  assert.equal(deadlockCounterFromSnapshot({ status: 'error', data: null }), null);
  assert.equal(deadlockCounterFromSnapshot({ status: 'ok', data: {} }), null);
});

test('reports the deadlock counter as a delta against the baseline', () => {
  const counters = { deadlocks: 15 };
  const applied = applyDeadlockDelta(counters, 4);
  assert.equal(counters.deadlocks, 11);
  assert.deepEqual(applied, { raw: 15, baseline: 4, delta: 11, available: true });

  const reset = { deadlocks: 2 };
  assert.equal(applyDeadlockDelta(reset, 9).delta, 0, 'a reset counter cannot report a negative delta');
  assert.equal(reset.deadlocks, 0);

  const noBaseline = { deadlocks: 15 };
  assert.deepEqual(applyDeadlockDelta(noBaseline, null), {
    raw: 15, baseline: null, delta: null, available: false,
  });
  assert.equal(noBaseline.deadlocks, 15, 'without a baseline the raw counter is kept');
  assert.equal(applyDeadlockDelta({ deadlocks: 15 }, -1).available, false, 'N/A is not a baseline');

  const na = { deadlocks: -1 };
  assert.equal(applyDeadlockDelta(na, 4).available, false);
  assert.equal(na.deadlocks, -1);
});

test('parses nginx access/status lines and error lines', () => {
  const log = [
    '2026-01-01T00:00:00Z 1.2.3.4 - - [01/Jan/2026] "GET / HTTP/1.1" 200 612',
    '2026-01-01T00:00:01Z 1.2.3.4 - - [01/Jan/2026] "POST /checkout HTTP/1.1" 502 120',
    '2026/01/01 00:00:02 [error] 7#7: upstream timed out',
  ].join('\n');
  const parsed = parseNginxStatuses(log);
  assert.equal(parsed.status_counts['200'], 1);
  assert.equal(parsed.status_counts['502'], 1);
  assert.equal(parsed.five_xx, 1);
  assert.equal(parsed.error_lines, 1);
});

test('parses MySQL status and cgroup counters', () => {
  const status = parseMySqlStatus('Questions\t42\nInnodb_rows_read\t100\n');
  assert.equal(status.Questions, 42);
  const cpu = parseCgroupStat('usage_usec 123\nnr_periods 4\nnr_throttled 1\n');
  assert.equal(cpu.usage_usec, 123);
  assert.equal(cpu.nr_throttled, 1);
  const io = parseIoStat('8:0 rbytes=10 wbytes=20 rios=1 wios=2\n8:16 rbytes=5 wbytes=7 rios=1 wios=1\n');
  assert.deepEqual([io.rbytes, io.wbytes, io.rios, io.wios], [15, 27, 2, 3]);
  const pressure = parsePressure('some avg10=1.50 avg60=0.50 avg300=0.10 total=5\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n');
  assert.equal(pressure.some.avg10, 1.5);
  assert.equal(pressure.full.total, 0);
});
