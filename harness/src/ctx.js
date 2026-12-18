/**
 * The harness context (`ctx`).
 *
 * Every adapter receives one ctx per dispatched operation. The shape is the
 * union of what the adapters in this repository actually read, normalized so
 * no adapter has to know which other platform's naming convention is in use:
 *
 *   env        non-secret environment view (never logged)
 *   target     { baseUrl, url, baseURL, nginx, tls, appUpstream }
 *              baseUrl points at the shared Nginx entry point (:8080).
 *   dataset    canonical dataset config (dataset.js)
 *   adapter    adapter handle { platform, version, operations, capabilities,
 *              invoke(operation, ...args) }
 *   run        run metadata { runId, platform, version, profile, family,
 *              phase, step, repetition, startedAt, seed, dryRun, schedule }
 *   config     adapter-specific non-secret config (from env or runner)
 *   state      adapter-owned session/id fields (sessions, cartId, addresses,
 *              product pools, credentials supplied by the runner, ...)
 *
 * Bridge hooks (all adapters use a different subset):
 *   tag(fields), tags.add(fields), onRequest(fields), recordRequest(record)
 *   onResponse(record), http(url, init), fetch(url, init)
 *   runFixture(name, input), execFile(file, args, opts), exec(cmd, args, opts)
 *   db.query(sql), runSql(sql), sql(sql), readFile(path)
 *
 * Session handles are opaque and adapter-owned: the harness passes them back
 * unchanged. The harness never inspects a session.
 */

import { CANONICAL_DATASET } from './dataset.js';
import { createTagSink, normalizeTags, TAG_HEADER, encodeTags } from './tags.js';
import { CapabilityGapError } from './errors.js';
import { DEFAULT_PAGE_SIZE } from './pagination.js';

export const CTX_CONTRACT = Object.freeze({
  env: 'Non-secret environment view. Never logged by the harness.',
  target: 'HTTP target. baseUrl is the shared Nginx entry point (default http://127.0.0.1:8080).',
  dataset: 'Canonical logical dataset counts (dataset.yaml).',
  adapter: 'Adapter handle with platform/version/operations/capabilities/invoke().',
  run: 'Run metadata: ids, platform, version, profile, family, phase, step, repetition, seed, schedule.',
  config: 'Adapter-specific non-secret configuration.',
  state: 'Adapter-owned session and id fields. Opaque to the harness.',
  tag: 'Record {platform,family,operation,route,step} (and extras) for the current request.',
  'tags.add': 'Alias of tag() used by some adapters.',
  onRequest: 'Alias of tag() used by some adapters.',
  recordRequest: 'Alias of tag()/record sink used by some adapters.',
  onResponse: 'Optional response hook: {status,durationMs,bytes,...tags}.',
  http: 'Tagged fetch-compatible HTTP client.',
  fetch: 'Tagged fetch-compatible HTTP client (alias of http).',
  runFixture: 'Run adapters/<platform>/fixtures/<name>.sh through the runner.',
  execFile: 'Run a host process (runner only).',
  exec: 'Run a host process (runner only).',
  'db.query': 'Read-only SQL access for invariant probes.',
  runSql: 'Read-only SQL access for invariant probes.',
  sql: 'Read-only SQL access for invariant probes.',
  readFile: 'Runner-provided file reader for fixture/invariant assets.',
});

export function createSilentLogger() {
  const noop = () => {};
  return { debug: noop, info: noop, warn: noop, error: noop, log: noop };
}

/** Console logger that bounds each line and never prints env/config objects. */
export function createConsoleLogger(prefix = '[harness]', { maxLength = 500 } = {}) {
  const write = (level, message, fields) => {
    const suffix = fields && typeof fields === 'object'
      ? ` ${JSON.stringify(fields).slice(0, maxLength)}`
      : fields
        ? ` ${String(fields).slice(0, maxLength)}`
        : '';
    const line = `${prefix} ${message}${suffix}`.slice(0, maxLength);
    if (typeof console[level] === 'function') console[level](line);
    else console.log(line);
  };
  return {
    debug: (message, fields) => write('debug', message, fields),
    info: (message, fields) => write('info', message, fields),
    warn: (message, fields) => write('warn', message, fields),
    error: (message, fields) => write('error', message, fields),
    log: (message, fields) => write('log', message, fields),
  };
}

