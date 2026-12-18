'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { aggregate, renderMarkdown, fmt, fmtRate, svgBarChart, summaryCell } = require('../report');

function entry(overrides = {}) {
  return {
    dir: overrides.dir || '/tmp/run',
    verdict: {
      run_id: overrides.runId || 'r1',
      platform: overrides.platform || 'saleor',
      profile: overrides.profile || 'oob',
      family: overrides.phase || 'combined_survey',
      version: '1',
      steps: [{
        achieved_rps: overrides.rps ?? 10,
        p95_ms: overrides.p95 ?? 100,
        p99_ms: overrides.p99 ?? 150,
        errors: { unexpected_error_rate: overrides.errors ?? 0 },
        orders_completed: overrides.orders ?? 30,
        db: overrides.db === null ? null : {
          cost_per_order: { transactions: overrides.db ?? 2, reads: 20, writes: 5 },
        },
      }],
      invariants: {
        negative_stock: overrides.negative_stock ?? 0,
        oversold_orders: 0,
        duplicate_captures: 0,
        coupon_reuse: 0,
        deadlocks: 0,
      },
      capabilities_gaps: [],
      limitations: [],
    },
  };
}

test('fmt renders missing and negative values as N/A, but keeps zero', () => {
  assert.equal(fmt(null), 'N/A');
  assert.equal(fmt(undefined), 'N/A');
  assert.equal(fmt(-1), 'N/A');
  assert.equal(fmt(0), '0');
  assert.equal(fmt(12.345), '12.35');
});

test('fmtRate formats rates and N/A', () => {
  assert.equal(fmtRate(0.0123), '1.23%');
  assert.equal(fmtRate(-1), 'N/A');
  assert.equal(fmtRate(null), 'N/A');
});

test('repetitions aggregate as median with min and max', () => {
  const groups = aggregate([
    entry({ rps: 10 }),
    entry({ rps: 20 }),
    entry({ rps: 30 }),
  ]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].repetitions, 3);
  assert.equal(groups[0].achieved_rps.median, 20);
  assert.equal(groups[0].achieved_rps.min, 10);
  assert.equal(groups[0].achieved_rps.max, 30);
  assert.equal(summaryCell(groups[0].achieved_rps), '20 (10–30)');
});

test('N/A (-1) values are excluded from medians instead of dragging them down', () => {
  const groups = aggregate([
    entry({ rps: -1, p95: -1 }),
    entry({ rps: 10, p95: 100 }),
  ]);
  assert.equal(groups[0].achieved_rps.count, 1);
  assert.equal(groups[0].achieved_rps.median, 10);
  assert.equal(groups[0].p95_ms.median, 100);
});

test('invariants take the worst observed value and N/A stays N/A', () => {
  const groups = aggregate([
    entry({ negative_stock: 2 }),
    entry({ negative_stock: 0 }),
    entry({ negative_stock: -1 }),
  ]);
  assert.equal(groups[0].invariants.negative_stock, 2);
  const naOnly = aggregate([entry({ negative_stock: -1 })]);
  assert.equal(naOnly[0].invariants.negative_stock, null);
});

test('markdown report marks N/A gaps explicitly', () => {
  const groups = aggregate([
    entry({ p99: -1, db: null, negative_stock: -1 }),
  ]);
  const md = renderMarkdown(groups, {
    generated_at: '2026-01-01T00:00:00Z', run_count: 1, platforms: ['saleor'], dry_run: false,
  });
  assert.match(md, /N\/A/);
  assert.match(md, /## Throughput/);
  assert.match(md, /## Invariants/);
});

test('SVG chart renders measured bars and N/A labels', () => {
  const svg = svgBarChart('test', [
    { label: 'a', value: 10 },
    { label: 'b', value: null },
  ]);
  assert.match(svg, /<svg/);
  assert.match(svg, /<rect/);
  assert.match(svg, /N\/A/);
});

test('SVG chart with no measured values is an explicit N/A', () => {
  const svg = svgBarChart('empty', [{ label: 'a', value: null }]);
  assert.match(svg, /N\/A/);
  assert.doesNotMatch(svg, /<rect/);
});
