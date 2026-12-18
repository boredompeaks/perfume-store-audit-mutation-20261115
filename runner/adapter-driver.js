#!/usr/bin/env node
'use strict';

/**
 * adapter-driver.js - HTTP adapter driver for real-platform k6 runs.
 *
 * The k6 harness (harness/k6/lib/harness.js) cannot load Node adapters, so it
 * reaches them through this small JSON service:
 *
 *   POST /dispatch
 *   {"platform":"cartwright","operation":"catalogList",
 *    "args":[null,{"cursor":null}],"phase":"combined_full",
 *    "family":"catalog_reads","iteration":12}
 *   -> 200 {"result":..., "durationMs":12, "requests":[...]}
 *   -> 200 {"error":{"name","code","status","expected","message"}, ...}
 *
 * Adapter business rejections (including expected negatives and capability
 * gaps) are always HTTP 200 with an `error` object, because the harness
 * classifies them from the body. Protocol failures use 4xx, and driver
 * failures (adapter missing or failed to load) use 503.
 *
 * Usage:
 *   node runner/adapter-driver.js [--platform NAME] [--host HOST] [--port N]
 *   ADAPTER_DRIVER_HOST / ADAPTER_DRIVER_PORT / ADAPTER_DRIVER_PLATFORM
 *   ADAPTER_DRIVER_MAX_REQUEST_BYTES   (default 1 MiB)
 *   ADAPTER_DRIVER_MAX_RESPONSE_BYTES  (default 8 MiB)
 *   ADAPTER_DRIVER_BODY_TIMEOUT_MS     (default 60000)
 *   ADAPTER_DRIVER_SHUTDOWN_TIMEOUT_MS (default 10000)
 *
 * It binds loopback by default, never logs adapter environment values, and
 * shuts down gracefully on SIGINT/SIGTERM (stop accepting, drain, then exit).
 * bench.sh starts and stops it automatically around k6 runs.
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const RUNNER_DIR = __dirname;
const REPO_ROOT = path.resolve(RUNNER_DIR, '..');

const CONTRACT_OPERATIONS = Object.freeze([
  'init', 'seed', 'reset', 'login', 'logout',
  'catalogList', 'productDetail', 'search',
  'cartAdd', 'cartUpdate', 'cartRemove', 'couponApply',
  'checkout', 'pay', 'orderRead',
  'adminRead', 'adminMutate', 'invariants',
]);

/** Operations that bootstrap a session (or need none). */
const SESSIONLESS_OPERATIONS = Object.freeze([
  'init', 'seed', 'reset', 'invariants',
  'login', 'register', 'forgotPassword',
]);

/** Operations whose result is a new reusable session handle. */
const AUTH_RESULT_OPERATIONS = Object.freeze(['login', 'register']);

const MAX_SESSIONS = 100000;

/**
 * Fairness: one documented page size for every adapter, mirrored from
 * harness/src/pagination.js. The k6 harness also sends it in the payload.
 */
const DEFAULT_PAGE_SIZE = 20;

/**
 * Fairness: auth refresh/retry is explicitly NONE for every platform at the
 * driver boundary. Adapter-internal refresh is disabled by presenting a
 * session view without refresh credentials to workload operations (the
 * `refresh` operation still receives the real session). This keeps one retry
 * budget (one attempt, no backoff) instead of letting Cartwright/Saleor retry
 * while Medusa/Bagisto/WooCommerce do not.
 */
const AUTH_RETRY_POLICY = Object.freeze({
  policy: 'none',
  attempts: 1,
  refreshed: false,
  backoffMs: 0,
});

const SESSION_REFRESH_FIELDS = Object.freeze(['refresh', 'refreshToken', 'refresh_token']);

/**
 * Hide refresh credentials from workload calls; `refresh` keeps the handle.
 * A proxy (not a copy) is used so every other adapter-owned mutation still
 * lands on the stored session.
 */