/** Minimal adapter handle used when no adapter is wired (inspect/mock mode). */
export function createNullAdapterHandle(platform = 'mock', operations = {}) {
  return {
    platform,
    version: '0.0.0',
    operations,
    capabilities: { operations: Object.fromEntries(Object.keys(operations).map((name) => [name, { status: 'supported' }])) },
    invoke: async (operation, ...args) => {
      const impl = operations[operation];
      if (typeof impl !== 'function') throw new CapabilityGapError(operation, 'adapter does not implement the operation');
      return impl(...args);
    },
  };
}

function pick(...values) {
  return values.find((value) => value !== undefined && value !== null);
}

function normalizeTarget(target = {}, env = {}) {
  const baseUrl = String(pick(target.baseUrl, target.url, target.baseURL, env.BENCH_BASE_URL, 'http://127.0.0.1:8080'))
    .replace(/\/+$/, '');
  return {
    baseUrl,
    url: baseUrl,
    baseURL: baseUrl,
    nginx: target.nginx !== false,
    tls: Boolean(target.tls ?? baseUrl.startsWith('https:')),
    appUpstream: target.appUpstream || target.upstream || null,
  };
}

function normalizeRun(run = {}) {
  return {
    runId: String(run.runId || run.id || 'local'),
    platform: run.platform || null,
    version: run.version || null,
    profile: run.profile || null,
    family: run.family || null,
    phase: run.phase || null,
    step: run.step ?? null,
    repetition: run.repetition ?? null,
    startedAt: run.startedAt || null,
    seed: run.seed ?? null,
    dryRun: Boolean(run.dryRun),
    schedule: run.schedule || null,
  };
}

function normalizeDataset(dataset = {}) {
  const out = { ...CANONICAL_DATASET };
  for (const [key, value] of Object.entries(dataset || {})) {
    if (value !== undefined && value !== null && key !== 'warnings' && key !== 'source') out[key] = value;
  }
  return out;
}

/**
 * Build a ctx. All inputs are optional; missing capabilities become typed
 * capability gaps when an adapter asks for them, never silent no-ops.
 */
export function buildCtx(input = {}) {
  const env = input.env || {};
  const target = normalizeTarget(input.target || {}, env);
  const run = normalizeRun(input.run || {});
  const adapter = input.adapter || createNullAdapterHandle(run.platform || 'mock');
  const platform = adapter.platform || run.platform || 'mock';
  const tagSink = createTagSink({ platform, onTag: input.hooks?.onTag });
  const baseLogger = input.logger || createSilentLogger();
  const fetch = input.fetch || input.http;
  const http = input.http || (input.fetch ? wrapFetchTags(input.fetch, tagSink, platform) : undefined);
  const fixtures = input.fixtures || {};
  const db = input.db || {};
  const stateInput = input.state || {};

  const runFixture = fixtures.runFixture
    || (fixtures.execFile
      ? (name, fixtureInput = {}) => fixtures.execFile(`${fixtures.fixturesDir || './fixtures'}/${name}.sh`, [], {
        env: { ...(fixtures.fixtureEnv || {}), ...(fixtureInput.env || {}) },
      })
      : () => {
        throw new CapabilityError('runFixture', 'the runner did not provide ctx.runFixture() or ctx.execFile()');
      });

  const execFile = fixtures.execFile
    || (() => {
      throw new CapabilityError('execFile', 'the runner did not provide ctx.execFile()');
    });
  const exec = fixtures.exec || (fixtures.execFile
    ? (command, args = [], options = {}) => fixtures.execFile(command, args, options)
    : () => {
      throw new CapabilityError('exec', 'the runner did not provide ctx.exec()');
    });

  const ctx = {
    /* documented groups */
    env,
    target,
    dataset: normalizeDataset(input.dataset),
    adapter,
    run,
    config: { ...(input.config || {}) },
    /* adapter-facing aliases */
    baseUrl: target.baseUrl,
    url: target.baseUrl,
    baseURL: target.baseUrl,
    platform,
    family: run.family || undefined,
    profile: run.profile || undefined,
    version: run.version || adapter.version || undefined,
    /* tagging fan-out */
    ...tagSink.hooks,
    requests: tagSink.records,
    /* transport */
    http,
    fetch,
    /* runner bridges */
    runFixture,
    execFile,
    exec,
    fixturesDir: fixtures.fixturesDir,
    fixtureEnv: fixtures.fixtureEnv,
    readFile: db.readFile || input.readFile,
    /* SQL (only present when the runner supplies it) */
    db: typeof db.query === 'function' ? db : undefined,
    runSql: db.runSql,
    sql: db.sql,
    invariantsSql: db.invariantsSql,
    invariantsSqlPath: db.invariantsSqlPath,
    tablePrefix: db.tablePrefix,
    /* adapter-owned state (sessions, ids, credential names supplied by runner) */
    ...stateInput,
    /* the same state as one object, for adapters that read ctx.state */
    state: stateInput,
    /* misc defaults adapters read */
    logger: baseLogger,
    userAgent: input.userAgent || 'commerce-bench-harness/1.0',
    timeoutMs: Number(input.timeoutMs ?? 30000),
    requestTimeoutMs: Number(input.requestTimeoutMs ?? input.timeoutMs ?? 30000),
    pageSize: Number(input.pageSize ?? DEFAULT_PAGE_SIZE),
    paymentMethod: input.paymentMethod || 'bench_fake',
    adminPath: input.adminPath || '/admin',
    adminUrl: input.adminUrl || `${target.baseUrl}/admin`,
    onResponse: input.hooks?.onResponse,
  };
  if (input.hooks?.recordRequest) {
    const original = ctx.recordRequest;
    ctx.recordRequest = (record) => {
      original(record);
      return input.hooks.recordRequest(record);
    };
  }
  return ctx;
}

