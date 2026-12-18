#!/usr/bin/env node
'use strict';

/**
 * verdict.js - build and validate results/<run-id>/verdict.json.
 *
 * The verdict matches schemas/verdict.schema.json. Numeric N/A values are -1
 * (the schema only allows numbers); the report renders negative values as N/A.
 *
 * Usage:
 *   verdict.js build    --run-dir DIR [--orders N] [--knee-p95-ms N]
 *   verdict.js validate FILE
 *   verdict.js show     FILE
 */

const fs = require('node:fs');
const path = require('node:path');
const bench = require('./lib/bench');

function usage() {
  const text = fs.readFileSync(__filename, 'utf8');
  const block = /\/\*\*([\s\S]*?)\*\//.exec(text);
  if (block) process.stderr.write(`${block[1].replace(/^ \* ?/gm, '').trim()}\n`);
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function typeMatches(value, type) {
  switch (type) {
    case 'object': return isObject(value);
    case 'array': return Array.isArray(value);
    case 'string': return typeof value === 'string';
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'integer': return Number.isInteger(value);
    case 'boolean': return typeof value === 'boolean';
    case 'null': return value === null;
    default: return true;
  }
}

/**
 * Minimal JSON-schema validator covering the subset used by
 * schemas/verdict.schema.json: type, required, properties, enum, items.
 * additionalProperties is true by default, as in the schema.
 */
function validateSchema(value, schema, at = '$') {
  const errors = [];
  if (!schema || typeof schema !== 'object') return errors;
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((type) => typeMatches(value, type))) {
      errors.push(`${at}: expected ${types.join('|')}, got ${Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value}`);
      return errors;
    }
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((item) => JSON.stringify(item) === JSON.stringify(value))) {
    errors.push(`${at}: ${JSON.stringify(value)} is not one of ${JSON.stringify(schema.enum)}`);
  }
  if (isObject(value) && Array.isArray(schema.required)) {
    for (const key of schema.required) {
      if (!(key in value)) errors.push(`${at}: missing required property "${key}"`);
    }
  }
  if (isObject(value) && schema.properties) {
    for (const [key, childSchema] of Object.entries(schema.properties)) {
      if (key in value) errors.push(...validateSchema(value[key], childSchema, `${at}.${key}`));
    }
  }
  if (Array.isArray(value) && schema.items) {
    value.forEach((item, i) => errors.push(...validateSchema(item, schema.items, `${at}[${i}]`)));
  }
  return errors;
}

function loadSchema() {
  return bench.readJson(path.join(bench.REPO_ROOT, 'schemas', 'verdict.schema.json'));
}

function validateVerdict(verdict, schema = loadSchema()) {
  return validateSchema(verdict, schema);
}

/* ------------------------------------------------------------------------- */
/* build                                                                     */
/* ------------------------------------------------------------------------- */

function readIfPresent(file, fallback = null) {
  return bench.fileExists(file) ? bench.readJson(file) : fallback;
}

function numberOrNa(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : bench.NA;
}

function dbDelta(before, after) {
  if (!before || !after || before.status !== 'ok' || after.status !== 'ok' || !before.data || !after.data) {
    return null;
  }
  if (before.engine === 'postgres') {
    const b = before.data.db || {};
    const a = after.data.db || {};
    const delta = (key) => (a[key] || 0) - (b[key] || 0);
    return {
      engine: 'postgres',
      transactions: delta('xact_commit') + delta('xact_rollback'),
      commits: delta('xact_commit'),
      rollbacks: delta('xact_rollback'),
      reads: delta('tup_returned') + delta('tup_fetched'),
      writes: delta('tup_inserted') + delta('tup_updated') + delta('tup_deleted'),
      blks_read: delta('blks_read'),
      blks_hit: delta('blks_hit'),
      deadlocks: delta('deadlocks'),
      temp_bytes: delta('temp_bytes'),
    };
  }
  if (before.engine === 'mysql') {
    const b = before.data.status || {};
    const a = after.data.status || {};
    const delta = (key) => (a[key] || 0) - (b[key] || 0);
    return {
      engine: 'mysql',
      transactions: delta('Com_commit') + delta('Com_rollback'),
      queries: delta('Questions'),
      reads: delta('Innodb_rows_read') + delta('Com_select'),
      writes: delta('Innodb_rows_inserted') + delta('Innodb_rows_updated') + delta('Innodb_rows_deleted'),
      buffer_pool_reads: delta('Innodb_buffer_pool_reads'),
      buffer_pool_read_requests: delta('Innodb_buffer_pool_read_requests'),
      deadlocks: delta('Innodb_deadlocks'),
      slow_queries: delta('Slow_queries'),
    };
  }
  return null;
}