function sessionForOperation(operation, session) {
  if (operation === 'refresh' || !session || typeof session !== 'object') return session;
  const hidden = (key) => typeof key === 'string' && SESSION_REFRESH_FIELDS.includes(key);
  return new Proxy(session, {
    get(target, key, receiver) {
      return hidden(key) ? undefined : Reflect.get(target, key, receiver);
    },
    has(target, key) {
      return hidden(key) ? false : Reflect.has(target, key);
    },
    ownKeys(target) {
      return Reflect.ownKeys(target).filter((key) => !hidden(key));
    },
    getOwnPropertyDescriptor(target, key) {
      return hidden(key) ? undefined : Reflect.getOwnPropertyDescriptor(target, key);
    },
    set(target, key, value) {
      if (hidden(key)) return true;
      return Reflect.set(target, key, value, target);
    },
    defineProperty(target, key, descriptor) {
      if (hidden(key)) return true;
      return Reflect.defineProperty(target, key, descriptor);
    },
    deleteProperty(target, key) {
      if (hidden(key)) return true;
      return Reflect.deleteProperty(target, key);
    },
  });
}

/**
 * Adapter HTTP statuses visible at the driver boundary: statuses recorded by
 * ctx.onResponse/tag plus the adapter error status. In driver mode k6 only sees
 * the driver POST, so these are replayed into bench_http_status and
 * bench_http_5xx_rate by the harness.
 */
function collectHttpStatuses(requests = [], { error = null, result = null } = {}) {
  const statuses = [];
  const add = (value) => {
    const number = Number(value);
    if (Number.isInteger(number) && number >= 100 && number <= 599) statuses.push(number);
  };
  for (const record of Array.isArray(requests) ? requests : []) {
    add(record?.status ?? record?.statusCode ?? record?.httpStatus);
  }
  const errorStatus = statusOf(error);
  // Request records are the most granular source; add the thrown status only
  // when no recorded request already accounts for it.
  if (errorStatus !== undefined && !statuses.includes(errorStatus)) add(errorStatus);
  // A tolerated 5xx may only survive in the adapter result.
  if (result && typeof result === 'object') {
    for (const value of [result.status, result.statusCode, result.httpStatus, result.response?.status]) {
      const number = Number(value);
      if (number >= 500 && number <= 599 && !statuses.includes(number)) statuses.push(number);
    }
  }
  return statuses;
}

const DEFAULTS = Object.freeze({
  host: '127.0.0.1',
  port: 9090,
  platform: 'cartwright',
  maxRequestBytes: 1024 * 1024,
  maxResponseBytes: 8 * 1024 * 1024,
  bodyTimeoutMs: 60000,
  shutdownTimeoutMs: 10000,
  maxArgs: 32,
  maxRequestsInResponse: 100,
});

/* ------------------------------------------------------------------------- */
/* Errors and bounded serialization                                          */
/* ------------------------------------------------------------------------- */