function wrapFetchTags(fetchImpl, tagSink, platform) {
  return async (url, init = {}) => {
    const tags = normalizeTags(init.tags || {}, { platform });
    tagSink.emit(tags);
    const headers = { ...(init.headers || {}), [TAG_HEADER]: encodeTags(tags) };
    return fetchImpl(url, { ...init, headers });
  };
}

function CapabilityError(operation, message) {
  return new CapabilityGapError(operation, message);
}

/** Validate a ctx before a run. Returns {valid, errors, warnings}. */
export function validateCtx(ctx) {
  const errors = [];
  const warnings = [];
  if (!ctx || typeof ctx !== 'object') return { valid: false, errors: ['ctx is not an object'], warnings };
  if (!ctx.target?.baseUrl) errors.push('ctx.target.baseUrl is required');
  else {
    try {
      const url = new URL(ctx.target.baseUrl);
      if (!['http:', 'https:'].includes(url.protocol)) errors.push('ctx.target.baseUrl must be http(s)');
    } catch {
      errors.push(`ctx.target.baseUrl is not a valid URL: ${ctx.target.baseUrl}`);
    }
  }
  if (!ctx.adapter || typeof ctx.adapter.invoke !== 'function') errors.push('ctx.adapter.invoke is required');
  if (!ctx.run?.runId) errors.push('ctx.run.runId is required');
  if (typeof ctx.tag !== 'function') errors.push('ctx.tag is required');
  if (typeof ctx.recordRequest !== 'function') errors.push('ctx.recordRequest is required');
  for (const [key, value] of Object.entries(ctx.dataset || {})) {
    if (typeof value === 'number' && (!Number.isFinite(value) || value < 0)) errors.push(`ctx.dataset.${key} must be a non-negative number`);
  }
  if (ctx.target?.nginx === false) warnings.push('target is not marked as the shared Nginx entry point');
  if (ctx.target?.baseUrl && !/:8080(?:\/|$)/.test(ctx.target.baseUrl)) {
    warnings.push('target is not the default Nginx port 8080; confirm the runner overlay');
  }
  const secretPattern = /(password|secret|token|authorization|api[-_]?key|consumer[-_]?key)/i;
  for (const [group, value] of [['config', ctx.config], ['run', ctx.run]]) {
    for (const key of Object.keys(value || {})) {
      if (secretPattern.test(key) && value[key]) errors.push(`ctx.${group}.${key} looks like a secret and must not be in run metadata`);
    }
  }
  return { valid: errors.length === 0, errors, warnings };
}