function perOrder(value, orders) {
  if (!(orders > 0) || typeof value !== 'number') return null;
  return value / orders;
}

function capabilityGaps(platform) {
  const caps = readIfPresent(path.join(bench.adapterDir(platform), 'capabilities.json'), {});
  const gaps = [];
  for (const [name, entry] of Object.entries(caps.operations || {})) {
    if (entry && (entry.status === 'unsupported' || entry.status === 'partial')) {
      const reason = entry.reason || entry.notes || entry.status;
      gaps.push(`${name}: ${String(reason).replace(/\s+/g, ' ').slice(0, 240)}`);
    }
  }
  for (const gap of caps.semantic_gaps || []) gaps.push(`semantic: ${gap}`);
  return gaps;
}

function buildVerdict(opts) {
  const runDir = path.resolve(opts['run-dir']);
  const config = readIfPresent(path.join(runDir, 'config.json'), {});
  const manifest = readIfPresent(path.join(runDir, 'manifest.json'), {});
  const k6 = readIfPresent(path.join(runDir, 'k6-summary.json'), {});
  const resourceSummary = readIfPresent(path.join(runDir, 'resources-summary.json'), {});
  const invariantsFile = readIfPresent(path.join(runDir, 'invariants.json'), {});
  const before = readIfPresent(path.join(runDir, 'db-before.json'));
  const after = readIfPresent(path.join(runDir, 'db-after.json'));
  const nginx = readIfPresent(path.join(runDir, 'nginx-summary.json'), {});

  const platform = config.platform;
  if (!platform) throw new Error('config.json is missing platform; run collect.js init first');
  const profile = config.profile;
  const phase = config.phase || 'unknown';
  const orders = Number(opts.orders ?? k6.orders_completed ?? 0);
  const ordersCompleted = orders > 0 ? orders : bench.NA;

  const matrix = bench.loadYamlTolerant(path.join(bench.REPO_ROOT, 'matrix.yaml')).data || {};
  const p95Threshold = Number(opts['knee-p95-ms'] ?? matrix.slo?.p95_ms ?? 1000);
  const errorThreshold = Number(matrix.slo?.unexpected_error_rate ?? 0.01);
  const p95 = numberOrNa(k6.p95_ms);
  const unexpected = numberOrNa(k6.errors?.unexpected_error_rate);
  const fiveXx = nginx.five_xx;
  // Conservative: an unmeasured error rate or 5xx count cannot qualify as a knee.
  const knee = p95 >= 0 && p95 <= p95Threshold
    && unexpected >= 0 && unexpected < errorThreshold
    && (fiveXx === 0 || fiveXx === undefined);

  const db = dbDelta(before, after);
  const dbStep = db
    ? {
      ...db,
      orders: orders > 0 ? orders : bench.NA,
      cost_per_order: orders > 0 ? {
        transactions: perOrder(db.transactions, orders),
        reads: perOrder(db.reads, orders),
        writes: perOrder(db.writes, orders),
        queries: perOrder(db.queries, orders),
      } : null,
    }
    : null;

  const counters = invariantsFile.counters || {};
  const invariant = {
    negative_stock: numberOrNa(counters.negative_stock),
    oversold_orders: numberOrNa(counters.oversold_orders),
    duplicate_captures: numberOrNa(counters.duplicate_captures),
    coupon_reuse: numberOrNa(counters.coupon_reuse),
    deadlocks: numberOrNa(counters.deadlocks),
  };

  const limitations = [];
  if (k6.p99_ms === undefined || k6.p99_ms < 0) limitations.push('p99 is N/A: the k6 summary export did not contain p(99); use a raw summary or configure a p99 threshold.');
  if (!Object.keys(k6.status_counts || {}).length) limitations.push('HTTP status counts are N/A: the k6 summary export did not retain per-status submetrics; nginx-summary.json has proxy-side counts.');
  if (!db) limitations.push('DB cost per order is N/A: before/after database snapshots are missing or failed.');
  if (!(orders > 0)) limitations.push('orders_completed is N/A: no orders_completed metric was supplied.');
  if (invariantsFile.status && invariantsFile.status !== 'ok') limitations.push(`invariants: ${invariantsFile.status}${invariantsFile.reason ? ` (${invariantsFile.reason})` : ''}`);
  if (!bench.adapterPresent(platform)) limitations.push(`adapters/${platform} is absent; all capabilities are N/A and this is never counted as a failure.`);

  const verdict = {
    run_id: manifest.run_id || path.basename(runDir),
    platform,
    version: manifest.platform_version || 'unknown',
    profile,
    family: phase,
    steps: [{
      offered_rps: numberOrNa(k6.offered_rps),
      achieved_rps: numberOrNa(k6.achieved_rps),
      p50_ms: numberOrNa(k6.p50_ms),
      p95_ms: p95,
      p99_ms: numberOrNa(k6.p99_ms),
      errors: {
        ...(k6.errors || {}),
        nginx_5xx: typeof nginx.five_xx === 'number' ? nginx.five_xx : bench.NA,
      },
      status_counts: k6.status_counts || {},
      vus_max: numberOrNa(k6.vus_max),
      dropped_iterations: numberOrNa(k6.dropped_iterations),
      cpu_pct: numberOrNa(resourceSummary.sut_cpu_pct_of_limit?.median),
      mem_pct: numberOrNa(resourceSummary.sut_memory_pct_of_limit?.median),
      db: dbStep || { status: 'N/A', reason: 'no before/after database snapshot', cost_per_order: null },
      orders_completed: ordersCompleted,
      duration_seconds: typeof config.duration_seconds === 'number' && config.duration_seconds > 0 ? config.duration_seconds : bench.NA,
      knee,
    }],
    invariants: invariant,
    capabilities_gaps: capabilityGaps(platform),
    limitations,
  };
  return verdict;
}