class DriverError extends Error {
  constructor(code, message, { status = 500, details } = {}) {
    super(message);
    this.name = this.constructor.name;
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

function statusOf(error) {
  const status = error?.status ?? error?.statusCode ?? error?.details?.status ?? error?.response?.status;
  const number = Number(status);
  return Number.isFinite(number) ? number : undefined;
}

/**
 * Only public markers cross the driver boundary. `details` may contain request
 * bodies or credentials, so it is deliberately never serialized.
 */
function serializeError(error) {
  const name = String(error?.name || error?.constructor?.name || 'Error').slice(0, 100);
  const code = error?.code ?? error?.details?.code ?? null;
  const status = statusOf(error);
  const expected = error?.expected === true || /ExpectedNegative/i.test(name) || undefined;
  const payload = {
    name,
    code: code === undefined ? null : code,
    status: status === undefined ? null : status,
    expected,
    message: String(error?.message ?? error).slice(0, 500),
  };
  for (const key of Object.keys(payload)) if (payload[key] === undefined) delete payload[key];
  return payload;
}

function jsonReplacer() {
  const seen = new WeakSet();
  return (key, value) => {
    if (typeof value === 'bigint') return value.toString();
    if (value && typeof value === 'object') {
      if (seen.has(value)) return '[Circular]';
      seen.add(value);
    }
    return value;
  };
}

function serialize(value) {
  return JSON.stringify(value, jsonReplacer());
}

function boundRequests(requests, max = DEFAULTS.maxRequestsInResponse) {
  const list = Array.isArray(requests) ? requests.slice(-max) : [];
  return list.map((record) => {
    const out = {};
    for (const [key, value] of Object.entries(record || {})) {
      if (value === undefined || typeof value === 'function') continue;
      if (typeof value === 'string') out[key] = value.slice(0, 200);
      else if (value === null || ['number', 'boolean'].includes(typeof value)) out[key] = value;
      else {
        try {
          out[key] = JSON.parse(serialize(value).slice(0, 500));
        } catch {
          out[key] = '[unserializable]';
        }
      }
    }
    return out;
  });
}

/* ------------------------------------------------------------------------- */
/* Configuration                                                             */
/* ------------------------------------------------------------------------- */

function positiveInt(value, fallback) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : fallback;
}

function readDriverConfig(env = process.env) {
  return {
    host: env.ADAPTER_DRIVER_HOST || DEFAULTS.host,
    port: positiveInt(env.ADAPTER_DRIVER_PORT, DEFAULTS.port),
    platform: env.ADAPTER_DRIVER_PLATFORM || env.PLATFORM || DEFAULTS.platform,
    adapterPath: env.ADAPTER_DRIVER_ADAPTER_PATH || null,
    maxRequestBytes: positiveInt(env.ADAPTER_DRIVER_MAX_REQUEST_BYTES, DEFAULTS.maxRequestBytes),
    maxResponseBytes: positiveInt(env.ADAPTER_DRIVER_MAX_RESPONSE_BYTES, DEFAULTS.maxResponseBytes),
    bodyTimeoutMs: positiveInt(env.ADAPTER_DRIVER_BODY_TIMEOUT_MS, DEFAULTS.bodyTimeoutMs),
    shutdownTimeoutMs: positiveInt(env.ADAPTER_DRIVER_SHUTDOWN_TIMEOUT_MS, DEFAULTS.shutdownTimeoutMs),
    baseUrl: (env.BENCH_BASE_URL || env.BENCH_TARGET_URL || 'http://127.0.0.1:8080').replace(/\/+$/, ''),
    quiet: env.ADAPTER_DRIVER_QUIET === '1' || env.ADAPTER_DRIVER_QUIET === 'true',
  };
}

/* ------------------------------------------------------------------------- */
/* Logger: bounded lines, never environment or config objects                 */
/* ------------------------------------------------------------------------- */

function createLogger({ stream = process.stderr, quiet = false, debug = false, prefix = '[adapter-driver]' } = {}) {
  const write = (level, message, fields) => {
    if (quiet || (level === 'debug' && !debug)) return;
    let suffix = '';
    if (fields && typeof fields === 'object' && Object.keys(fields).length) {
      try {
        suffix = ` ${serialize(fields).slice(0, 500)}`;
      } catch {
        suffix = '';
      }
    }
    stream.write(`${prefix} ${level} ${String(message).slice(0, 500)}${suffix}\n`);
  };
  return {
    debug: (message, fields) => write('debug', message, fields),
    info: (message, fields) => write('info', message, fields),
    warn: (message, fields) => write('warn', message, fields),
    error: (message, fields) => write('error', message, fields),
  };
}

/* ------------------------------------------------------------------------- */
/* Adapter loading                                                           */
/* ------------------------------------------------------------------------- */

function validPlatformName(platform) {
  return typeof platform === 'string' && /^[a-z][a-z0-9_-]{0,63}$/.test(platform);
}

function adapterFile(platform, { adapterPath = null, repoRoot = REPO_ROOT } = {}) {
  if (adapterPath) return path.resolve(adapterPath);
  return path.join(repoRoot, 'adapters', platform, 'adapter.js');
}

async function loadAdapterModule(platform, options = {}) {
  if (!validPlatformName(platform)) {
    throw new DriverError('INVALID_PLATFORM', `invalid platform name: ${String(platform)}`, { status: 400 });
  }
  const file = adapterFile(platform, options);
  if (!fs.existsSync(file)) {
    throw new DriverError('ADAPTER_NOT_FOUND', `no adapter module for ${platform} at ${file}`, { status: 503 });
  }
  try {
    // CommonJS first (Cartwright, Saleor, Bagisto); ESM falls through to import.
    return require(file);
  } catch (error) {
    if (error && (error.code === 'ERR_REQUIRE_ESM' || /must use import/i.test(String(error.message)))) {
      return import(pathToFileURL(file).href);
    }
    throw new DriverError('ADAPTER_LOAD_FAILED', `failed to load ${platform} adapter: ${error.message}`, {
      status: 503,
    });
  }
}

function operationsOf(adapter) {
  for (const candidate of [adapter?.operations, adapter?.default?.operations]) {
    if (candidate && typeof candidate === 'object') return candidate;
  }
  return {};
}

function operationOf(adapter, name) {
  const operations = operationsOf(adapter);
  if (typeof operations[name] === 'function') return operations[name];
  if (typeof adapter?.[name] === 'function') return adapter[name];
  if (typeof adapter?.default?.[name] === 'function') return adapter.default[name];
  return null;
}

function createAdapterLoader(options = {}) {
  const cache = new Map();
  const keyFor = (platform) => `${platform}:${adapterFile(platform, options)}`;
  return {
    async get(platform) {
      const key = keyFor(platform);
      if (!cache.has(key)) {
        cache.set(
          key,
          loadAdapterModule(platform, options).catch((error) => {
            cache.delete(key);
            throw error;
          }),
        );
      }
      return cache.get(key);
    },
    clear() {
      cache.clear();
    },
  };
}

/* ------------------------------------------------------------------------- */
/* Per-VU session and state                                                  */
/* ------------------------------------------------------------------------- */

/**
 * One entry per VU key. Entries hold the opaque adapter session handle and the
 * adapter-owned state object, so cart/checkout/pay/order/admin dispatches reuse
 * the login handle and see the same state. Nothing is shared between keys.
 */
function createSessionStore({ maxEntries = MAX_SESSIONS } = {}) {
  const entries = new Map();
  return {
    get(key) {
      const id = String(key ?? 'default');
      if (!entries.has(id)) {
        if (entries.size >= maxEntries) entries.delete(entries.keys().next().value);
        const state = {};
        entries.set(id, { id, session: null, state });
      }
      return entries.get(id);
    },
    has(key) {
      return entries.has(String(key ?? 'default'));
    },
    reset() {
      entries.clear();
    },
    get size() {
      return entries.size;
    },
  };
}

function sessionKeyOf(platform, payload = {}) {
  const vu = payload.sessionId ?? payload.vuId ?? payload.vu_id ?? payload.vu ?? 'default';
  return `${platform}:${String(vu)}`;
}

/** Fill a missing session/line/order id from the VU's stored state. */
function resolveSessionArgs(operation, args, entry) {
  const out = Array.isArray(args) ? args.slice() : [];
  if (!SESSIONLESS_OPERATIONS.includes(operation)) {
    // The driver's stored handle is authoritative for this VU: a session that
    // crossed the JSON boundary may have lost non-serializable internals.
    // Workload calls get a view without refresh credentials (uniform "no
    // hidden auth retry"); the explicit refresh operation gets the real one.
    if (entry.session !== null && entry.session !== undefined) out[0] = sessionForOperation(operation, entry.session);
    else if (out[0] === null || out[0] === undefined) out[0] = sessionForOperation(operation, entry.session);
  }
  const params = out[1];
  if (params && typeof params === 'object' && !Array.isArray(params)) {
    const next = { ...params };
    if ((operation === 'cartUpdate' || operation === 'cartRemove') && !next.lineId && entry.state.lineId) {
      next.lineId = entry.state.lineId;
    }
    if ((operation === 'pay' || operation === 'orderRead') && !next.orderId && entry.state.orderId) {
      next.orderId = entry.state.orderId;
    }
    out[1] = next;
  }
  return out;
}

/**
 * A register result is only a session when it carries a credential. Some
 * platforms return `{registered,user}` (the account is not signed in); storing
 * that as the session makes a later refresh post an empty token jar.
 */
function isSessionResult(result) {
  if (typeof result === 'string') return result.length > 0;
  if (!result || typeof result !== 'object') return false;
  return ['access', 'accessToken', 'access_token', 'token', 'refresh', 'refreshToken',
    'refresh_token', 'sessionId', 'session', 'cookies'].some((key) => Boolean(result[key]));
}

/** Persist a successful adapter result (session handle and ids) for the VU. */
function absorbSessionResult(entry, operation, result) {
  if (!entry) return entry;
  if (AUTH_RESULT_OPERATIONS.includes(operation) && result !== undefined && result !== null) {
    if (operation === 'login' || isSessionResult(result)) {
      entry.session = result;
      entry.state.session = result;
    }
  }
  if (operation === 'logout') {
    entry.session = null;
    entry.state.session = null;
  }
  if (result && typeof result === 'object') {
    if (result.cartId) entry.state.cartId = result.cartId;
    if (result.cart?.id) entry.state.cartId = result.cart.id;
    if (result.lineId) entry.state.lineId = result.lineId;
    if (result.line?.id) entry.state.lineId = result.line.id;
    // Cart responses are the cart itself; keep the live line handle in sync
    // instead of letting a removed line stay addressable.
    if (['cartAdd', 'cartUpdate', 'cartRemove', 'couponApply'].includes(operation)) {
      const items = Array.isArray(result.items) ? result.items : result.cart?.items;
      if (Array.isArray(items)) entry.state.lineId = items.length ? (items[0]?.id ?? null) : null;
    }
    if (operation === 'cartRemove' || operation === 'checkout') entry.state.lineId = null;
    // A completed cart cannot take new lines; drop it so the next cart
    // operation starts a fresh one instead of reusing a closed cart.
    if (operation === 'checkout') entry.state.cartId = null;
    if (result.orderId) entry.state.orderId = result.orderId;
    if (result.order?.id) entry.state.orderId = result.order.id;
    if (operation === 'checkout' && result.id !== undefined
      && result.orderId === undefined && result.order_id === undefined && result.order?.id === undefined) {
      entry.state.orderId = result.id;
    }
  }
  return entry;
}

/* ------------------------------------------------------------------------- */
/* Harness ctx                                                               */
/* ------------------------------------------------------------------------- */

function execFileAsync(file, args = [], options = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { timeout: options.timeout || 3600000, maxBuffer: 16 * 1024 * 1024, ...options },
      (error, stdout, stderr) => {
        if (error) {
          reject(Object.assign(error, { stdout, stderr }));
          return;
        }
        resolve({ stdout, stderr });
      },
    );
  });
}

