/**
 * Post-hoc step collection from captured k6 samples.
 *
 * The k6 scripts do not analyze during the run. They emit tagged metrics, and
 * k6 writes every sample (`--out json=results.json`). This module buckets those
 * samples into fixed windows, computes latency percentiles and error counts,
 * attaches the scheduled offered rate and optional resource samples, and
 * feeds the result to slo.js.
 *
 * k6 JSON lines look like:
 *   {"type":"Point","metric":"bench_op_duration_ms",
 *    "data":{"time":"2026-...","value":42,"tags":{"family":"checkout",...}}}
 */

import { quantileSorted, sortNumeric, round } from './stats.js';
import { isSetupFamily } from './metrics.js';

const DEFAULT_BUCKET_SECONDS = 30;

function parseLine(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

/** Parse k6 --out json lines, keeping only Point samples. */
export function parseK6JsonLines(text) {
  const samples = [];
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim()) continue;
    const entry = parseLine(line);
    if (!entry || entry.type !== 'Point' || !entry.metric || !entry.data) continue;
    const time = Date.parse(entry.data.time);
    if (!Number.isFinite(time)) continue;
    samples.push({
      metric: entry.metric,
      time,
      value: Number(entry.data.value) || 0,
      tags: entry.data.tags || {},
    });
  }
  return samples;
}

/** Average scheduled arrival rate over [startSecond, endSecond). */
export function averageScheduledRate(shape, startSecond, endSecond) {
  if (!shape || !shape.segments?.length) return 0;
  const start = Math.max(0, startSecond);
  const end = Math.min(shape.totalSeconds, endSecond);
  if (end <= start) return rateAt(shape, start);
  let weighted = 0;
  for (const segment of shape.segments) {
    const overlap = Math.min(end, segment.endSecond) - Math.max(start, segment.startSecond);
    if (overlap > 0) weighted += overlap * segment.rps;
  }
  return round(weighted / (end - start));
}

function emptyBucket(index, bucketSeconds, startTime) {
  return {
    index,
    start_ms: startTime + index * bucketSeconds * 1000,
    bucket_seconds: bucketSeconds,
    iterations: 0,
    durations: [],
    outcomes: {},
    statusCounts: {},
    orders: 0,
    vusMax: 0,
    dropped: 0,
  };
}

function bucketIndex(time, startTime, bucketMs) {
  return Math.max(0, Math.floor((time - startTime) / bucketMs));
}

/**
 * Bucket samples into steps.
 * @param {Array} samples output of parseK6JsonLines
 * @param {{bucketSeconds?:number,startTime?:number,shape?:object,resources?:Array,maxBuckets?:number}} options
 */
export function collectSteps(samples, options = {}) {
  const bucketSeconds = options.bucketSeconds || DEFAULT_BUCKET_SECONDS;
  const bucketMs = bucketSeconds * 1000;
  const startTime = options.startTime ?? (samples.length ? Math.min(...samples.map((sample) => sample.time)) : Date.now());
  const maxBuckets = options.maxBuckets ?? 2000;
  const buckets = new Map();
  const get = (index) => {
    if (!buckets.has(index)) buckets.set(index, emptyBucket(index, bucketSeconds, startTime));
    return buckets.get(index);
  };

  for (const sample of samples) {
    const index = bucketIndex(sample.time, startTime, bucketMs);
    if (index > maxBuckets) continue;
    const bucket = get(index);
    const setup = isSetupFamily(sample.tags.family);
    switch (sample.metric) {
      case 'bench_iteration':
        if (!setup) bucket.iterations += sample.value;
        break;
      case 'bench_op_duration_ms':
      case 'bench_family_duration_ms':
        if (!setup) bucket.durations.push(sample.value);
        break;
      case 'bench_op_outcome':
      case 'bench_family_outcome': {
        if (setup) break;
        const outcome = sample.tags.outcome || 'unknown';
        bucket.outcomes[outcome] = (bucket.outcomes[outcome] || 0) + sample.value;
        break;
      }
      case 'bench_http_status':
        // Setup traffic never contributes to the status counts that feed the
        // 5xx SLO (harness/src/slo.js count5xx).
        if (!setup) bucket.statusCounts[String(sample.tags.status)] = (bucket.statusCounts[String(sample.tags.status)] || 0) + sample.value;
        break;
      case 'bench_orders_completed':
        bucket.orders += sample.value;
        break;
      case 'vus_max':
        bucket.vusMax = Math.max(bucket.vusMax, sample.value);
        break;
      case 'dropped_iterations':
        bucket.dropped += sample.value;
        break;
      default:
        break;
    }
  }

  const resources = bucketResources(options.resources || [], startTime, bucketMs, maxBuckets);
  const sorted = [...buckets.values()].sort((a, b) => a.index - b.index);
  return sorted.map((bucket) => {
    const durations = sortNumeric(bucket.durations);
    const requests = Object.values(bucket.outcomes).reduce((sum, count) => sum + count, 0);
    const resource = resources.get(bucket.index) || {};
    const startSecond = (bucket.start_ms - startTime) / 1000;
    return {
      index: bucket.index,
      window_start: new Date(bucket.start_ms).toISOString(),
      window_seconds: bucketSeconds,
      offered_rps: options.shape ? averageScheduledRate(options.shape, startSecond, startSecond + bucketSeconds) : round(bucket.iterations / bucketSeconds),
      achieved_rps: round(bucket.iterations / bucketSeconds),
      p50_ms: round(quantileSorted(durations, 0.5)),
      p95_ms: round(quantileSorted(durations, 0.95)),
      p99_ms: round(quantileSorted(durations, 0.99)),
      requests,
      errors: Object.fromEntries(Object.entries(bucket.outcomes).sort(([a], [b]) => a.localeCompare(b))),
      status_counts: { ...bucket.statusCounts },
      orders_completed: bucket.orders,
      vus_max: bucket.vusMax,
      dropped_iterations: bucket.dropped,
      ...(resource.cpu_pct !== undefined ? { cpu_pct: resource.cpu_pct } : {}),
      ...(resource.mem_pct !== undefined ? { mem_pct: resource.mem_pct } : {}),
      ...(resource.db ? { db: resource.db } : {}),
    };
  });
}

function bucketResources(resources, startTime, bucketMs, maxBuckets) {
  const buckets = new Map();
  for (const resource of resources) {
    const time = typeof resource.time === 'number' ? resource.time : Date.parse(resource.time);
    if (!Number.isFinite(time)) continue;
    const index = bucketIndex(time, startTime, bucketMs);
    if (index > maxBuckets) continue;
    const bucket = buckets.get(index) || { cpu: [], mem: [], db: [] };
    if (Number.isFinite(resource.cpu_pct)) bucket.cpu.push(resource.cpu_pct);
    if (Number.isFinite(resource.mem_pct)) bucket.mem.push(resource.mem_pct);
    if (resource.db) bucket.db.push(resource.db);
    buckets.set(index, bucket);
  }
  const out = new Map();
  for (const [index, bucket] of buckets.entries()) {
    const average = (values) => (values.length ? round(values.reduce((sum, value) => sum + value, 0) / values.length) : undefined);
    out.set(index, {
      cpu_pct: average(bucket.cpu),
      mem_pct: average(bucket.mem),
      ...(bucket.db.length ? { db: bucket.db[bucket.db.length - 1] } : {}),
    });
  }
  return out;
}