/* ------------------------------------------------------------------------- */
/* CLI                                                                       */
/* ------------------------------------------------------------------------- */

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) { opts._ = opts._ || []; opts._.push(arg); continue; }
    i += 1;
    if (i >= argv.length) throw new Error(`${arg} needs a value`);
    opts[arg.slice(2)] = argv[i];
  }
  return opts;
}

function main(argv) {
  const sub = argv[0];
  const opts = parseArgs(argv.slice(1));
  if (sub === 'build') {
    const verdict = buildVerdict(opts);
    const errors = validateVerdict(verdict);
    const runDir = path.resolve(opts['run-dir']);
    if (errors.length) {
      bench.writeJson(path.join(runDir, 'verdict.invalid.json'), { verdict, errors });
      process.stderr.write(`[bench] verdict INVALID:\n  ${errors.join('\n  ')}\n`);
      process.exitCode = 1;
      return;
    }
    const file = bench.writeJson(path.join(runDir, 'verdict.json'), verdict);
    fs.rmSync(path.join(runDir, 'verdict.invalid.json'), { force: true });
    process.stderr.write(`[bench] verdict valid -> ${file}\n`);
    return;
  }
  if (sub === 'validate') {
    const file = opts._?.[0];
    if (!file) throw new Error('usage: verdict.js validate FILE');
    const verdict = bench.readJson(file);
    const errors = validateVerdict(verdict);
    if (errors.length) {
      process.stderr.write(`INVALID ${file}\n  ${errors.join('\n  ')}\n`);
      process.exitCode = 1;
      return;
    }
    process.stderr.write(`OK ${file}\n`);
    return;
  }
  if (sub === 'show') {
    const file = opts._?.[0];
    if (!file) throw new Error('usage: verdict.js show FILE');
    process.stdout.write(`${JSON.stringify(bench.readJson(file), null, 2)}\n`);
    return;
  }
  usage();
  if (sub) throw new Error(`unknown subcommand: ${sub}`);
}

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`[bench] verdict error: ${error.message}\n`);
    process.exit(2);
  }
}

module.exports = { validateSchema, validateVerdict, buildVerdict, dbDelta, capabilityGaps };