/**
 * Build the union ctx documented in harness/src/ctx.js for one dispatch.
 * `env` is the real process environment (adapters read credentials from it);
 * it is never logged or serialized by the driver.
 */
function createCtx({ platform, family, phase, iteration, runId, profile, baseUrl, requests, logger, operation = null, state = null, pageSize = DEFAULT_PAGE_SIZE }) {
  // Every adapter init probe is setup traffic, whatever family the adapter
  // hardcodes (meta/lifecycle/platform/setup). Cartwright's line-760 setup tag
  // is already correct and is preserved by this normalization.
  const effectiveFamily = operation === 'init' ? 'setup' : family;
  const tag = (fields) => {
    if (fields && typeof fields === 'object') {
      const record = { platform, ...fields };
      if (operation === 'init') record.family = 'setup';
      requests.push(record);
    }
  };
  const target = {
    baseUrl,
    url: baseUrl,
    baseURL: baseUrl,
    nginx: true,
    tls: baseUrl.startsWith('https:'),
    appUpstream: null,
  };
  const ctx = {
    env: process.env,
    target,
    baseUrl,
    url: baseUrl,
    baseURL: baseUrl,
    platform,
    family: effectiveFamily,
    profile,
    config: {
      // Fairness: adapter traffic must enter through the shared Nginx edge,
      // even when the adapter's .env points at the application port.
      apiUrl: baseUrl,
      baseUrl,
      url: baseUrl,
      baseURL: baseUrl,
    },
    run: {
      runId: runId || process.env.BENCH_RUN_ID || 'adapter-driver',
      platform,
      family: effectiveFamily,
      phase,
      iteration,
      profile: profile || process.env.BENCH_DEPLOY_PROFILE || null,
    },
    // Adapter-owned state survives across dispatches for the same VU.
    ...(state || {}),
    // The same no-hidden-refresh view applies to the ctx.session alias.
    ...(state && state.session !== undefined
      ? { session: sessionForOperation(operation, state.session) }
      : {}),
    state: state || {},
    requests,
    pageSize: Number(pageSize) > 0 ? Number(pageSize) : DEFAULT_PAGE_SIZE,
    tag,
    tags: { add: tag },
    onRequest: tag,
    recordRequest: tag,
    // Some adapters report the real HTTP status only after the response. Merge
    // it into the matching tag record instead of adding a second request.
    onResponse: (record) => {
      if (!record || typeof record !== 'object') return;
      const last = requests[requests.length - 1];
      const same = last
        && last.operation === record.operation
        && last.route === record.route
        && last.step === record.step;
      if (same) Object.assign(last, { status: record.status, durationMs: record.durationMs, bytes: record.bytes });
      else requests.push({ platform, ...record });
    },
    logger,
    execFile: execFileAsync,
    exec: (command, args = [], options = {}) => execFileAsync(command, args, options),
    runFixture: (name, input = {}) => {
      if (!/^[A-Za-z0-9_.-]+$/.test(String(name))) {
        const error = new Error(`invalid fixture name: ${String(name)}`);
        error.name = 'CapabilityGapError';
        error.code = 'CAPABILITY_GAP';
        return Promise.reject(error);
      }
      const script = path.join(REPO_ROOT, 'adapters', platform, 'fixtures', `${name}.sh`);
      if (!fs.existsSync(script)) {
        const error = new Error(`fixture ${name}.sh is missing for ${platform}`);
        error.name = 'CapabilityGapError';
        error.code = 'CAPABILITY_GAP';
        return Promise.reject(error);
      }
      return execFileAsync('bash', [script], {
        env: { ...process.env, ...(input.env || {}) },
        timeout: input.timeout || 3600000,
      });
    },
    readFile: (file) => fs.readFileSync(file, 'utf8'),
  };
  return ctx;
}

