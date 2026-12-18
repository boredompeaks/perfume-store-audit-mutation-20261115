/**
 * Bounded result writer.
 *
 * verdict.json follows schemas/verdict.schema.json. The validator here is a
 * small hand-written implementation of exactly that schema (no dependency),
 * so the harness can check its own output in k6 and Node alike.
 *
 * Everything written is bounded: numbers are finite, arrays are capped,
 * strings are truncated and secret-looking values are redacted.
 */

import { round } from './stats.js';

export const LIMITS = Object.freeze({
  runId: 120,
  platform: 40,
  version: 80,
  profile: 20,
  family: 80,
  steps: 200,
  errors: 40,
  statusCounts: 40,
  invariantsKeys: 20,
  capabilitiesGaps: 50,
  limitations: 50,
  string: 200,
  bytes: 512 * 1024,
});

const PLATFORMS = Object.freeze(['cartwright', 'saleor', 'medusa', 'bagisto', 'woocommerce']);
const PROFILES = Object.freeze(['oob', 'tuned']);
const SECRET_KEY = /(password|passwd|secret|token|authorization|api[-_]?key|consumer[-_]?key|credential|cookie)/i;
const SECRET_VALUE = /(bearer\s+[A-Za-z0-9._~+/=-]{8,}|basic\s+[A-Za-z0-9+/=]{8,}|-----BEGIN [A-Z ]+PRIVATE KEY-----)/gi;

function boundedString(value, max = LIMITS.string) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(SECRET_VALUE, '[redacted]')
    .slice(0, max);
}

function boundedNumber(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function boundedCountMap(value, maxKeys) {
  const out = {};
  for (const [key, entry] of Object.entries(value || {}).slice(0, maxKeys)) {
    out[boundedString(key, 64)] = round(boundedNumber(entry));
  }
  return out;
}

function sanitizeObject(value, depth = 0) {
  if (depth > 4) return '[depth-limit]';
  if (Array.isArray(value)) return value.slice(0, 50).map((entry) => sanitizeObject(entry, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, entry] of Object.entries(value).slice(0, 50)) {
      if (SECRET_KEY.test(key)) {
        out[key] = '[redacted]';
        continue;
      }
      out[boundedString(key, 64)] = sanitizeObject(entry, depth + 1);
    }
    return out;
  }
  if (typeof value === 'string') return boundedString(value);
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  return value;
}

export function emptyInvariants(overrides = {}) {
  return {
    negative_stock: 0,
    oversold_orders: 0,
    duplicate_captures: 0,
    coupon_reuse: 0,
    ...overrides,
  };
}

function sanitizeStep(step = {}) {
  return {
    offered_rps: round(boundedNumber(step.offered_rps)),
    achieved_rps: round(boundedNumber(step.achieved_rps)),
    p50_ms: round(boundedNumber(step.p50_ms)),
    p95_ms: round(boundedNumber(step.p95_ms)),
    p99_ms: round(boundedNumber(step.p99_ms)),
    errors: boundedCountMap(step.errors, LIMITS.errors),
    ...(step.status_counts ? { status_counts: boundedCountMap(step.status_counts, LIMITS.statusCounts) } : {}),
    ...(step.vus_max !== undefined ? { vus_max: round(boundedNumber(step.vus_max)) } : {}),
    ...(step.dropped_iterations !== undefined ? { dropped_iterations: round(boundedNumber(step.dropped_iterations)) } : {}),
    ...(step.cpu_pct !== undefined ? { cpu_pct: round(boundedNumber(step.cpu_pct)) } : {}),
    ...(step.mem_pct !== undefined ? { mem_pct: round(boundedNumber(step.mem_pct)) } : {}),
    ...(step.db ? { db: sanitizeObject(step.db) } : {}),
    ...(step.orders_completed !== undefined ? { orders_completed: round(boundedNumber(step.orders_completed)) } : {}),
    ...(step.knee !== undefined ? { knee: Boolean(step.knee) } : {}),
    ...(step.slo_ok !== undefined ? { slo_ok: Boolean(step.slo_ok) } : {}),
  };
}

/**
 * Build a verdict from run inputs. Unknown fields are dropped by design.
 */
