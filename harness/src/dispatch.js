/**
 * Operation dispatch.
 *
 * The dispatcher is the only place that calls an adapter. It resolves the
 * declared capability, invokes the adapter with the harness ctx, classifies
 * the result and records per-operation/per-family metrics. Session handles
 * are passed through untouched.
 */

import { CapabilityGapError } from './errors.js';
import { classifyError, OUTCOMES } from './classify.js';

/** Operations from docs/ADAPTER-CONTRACT.md. */
export const CONTRACT_OPERATIONS = Object.freeze([
  'init', 'seed', 'reset', 'login', 'logout',
  'catalogList', 'productDetail', 'search',
  'cartAdd', 'cartUpdate', 'cartRemove', 'couponApply',
  'checkout', 'pay', 'orderRead',
  'adminRead', 'adminMutate', 'invariants',
]);

/** Matrix and adapter extras that are allowed but not required. */
export const OPTIONAL_OPERATIONS = Object.freeze([
  'refresh', 'register', 'forgotPassword',
]);

export const ALL_OPERATIONS = Object.freeze([...CONTRACT_OPERATIONS, ...OPTIONAL_OPERATIONS]);

const UNSUPPORTED = new Set(['unsupported', 'n/a', 'na', 'gap', 'not_supported', 'not-supported', 'missing']);
const SUPPORTED = new Set(['supported', 'partial', 'ok', 'yes', true]);

export function normalizeCapability(entry) {
  if (entry === undefined || entry === null) return { status: 'undeclared' };
  if (typeof entry === 'boolean') return { status: entry ? 'supported' : 'unsupported' };
  if (typeof entry === 'string') return { status: entry.toLowerCase() };
  return { ...entry, status: String(entry.status ?? 'undeclared').toLowerCase() };
}

/** Find a capability declaration across the manifest shapes in this repo. */
export function capabilityFor(adapter, operation) {
  const manifest = adapter?.capabilities || adapter?.manifest || {};
  const entry = manifest.operations?.[operation]
    ?? manifest.capabilities?.[operation]
    ?? (manifest[operation] && typeof manifest[operation] === 'object' ? manifest[operation] : undefined);
  if (entry !== undefined) return normalizeCapability(entry);
  if (typeof adapter?.operations?.[operation] === 'function') return { status: 'undeclared' };
  return { status: 'unsupported', reason: 'adapter does not implement the operation' };
}

export function isDeclaredUnsupported(capability) {
  return UNSUPPORTED.has(capability.status) || (capability.status === false);
}

export function isDeclaredSupported(capability) {
  return SUPPORTED.has(capability.status);
}

function operationFamily(matrix, operation) {
  if (!matrix?.families) return null;
  for (const [name, family] of Object.entries(matrix.families)) {
    if ((family.operations || []).includes(operation)) return name;
  }
  return null;
}

/**
 * Create a dispatcher.
 *
 * @param {object} options
 * @param {object} options.adapter adapter handle
 * @param {object} options.ctx harness ctx
 * @param {object} [options.matrix] normalized matrix (for family inference)
 * @param {(record:object)=>void} [options.onRecord] metric sink
 * @param {()=>number} [options.clock]
 */
export function createDispatcher({
  adapter, ctx, matrix = null, onRecord = null, clock = () => Date.now(), maxArgs = 16,
}) {
  if (!adapter || typeof adapter.invoke !== 'function') {
    throw new Error('createDispatcher requires an adapter handle with invoke()');
  }
  const invoke = (operation, args) => adapter.invoke(operation, ctx, ...args.slice(0, maxArgs));

  async function dispatchCall({ operation, args = [], family = null } = {}) {
    // Init is setup, never a measured workload family, regardless of what the
    // adapter or caller tags its probes as.
    const resolvedFamily = operation === 'init'
      ? 'setup'
      : (family || ctx?.family || operationFamily(matrix, operation) || 'unspecified');
    const startedAt = clock();
    const before = ctx?.requests ? ctx.requests.length : 0;
    const previousFamily = ctx?.family;
    if (ctx) ctx.family = resolvedFamily;
    let result;
    let error = null;
    try {
      const capability = capabilityFor(adapter, operation);
      if (isDeclaredUnsupported(capability)) {
        throw new CapabilityGapError(
          operation,
          capability.reason || `declared ${capability.status} in the capability manifest`,
          { capability },
        );
      }
      result = await invoke(operation, args);
    } catch (caught) {
      error = caught;
    } finally {
      if (ctx) ctx.family = previousFamily;
    }
    const durationMs = Math.max(0, clock() - startedAt);
    const classified = classifyError(error, { family: resolvedFamily, operation });
    const emitted = ctx?.requests ? ctx.requests.slice(before) : [];
    if (!emitted.length && ctx?.tag) {
      // Guarantee metrics/tagging even when the adapter failed before HTTP.
      try {
        ctx.tag({ family: resolvedFamily, operation, route: operation, step: 'dispatch' });
      } catch {
        /* never mask the original error */
      }
    }
    const capabilityGap = classified.outcome === OUTCOMES.CAPABILITY_GAP;
    const record = {
      ok: !error,
      operation,
      family: resolvedFamily,
      outcome: classified.outcome,
      expected: classified.expected,
      capabilityGap,
      // N/A work: a gap, or an expected negative that never reached HTTP.
      skipped: capabilityGap || (classified.outcome === OUTCOMES.EXPECTED_NEGATIVE && emitted.length === 0),
      httpRequests: emitted.length,
      unexpected: !classified.expected && classified.outcome !== OUTCOMES.OK,
      durationMs,
      tags: emitted.length ? emitted[emitted.length - 1] : null,
      error: error ? {
        name: classified.name,
        code: classified.code,
        status: classified.status,
        message: classified.message,
      } : null,
      result: error ? undefined : result,
    };
    if (typeof onRecord === 'function') onRecord(record);
    return record;
  }

  async function dispatchOrThrow(options) {
    const record = await dispatchCall(options);
    if (!record.ok) {
      const error = new Error(record.error?.message || `${record.operation} failed`);
      error.name = record.error?.name || 'AdapterOperationError';
      error.code = record.error?.code;
      error.status = record.error?.status;
      error.classification = record;
      throw error;
    }
    return record.result;
  }

  return { dispatchCall, dispatchOrThrow, adapter, ctx };
}

/** Group capability declarations into supported / partial / unsupported. */
export function capabilitySummary(adapter) {
  const summary = { supported: [], partial: [], unsupported: [], undeclared: [] };
  for (const operation of ALL_OPERATIONS) {
    const capability = capabilityFor(adapter, operation);
    if (capability.status === 'supported') summary.supported.push(operation);
    else if (capability.status === 'partial') summary.partial.push(operation);
    else if (UNSUPPORTED.has(capability.status)) summary.unsupported.push(operation);
    else summary.undeclared.push(operation);
  }
  return summary;
}