/* ------------------------------------------------------------------------- */
/* HTTP server                                                               */
/* ------------------------------------------------------------------------- */

function readRequestBody(req, { maxBytes, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    const timer = setTimeout(() => {
      req.destroy();
      reject(new DriverError('REQUEST_TIMEOUT', `request body exceeded ${timeoutMs}ms`, { status: 408 }));
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      if (!tooLarge) chunks.push(chunk);
    });
    req.on('end', () => {
      clearTimeout(timer);
      if (tooLarge) {
        reject(new DriverError('REQUEST_TOO_LARGE', `request body exceeds ${maxBytes} bytes`, { status: 413 }));
        return;
      }
      resolve(Buffer.concat(chunks));
    });
    req.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

function sendJson(res, status, payload, { maxResponseBytes }) {
  let body = Buffer.from(serialize(payload));
  if (body.length > maxResponseBytes) {
    const fallback = Buffer.from(serialize({
      error: {
        name: 'ResponseTooLarge',
        code: 'RESPONSE_TOO_LARGE',
        message: `response is ${body.length} bytes, limit is ${maxResponseBytes}`,
      },
    }));
    res.writeHead(500, {
      'content-type': 'application/json',
      'content-length': fallback.length,
      'cache-control': 'no-store',
    });
    res.end(fallback);
    return;
  }
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': body.length,
    'cache-control': 'no-store',
  });
  res.end(body);
}