export function buildVerdict({
  runId, platform, version, profile, family, steps = [], invariants = {}, capabilitiesGaps = [], limitations = [],
}) {
  return {
    run_id: boundedString(runId, LIMITS.runId),
    platform: boundedString(platform, LIMITS.platform),
    version: boundedString(version, LIMITS.version),
    profile: boundedString(profile, LIMITS.profile),
    family: boundedString(family, LIMITS.family),
    steps: steps.slice(0, LIMITS.steps).map(sanitizeStep),
    invariants: {
      negative_stock: Math.trunc(boundedNumber(invariants.negative_stock)),
      oversold_orders: Math.trunc(boundedNumber(invariants.oversold_orders)),
      duplicate_captures: Math.trunc(boundedNumber(invariants.duplicate_captures)),
      coupon_reuse: Math.trunc(boundedNumber(invariants.coupon_reuse)),
      ...(invariants.deadlocks !== undefined ? { deadlocks: Math.trunc(boundedNumber(invariants.deadlocks)) } : {}),
    },
    capabilities_gaps: capabilitiesGaps.slice(0, LIMITS.capabilitiesGaps).map((entry) => boundedString(entry)),
    limitations: limitations.slice(0, LIMITS.limitations).map((entry) => boundedString(entry)),
  };
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Validate against the shape of schemas/verdict.schema.json. */
export function validateVerdict(verdict) {
  const errors = [];
  if (!isObject(verdict)) return { valid: false, errors: ['verdict must be an object'] };
  for (const key of ['run_id', 'platform', 'version', 'profile', 'family', 'steps', 'invariants']) {
    if (!(key in verdict)) errors.push(`missing required property: ${key}`);
  }
  if ('platform' in verdict && !PLATFORMS.includes(verdict.platform)) errors.push(`platform must be one of ${PLATFORMS.join(', ')}`);
  if ('profile' in verdict && !PROFILES.includes(verdict.profile)) errors.push(`profile must be one of ${PROFILES.join(', ')}`);
  for (const key of ['run_id', 'platform', 'version', 'family']) {
    if (key in verdict && typeof verdict[key] !== 'string') errors.push(`${key} must be a string`);
  }
  if ('steps' in verdict) {
    if (!Array.isArray(verdict.steps)) errors.push('steps must be an array');
    else {
      verdict.steps.forEach((step, index) => {
        if (!isObject(step)) {
          errors.push(`steps[${index}] must be an object`);
          return;
        }
        for (const key of ['offered_rps', 'achieved_rps', 'p50_ms', 'p95_ms', 'p99_ms', 'errors']) {
          if (!(key in step)) errors.push(`steps[${index}] missing ${key}`);
        }
        for (const key of ['offered_rps', 'achieved_rps', 'p50_ms', 'p95_ms', 'p99_ms']) {
          if (key in step && typeof step[key] !== 'number') errors.push(`steps[${index}].${key} must be a number`);
        }
        if ('errors' in step && !isObject(step.errors)) errors.push(`steps[${index}].errors must be an object`);
      });
    }
  }
  if ('invariants' in verdict) {
    if (!isObject(verdict.invariants)) errors.push('invariants must be an object');
    else {
      for (const key of ['negative_stock', 'oversold_orders', 'duplicate_captures', 'coupon_reuse']) {
        if (!(key in verdict.invariants)) errors.push(`invariants missing ${key}`);
        else if (!Number.isInteger(verdict.invariants[key])) errors.push(`invariants.${key} must be an integer`);
      }
      if ('deadlocks' in verdict.invariants && !Number.isInteger(verdict.invariants.deadlocks)) {
        errors.push('invariants.deadlocks must be an integer');
      }
    }
  }
  if ('capabilities_gaps' in verdict && !Array.isArray(verdict.capabilities_gaps)) errors.push('capabilities_gaps must be an array');
  if ('limitations' in verdict && !Array.isArray(verdict.limitations)) errors.push('limitations must be an array');
  return { valid: errors.length === 0, errors };
}

/** Bounded JSON text. */
export function boundedJson(value, { maxBytes = LIMITS.bytes } = {}) {
  const text = JSON.stringify(value, null, 2);
  if (text.length <= maxBytes) return text;
  return `${text.slice(0, maxBytes)}\n"...truncated to ${maxBytes} bytes"`;
}

/**
 * Write a verdict through an injected writer (Node: fs; k6: handleSummary
 * return value). Returns {verdict, json, validation}.
 */
export function writeVerdict(verdict, writer, { path = 'verdict.json', maxBytes = LIMITS.bytes } = {}) {
  const validation = validateVerdict(verdict);
  const json = boundedJson(verdict, { maxBytes });
  if (typeof writer === 'function') writer(path, json);
  return { verdict, json, validation };
}