function createDriverServer(options = {}) {
  const config = {
    ...DEFAULTS,
    ...readDriverConfig(options.env || process.env),
    ...options,
  };
  const logger = options.logger || createLogger({
    quiet: config.quiet,
    debug: options.debug === true || process.env.ADAPTER_DRIVER_DEBUG === '1',
  });
  const loader = options.loadAdapter
    ? { get: options.loadAdapter, clear() {} }
    : createAdapterLoader({ adapterPath: config.adapterPath, repoRoot: config.repoRoot || REPO_ROOT });
  const sessions = options.sessionStore || createSessionStore();
  const startedAt = Date.now();

  const handler = async (req, res) => {
    const requestStarted = Date.now();
    let url;
    try {
      url = new URL(req.url, 'http://driver.local');
    } catch {
      sendJson(res, 400, { error: { name: 'BadRequest', code: 'BAD_URL', message: 'invalid request URL' } }, config);
      return;
    }

    if (url.pathname === '/healthz' || url.pathname === '/readyz') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.setHeader('allow', 'GET, HEAD');
        sendJson(res, 405, { error: { name: 'MethodNotAllowed', code: 'METHOD_NOT_ALLOWED', message: 'use GET' } }, config);
        return;
      }
      sendJson(res, 200, {
        ok: true,
        platform: config.platform,
        pid: process.pid,
        uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
      }, config);
      return;
    }

    if (url.pathname !== '/dispatch') {
      sendJson(res, 404, { error: { name: 'NotFound', code: 'NOT_FOUND', message: `no route ${url.pathname}` } }, config);
      return;
    }
    if (req.method !== 'POST') {
      res.setHeader('allow', 'POST');
      sendJson(res, 405, { error: { name: 'MethodNotAllowed', code: 'METHOD_NOT_ALLOWED', message: 'use POST' } }, config);
      return;
    }

    let payload;
    try {
      const raw = await readRequestBody(req, {
        maxBytes: config.maxRequestBytes,
        timeoutMs: config.bodyTimeoutMs,
      });
      payload = JSON.parse(raw.toString('utf8') || '{}');
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new DriverError('BAD_REQUEST', 'request body must be a JSON object', { status: 400 });
      }
    } catch (error) {
      if (error instanceof SyntaxError) {
        sendJson(res, 400, { error: { name: 'BadRequest', code: 'INVALID_JSON', message: 'request body is not valid JSON' } }, config);
        return;
      }
      sendJson(res, error.status || 400, { error: serializeError(error) }, config);
      return;
    }

    const platform = String(payload.platform || config.platform);
    const operation = payload.operation;
    if (typeof operation !== 'string' || !operation || operation.length > 100) {
      sendJson(res, 400, { error: { name: 'BadRequest', code: 'BAD_OPERATION', message: 'operation must be a non-empty string' } }, config);
      return;
    }
    const args = payload.args === undefined ? [] : payload.args;
    if (!Array.isArray(args) || args.length > config.maxArgs) {
      sendJson(res, 400, { error: { name: 'BadRequest', code: 'BAD_ARGS', message: `args must be an array of at most ${config.maxArgs}` } }, config);
      return;
    }

    const requests = [];
    const baseUrl = (payload.baseUrl || config.baseUrl || 'http://127.0.0.1:8080').replace(/\/+$/, '');
    // Session/state is scoped to this VU (and platform), never global.
    const entry = sessions.get(sessionKeyOf(platform, payload));
    const ctx = createCtx({
      platform,
      family: payload.family || 'unspecified',
      phase: payload.phase || 'unspecified',
      iteration: payload.iteration ?? null,
      runId: payload.runId,
      profile: payload.profile,
      baseUrl,
      requests,
      logger,
      operation,
      state: entry.state,
      pageSize: payload.pageSize,
    });

    let adapter;
    try {
      adapter = await loader.get(platform);
    } catch (error) {
      logger.warn('adapter load failed', { platform, code: error.code || 'ERROR' });
      sendJson(res, error.status || 503, { error: serializeError(error) }, config);
      return;
    }

    const fn = operationOf(adapter, operation);
    const started = Date.now();
    if (typeof fn !== 'function') {
      const error = new Error(`${operation} is not implemented by the ${platform} adapter`);
      error.name = 'CapabilityGapError';
      error.code = 'CAPABILITY_GAP';
      sendJson(res, 200, {
        error: serializeError(error),
        durationMs: Date.now() - started,
        requests: boundRequests(requests),
        httpStatuses: collectHttpStatuses(requests),
        retry: { ...AUTH_RETRY_POLICY },
      }, config);
      return;
    }

    try {
      const callArgs = resolveSessionArgs(operation, args, entry);
      const result = await fn(ctx, ...callArgs);
      absorbSessionResult(entry, operation, result);
      sendJson(res, 200, {
        result,
        durationMs: Date.now() - started,
        requests: boundRequests(requests),
        httpStatuses: collectHttpStatuses(requests, { result }),
        retry: { ...AUTH_RETRY_POLICY },
      }, config);
    } catch (error) {
      sendJson(res, 200, {
        error: serializeError(error),
        durationMs: Date.now() - started,
        requests: boundRequests(requests),
        httpStatuses: collectHttpStatuses(requests, { error }),
        retry: { ...AUTH_RETRY_POLICY },
      }, config);
    } finally {
      logger.debug('dispatch', {
        platform,
        operation,
        family: ctx.family,
        durationMs: Date.now() - requestStarted,
      });
    }
  };

  const server = http.createServer((req, res) => {
    handler(req, res).catch((error) => {
      logger.error('unhandled request error', { code: error.code || 'ERROR' });
      if (!res.headersSent) {
        sendJson(res, 500, { error: serializeError(error) }, config);
      } else {
        res.destroy();
      }
    });
  });
  server.on('clientError', (error, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nconnection: close\r\n\r\n');
  });

  server.config = config;
  server.logger = logger;
  server.closeGracefully = ({ timeoutMs = config.shutdownTimeoutMs } = {}) => new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    server.close(finish);
    if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
    const timer = setTimeout(() => {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      finish();
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return server;
}

function listen(server, { host, port }) {
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve(server.address());
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

/* ------------------------------------------------------------------------- */
/* CLI                                                                       */
/* ------------------------------------------------------------------------- */

function parseArgs(argv, env = process.env) {
  const config = readDriverConfig(env);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      i += 1;
      if (i >= argv.length) throw new Error(`${arg} needs a value`);
      return argv[i];
    };
    switch (arg) {
      case '--platform': config.platform = next(); break;
      case '--host': config.host = next(); break;
      case '--port': config.port = positiveInt(next(), config.port); break;
      case '--base-url': config.baseUrl = next().replace(/\/+$/, ''); break;
      case '--adapter': config.adapterPath = next(); break;
      case '--quiet': config.quiet = true; break;
      case '--help': case '-h': config.help = true; break;
      default: throw new Error(`unknown argument: ${arg}`);
    }
  }
  return config;
}

async function main(argv = process.argv.slice(2), env = process.env) {
  const config = parseArgs(argv, env);
  if (config.help) {
    process.stdout.write(
      'usage: node runner/adapter-driver.js [--platform NAME] [--host HOST] [--port N] [--adapter FILE] [--base-url URL] [--quiet]\n',
    );
    return;
  }
  const server = createDriverServer({ ...config, env });
  const address = await listen(server, { host: config.host, port: config.port });
  const actual = typeof address === 'object' && address ? address.port : config.port;
  server.logger.info('listening', {
    url: `http://${config.host}:${actual}/dispatch`,
    platform: config.platform,
    pid: process.pid,
    contractOperations: CONTRACT_OPERATIONS.length,
  });

  let stopping = false;
  const shutdown = async (signal) => {
    if (stopping) return;
    stopping = true;
    server.logger.info('shutting down', { signal });
    await server.closeGracefully();
    process.exit(0);
  };
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { shutdown(signal).catch(() => process.exit(1)); });
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`[adapter-driver] fatal ${error.name || 'Error'}: ${String(error.message).slice(0, 500)}\n`);
    process.exit(1);
  });
}

module.exports = {
  AUTH_RETRY_POLICY,
  CONTRACT_OPERATIONS,
  DEFAULT_PAGE_SIZE,
  DEFAULTS,
  DriverError,
  SESSIONLESS_OPERATIONS,
  absorbSessionResult,
  adapterFile,
  boundRequests,
  collectHttpStatuses,
  createAdapterLoader,
  createCtx,
  createDriverServer,
  createLogger,
  createSessionStore,
  jsonReplacer,
  listen,
  loadAdapterModule,
  main,
  operationOf,
  parseArgs,
  readDriverConfig,
  resolveSessionArgs,
  serialize,
  serializeError,
  sessionForOperation,
  sessionKeyOf,
  statusOf,
  validPlatformName,
};
