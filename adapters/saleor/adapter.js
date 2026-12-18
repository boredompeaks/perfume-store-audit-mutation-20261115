'use strict';

/**
 * Saleor adapter for the commerce-bench benchmark.
 *
 * Target: Saleor 3.23.x (pinned in compose.yml, verified against the 3.23.55
 * release schema). Saleor is a GraphQL-only commerce API; this adapter owns
 * every platform-specific detail: JWT authentication, cursor pagination, the
 * checkout-as-cart model, the fake payment provider path and the SQL invariant
 * probes.
 *
 * Zero npm dependencies: Node >= 20 built-ins only.
 *
 * The module exports the operations from docs/ADAPTER-CONTRACT.md. When run as
 * a CLI it also exposes the fixture entry points used by fixtures/*.sh:
 *
 *   node adapter.js seed
 *   node adapter.js invariants
 *   node adapter.js ping
 *   node adapter.js capabilities
 *
 * Every HTTP request is tagged with { platform, family, operation, route, step }.
 * Tags are forwarded to ctx.tag()/ctx.tags when the harness provides them and
 * are always attached to the request as the `x-commerce-bench-tags` header
 * (base64url-encoded JSON).
 */

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { URL } = require('node:url');

const PLATFORM = 'saleor';
const ADAPTER_VERSION = '1.0.0';
const CONTRACT_VERSION = 'commerce-bench/1';
const DEFAULT_SALEOR_VERSION = '3.23.55';
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
const USER_AGENT = `commerce-bench-adapter/${PLATFORM}/${ADAPTER_VERSION}`;
// Per-VU customer identities published in the handle manifest. Each VU logs in
// as its own customer so concurrent VUs never share a cart/checkout/order.
const CUSTOMER_POOL_SIZE = 128;
// tokenCreate is the one bootstrap call a VU cannot proceed without. Retry
// only transient failures (transport, throttling, 5xx), never bad credentials.
const LOGIN_MAX_ATTEMPTS = 3;
const LOGIN_RETRY_BASE_MS = 100;
// Setup/seed traffic is idempotent by natural key. Saleor's API workers recycle
// after 10k requests (uvicorn --limit-max-requests), which can reset a keep-alive
// connection mid-request; retry transport/5xx failures so a seed survives that.
const SETUP_MAX_ATTEMPTS = 5;
const SETUP_RETRY_BASE_MS = 250;

const CAPABILITIES_PATH = path.join(__dirname, 'capabilities.json');
const INVARIANTS_SQL_PATH = path.join(__dirname, 'invariants.sql');

/** Canonical dataset (dataset.yaml). Overridable through ctx.dataset. */
const CANONICAL_DATASET = Object.freeze({
  categories: 20,
  products: 10000,
  hotProducts: 100,
  variantsPerProduct: 2,
  coldStock: 1000000,
  hotStock: 100000,
  customers: 5000,
  addressesPerCustomer: 2,
  coupons: 5,
  historicalOrders: 5000,
  shippingMethods: 3,
  taxClasses: 2,
});

const DEFAULT_CONFIG = Object.freeze({
  apiUrl: 'http://127.0.0.1:8000/graphql/',
  channel: 'bench',
  currency: 'USD',
  country: 'US',
  warehouseSlug: 'bench-warehouse',
  shippingZoneSlug: 'bench-shipping',
  adminEmail: '',
  adminPassword: '',
  customerPassword: '',
  saleorVersion: DEFAULT_SALEOR_VERSION,
  timeoutMs: 30000,
  maxRetries: 0,
  databaseUrl: '',
  snapshotDir: path.join(__dirname, 'fixtures', '.snapshot'),
  mediaDir: path.join(__dirname, 'runtime', 'media'),
  cacheUrl: '',
  composeDir: __dirname,
  seedImages: true,
  seedOrders: true,
  seedConcurrency: 8,
  productBatchSize: 20,
  orderBatchSize: 20,
});

/* ------------------------------------------------------------------------- */
/* Errors                                                                    */
/* ------------------------------------------------------------------------- */

class BenchAdapterError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = this.constructor.name;
    this.code = code;
    this.details = details;
    this.platform = PLATFORM;
  }

  toJSON() {
    return {
      name: this.name,
      platform: PLATFORM,
      code: this.code,
      message: this.message,
      details: this.details,
    };
  }
}

class ConfigurationError extends BenchAdapterError {
  constructor(message, details) {
    super('CONFIGURATION_ERROR', message, details);
  }
}

class CapabilityGapError extends BenchAdapterError {
  constructor(operation, reason, details = {}) {
    super('CAPABILITY_GAP', `${operation} is not supported by the Saleor adapter: ${reason}`, {
      operation,
      reason,
      ...details,
    });
    this.operation = operation;
    this.reason = reason;
  }
}

class PlatformError extends BenchAdapterError {
  constructor(code, message, details = {}) {
    super(code, message, details);
    this.expected = false;
  }
}

/** A business-rule rejection the harness should count separately from errors. */
class ExpectedNegativeError extends PlatformError {
  constructor(code, message, details = {}) {
    super(code, message, details);
    this.name = 'ExpectedNegativeError';
    this.expected = true;
  }
}

class AuthError extends PlatformError {
  constructor(code, message, details = {}) {
    super(code, message, details);
    this.name = 'AuthError';
  }
}

class TransportError extends BenchAdapterError {
  constructor(code, message, details = {}) {
    super(code, message, details);
  }
}

/* ------------------------------------------------------------------------- */
/* Configuration and small helpers                                           */
/* ------------------------------------------------------------------------- */

function pruneUndefined(object) {
  return Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));
}

function toBoolean(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  return !['0', 'false', 'no', 'off'].includes(String(value).toLowerCase());
}

function resolveConfig(ctx = {}) {
  const env = ctx.env || process.env;
  const fromEnv = pruneUndefined({
    apiUrl: env.SALEOR_API_URL,
    channel: env.SALEOR_CHANNEL,
    currency: env.SALEOR_CURRENCY,
    country: env.SALEOR_COUNTRY,
    warehouseSlug: env.SALEOR_WAREHOUSE_SLUG,
    shippingZoneSlug: env.SALEOR_SHIPPING_ZONE_SLUG,
    adminEmail: env.SALEOR_ADMIN_EMAIL,
    adminPassword: env.SALEOR_ADMIN_PASSWORD,
    customerPassword: env.SALEOR_CUSTOMER_PASSWORD,
    saleorVersion: env.SALEOR_VERSION,
    timeoutMs: env.SALEOR_TIMEOUT_MS,
    maxRetries: env.SALEOR_MAX_RETRIES,
    databaseUrl: env.SALEOR_DATABASE_URL,
    snapshotDir: env.SALEOR_SNAPSHOT_DIR,
    mediaDir: env.SALEOR_MEDIA_DIR,
    cacheUrl: env.SALEOR_CACHE_URL,
    composeDir: env.SALEOR_COMPOSE_DIR,
    seedImages: env.SALEOR_SEED_IMAGES,
    seedOrders: env.SALEOR_SEED_ORDERS,
    seedConcurrency: env.SALEOR_SEED_CONCURRENCY,
  });

  const config = { ...DEFAULT_CONFIG, ...fromEnv, ...pruneUndefined(ctx.config || {}) };
  config.timeoutMs = Number(config.timeoutMs) || DEFAULT_CONFIG.timeoutMs;
  config.maxRetries = Number(config.maxRetries) || 0;
  config.seedConcurrency = Math.max(1, Number(config.seedConcurrency) || 1);
  config.productBatchSize = Math.max(1, Number(config.productBatchSize) || 20);
  config.orderBatchSize = Math.max(1, Number(config.orderBatchSize) || 20);
  config.seedImages = toBoolean(config.seedImages, true);
  config.seedOrders = toBoolean(config.seedOrders, true);
  config.apiUrl = String(config.apiUrl).endsWith('/')
    ? String(config.apiUrl)
    : `${config.apiUrl}/`;
  // The runner's driver supplies the shared Nginx entry point (origin only),
  // while SALEOR_API_URL points at the GraphQL endpoint. Saleor serves GraphQL
  // at /graphql/, so an origin-only target must be completed here instead of
  // posting to "/" (nginx -> Django 404).
  try {
    const parsed = new URL(config.apiUrl);
    if (parsed.pathname === '/' || parsed.pathname === '') {
      parsed.pathname = '/graphql/';
      config.apiUrl = parsed.toString();
    }
  } catch {
    /* validated below */
  }
  for (const key of ['snapshotDir', 'mediaDir', 'composeDir']) {
    if (config[key] && !path.isAbsolute(config[key])) config[key] = path.resolve(__dirname, config[key]);
  }

  try {
    // Fails fast on a malformed target.
    // eslint-disable-next-line no-new
    new URL(config.apiUrl);
  } catch (error) {
    throw new ConfigurationError(`SALEOR_API_URL is not a valid URL: ${config.apiUrl}`);
  }
  return config;
}

function requireConfig(config, keys, purpose) {
  const missing = keys.filter((key) => !config[key]);
  if (missing.length) {
    throw new ConfigurationError(
      `Missing configuration for ${purpose}: ${missing.join(', ')}`,
      { missing },
    );
  }
}

function canonicalDataset(overrides = {}) {
  const dataset = { ...CANONICAL_DATASET };
  for (const [key, value] of Object.entries(overrides || {})) {
    if (value !== undefined && value !== null && key in CANONICAL_DATASET) {
      dataset[key] = Number(value);
    }
  }
  return dataset;
}

function makeLogger(ctx = {}) {
  const logger = ctx.logger || console;
  const write = (level, message, fields) => {
    const suffix = fields && Object.keys(fields).length ? ` ${JSON.stringify(fields)}` : '';
    if (typeof logger[level] === 'function') logger[level](`[saleor] ${message}${suffix}`);
    else if (typeof logger.log === 'function') logger.log(`[saleor] ${message}${suffix}`);
  };
  return {
    debug: (message, fields) => write('debug', message, fields),
    info: (message, fields) => write('info', message, fields),
    warn: (message, fields) => write('warn', message, fields),
    error: (message, fields) => write('error', message, fields),
  };
}


function pad(value, width = 5) {
  return String(value).padStart(width, '0');
}

function chunk(items, size) {
  const result = [];
  for (let index = 0; index < items.length; index += size) result.push(items.slice(index, index + size));
  return result;
}

async function pool(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}

function execFileAsync(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: options.timeout || 300000, maxBuffer: 64 * 1024 * 1024, ...options }, (error, stdout, stderr) => {
      if (error) {
        reject(Object.assign(error, { stdout, stderr }));
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

/* ------------------------------------------------------------------------- */
/* Tagging                                                                   */
/* ------------------------------------------------------------------------- */

function tagRequest(ctx, fields) {
  const record = { platform: PLATFORM, ...fields };
  // The harness may run the same operation under an interference family
  // (for example checkout_hot reuses checkout). Setup traffic keeps its own
  // family so fixture requests are not mixed into workload metrics.
  if (ctx && ctx.family && record.family !== 'setup') record.family = ctx.family;
  for (const key of ['family', 'operation', 'route', 'step']) {
    if (!record[key]) {
      throw new ConfigurationError(`HTTP request is missing the "${key}" tag`, { tags: record });
    }
  }
  if (ctx && typeof ctx.tag === 'function') {
    try {
      ctx.tag(record);
    } catch {
      /* tagging must never break a request */
    }
  } else if (ctx && ctx.tags && typeof ctx.tags.add === 'function') {
    try {
      ctx.tags.add(record);
    } catch {
      /* ignore */
    }
  }
  return record;
}

function encodeTags(tags) {
  return Buffer.from(JSON.stringify(tags), 'utf8').toString('base64url');
}

/* ------------------------------------------------------------------------- */
/* HTTP                                                                      */
/* ------------------------------------------------------------------------- */

const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 128 });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 128 });

async function httpRequest(config, ctx, options) {
  const {
    method = 'POST',
    url,
    headers = {},
    body,
    tags,
    timeoutMs = config.timeoutMs,
  } = options;

  if (!tags) throw new ConfigurationError('httpRequest requires tags');
  const target = new URL(url);
  const transport = target.protocol === 'https:' ? https : http;
  const agent = target.protocol === 'https:' ? httpsAgent : httpAgent;
  const payload =
    body === undefined || body === null
      ? null
      : Buffer.isBuffer(body)
        ? body
        : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));

  const requestHeaders = {
    'user-agent': USER_AGENT,
    accept: 'application/json',
    'x-commerce-bench-platform': PLATFORM,
    'x-commerce-bench-operation': String(tags.operation),
    'x-commerce-bench-tags': encodeTags(tags),
    ...headers,
  };
  // Setup traffic must not pin a keep-alive socket to an API worker that is
  // being recycled at its request limit: uvicorn waits for open connections to
  // close before the worker exits. Measured traffic keeps keep-alive.
  if (tags.family === 'setup') requestHeaders.connection = 'close';
  if (payload) requestHeaders['content-length'] = String(payload.length);

  return new Promise((resolve, reject) => {
    const startedAt = process.hrtime.bigint();
    const request = transport.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || undefined,
        path: `${target.pathname}${target.search}`,
        method,
        headers: requestHeaders,
        agent,
      },
      (response) => {
        const chunks = [];
        let size = 0;
        response.on('data', (data) => {
          size += data.length;
          if (size > MAX_RESPONSE_BYTES) {
            request.destroy(new Error(`response exceeded ${MAX_RESPONSE_BYTES} bytes`));
            return;
          }
          chunks.push(data);
        });
        response.on('end', () => {
          const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
          const result = {
            status: response.statusCode,
            headers: response.headers,
            body: Buffer.concat(chunks).toString('utf8'),
            durationMs,
            tags,
          };
          if (ctx && typeof ctx.onResponse === 'function') {
            try {
              ctx.onResponse({
                ...tags,
                status: result.status,
                durationMs,
                bytes: size,
              });
            } catch {
              /* hooks must never break a request */
            }
          }
          resolve(result);
        });
      },
    );

    request.setTimeout(timeoutMs, () => {
      request.destroy(new Error(`request timed out after ${timeoutMs}ms`));
    });
    request.on('error', (error) => {
      const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
      reject(
        new TransportError('TRANSPORT_ERROR', `Saleor request failed: ${error.message}`, {
          tags,
          durationMs,
          cause: error.message,
        }),
      );
    });
    if (payload) request.write(payload);
    request.end();
  });
}

/* ------------------------------------------------------------------------- */
/* GraphQL                                                                   */
/* ------------------------------------------------------------------------- */

function parseGraphQLResponse(response, tags) {
  const { status, body } = response;
  let json;
  try {
    json = body ? JSON.parse(body) : {};
  } catch {
    if (status === 401 || status === 403) {
      throw new AuthError(`HTTP_${status}`, `Saleor rejected the request (HTTP ${status})`, { tags, status });
    }
    if ([400, 404, 405, 422].includes(status)) {
      throw new ExpectedNegativeError('HTTP_4XX', `Saleor returned HTTP ${status}`, { tags, status });
    }
    throw new TransportError('INVALID_JSON', `Saleor returned a non-JSON response (HTTP ${status})`, {
      tags,
      status,
    });
  }

  if (status >= 400 && status < 500 && !(json.errors && json.errors.length)) {
    if (status === 401 || status === 403) {
      throw new AuthError(`HTTP_${status}`, `Saleor rejected the request (HTTP ${status})`, { tags, status });
    }
    if (status === 429) {
      throw new PlatformError('RATE_LIMITED', 'Saleor rate limited the request', { tags, status });
    }
    if ([400, 404, 405, 422].includes(status)) {
      throw new ExpectedNegativeError('HTTP_4XX', `Saleor returned HTTP ${status}`, { tags, status });
    }
    throw new PlatformError('HTTP_4XX', `Saleor returned HTTP ${status}`, { tags, status });
  }
  if (status >= 500) {
    throw new TransportError('HTTP_5XX', `Saleor returned HTTP ${status}`, { tags, status });
  }
  return json;
}

function graphQLError(errors, tags) {
  const first = errors[0] || {};
  const code = first.extensions?.code || 'GRAPHQL_ERROR';
  const message = first.message || 'Unknown GraphQL error';
  const details = { tags, errors: errors.map((error) => ({ message: error.message, code: error.extensions?.code, path: error.path })) };
  if (['UNAUTHENTICATED', 'JWT_SIGNATURE_EXPIRED', 'JWT_INVALID_TOKEN'].includes(code)) {
    return new AuthError(code, message, details);
  }
  if (code === 'GRAPHQL_ERROR' || code === 'INVALID') {
    return new ExpectedNegativeError(code, message, details);
  }
  return new PlatformError(code, message, details);
}

function isAuthError(error) {
  return error instanceof AuthError;
}

/**
 * Retries transient failures for setup/seed requests only. Measured workload
 * requests are never retried: a retried mutation could duplicate a cart, order
 * or capture, so benchmark semantics keep exactly one attempt.
 */
function isRetryableSetupError(error) {
  if (!error || error.expected === true) return false;
  if (error instanceof TransportError) return true;
  if (error.code === 'RATE_LIMITED') return true;
  const status = Number(error.status ?? error.details?.status);
  return status === 408 || status === 429 || status >= 500;
}

async function withSetupRetry(tags, run) {
  const attempts = tags && tags.family === 'setup' ? SETUP_MAX_ATTEMPTS : 1;
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      lastError = error;
      if (attempt === attempts || !isRetryableSetupError(error)) throw error;
      await sleepMs(SETUP_RETRY_BASE_MS * attempt);
    }
  }
  throw lastError;
}

async function gql(config, ctx, session, options) {
  const { query, variables = {}, operationName, tags, allowRefresh = true } = options;
  if (!tags) throw new ConfigurationError('gql requires tags');

  const run = async () => {
    const headers = { 'content-type': 'application/json' };
    if (session?.accessToken) headers.authorization = `Bearer ${session.accessToken}`;
    const response = await httpRequest(config, ctx, {
      method: 'POST',
      url: config.apiUrl,
      headers,
      body: { query, variables, operationName },
      tags,
    });
    const json = parseGraphQLResponse(response, tags);
    if (json.errors && json.errors.length) throw graphQLError(json.errors, tags);
    if (!json.data) throw new PlatformError('EMPTY_DATA', 'Saleor returned no data', { tags });
    return json.data;
  };

  if (session?.refreshToken && allowRefresh) await ensureFreshAccessToken(config, ctx, session);
  try {
    return await withSetupRetry(tags, run);
  } catch (error) {
    if (isAuthError(error) && session?.refreshToken && allowRefresh) {
      await refreshSession(config, ctx, session);
      return withSetupRetry(tags, run);
    }
    throw error;
  }
}

async function gqlMultipart(config, ctx, session, options) {
  const { query, variables, file, tags } = options;
  const boundary = `----commercebench${crypto.randomBytes(12).toString('hex')}`;
  const operations = { query, variables: { ...variables, [file.field]: null } };
  const map = { 0: [`variables.${file.field}`] };
  const head =
    `--${boundary}\r\nContent-Disposition: form-data; name="operations"\r\n\r\n${JSON.stringify(operations)}\r\n` +
    `--${boundary}\r\nContent-Disposition: form-data; name="map"\r\n\r\n${JSON.stringify(map)}\r\n` +
    `--${boundary}\r\nContent-Disposition: form-data; name="0"; filename="${file.filename}"\r\nContent-Type: ${file.contentType}\r\n\r\n`;
  const tail = `\r\n--${boundary}--\r\n`;
  const body = Buffer.concat([Buffer.from(head, 'utf8'), file.buffer, Buffer.from(tail, 'utf8')]);

  if (session?.refreshToken) await ensureFreshAccessToken(config, ctx, session);
  const headers = { 'content-type': `multipart/form-data; boundary=${boundary}` };
  if (session?.accessToken) headers.authorization = `Bearer ${session.accessToken}`;
  return withSetupRetry(tags, async () => {
    const response = await httpRequest(config, ctx, {
      method: 'POST',
      url: config.apiUrl,
      headers,
      body,
      tags,
    });
    const json = parseGraphQLResponse(response, tags);
    if (json.errors && json.errors.length) throw graphQLError(json.errors, tags);
    return json.data;
  });
}

/** Unwraps a mutation payload and converts payload errors to typed errors. */
function mutationPayload(data, field, tags) {
  const payload = data && data[field];
  if (!payload) {
    throw new PlatformError('EMPTY_PAYLOAD', `Saleor returned no payload for ${field}`, { tags });
  }
  const errors = payload.errors || [];
  if (errors.length) {
    const first = errors[0] || {};
    const code = first.code || 'MUTATION_ERROR';
    throw new ExpectedNegativeError(code, `${field}: ${first.message || 'rejected by Saleor'}`, {
      tags,
      field: first.field,
      errors: errors.map((error) => ({ field: error.field, message: error.message, code: error.code })),
    });
  }
  return payload;
}

/* ------------------------------------------------------------------------- */
/* Sessions and JWT                                                          */
/* ------------------------------------------------------------------------- */

const refreshLocks = new WeakMap();

function decodeJwtExpiry(token) {
  try {
    const payload = token.split('.')[1];
    if (!payload) return null;
    const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return typeof decoded.exp === 'number' ? decoded.exp * 1000 : null;
  } catch {
    return null;
  }
}

function newSession(fields) {
  return {
    platform: PLATFORM,
    kind: fields.kind || 'customer',
    email: fields.email,
    userId: fields.userId || null,
    accessToken: fields.accessToken || null,
    refreshToken: fields.refreshToken || null,
    accessTokenExpiresAt: fields.accessToken ? decodeJwtExpiry(fields.accessToken) : null,
    checkoutId: null,
    checkoutToken: null,
    variantCursor: 0,
    addressCursor: 0,
    createdAt: Date.now(),
  };
}

async function ensureFreshAccessToken(config, ctx, session) {
  if (!session.accessToken) return null;
  if (!session.refreshToken) return session.accessToken;
  const expiresAt = session.accessTokenExpiresAt || decodeJwtExpiry(session.accessToken);
  session.accessTokenExpiresAt = expiresAt;
  // Refresh shortly before expiry (Saleor access tokens live 5 minutes by default).
  if (!expiresAt || expiresAt - Date.now() > 30000) return session.accessToken;
  return refreshSession(config, ctx, session);
}

function refreshSession(config, ctx, session) {
  const existing = refreshLocks.get(session);
  if (existing) return existing;
  const promise = (async () => {
    if (!session.refreshToken) {
      throw new AuthError('NO_REFRESH_TOKEN', 'Session has no refresh token');
    }
    // tokenRefresh must not carry an expired Authorization header.
    const data = await gql(config, ctx, null, {
      query: Q.TOKEN_REFRESH,
      variables: { refreshToken: session.refreshToken },
      tags: tagRequest(ctx, {
        family: 'auth',
        operation: 'refresh',
        route: 'graphql:tokenRefresh',
        step: 'request',
      }),
    });
    const payload = data.tokenRefresh;
    if (!payload || !payload.token) {
      throw new AuthError('REFRESH_FAILED', 'Saleor rejected the refresh token');
    }
    session.accessToken = payload.token;
    session.accessTokenExpiresAt = decodeJwtExpiry(payload.token);
    if (payload.refreshToken) session.refreshToken = payload.refreshToken;
    return session.accessToken;
  })().finally(() => {
    refreshLocks.delete(session);
  });
  refreshLocks.set(session, promise);
  return promise;
}

/* ------------------------------------------------------------------------- */
/* GraphQL documents                                                         */
/* ------------------------------------------------------------------------- */

// Shared checkout selection. Saleor's checkout is both the cart and the
// pre-order object; the field list is kept in one place so every operation
// observes the same shape.
const CHECKOUT_FIELDS = `id token email voucherCode user { id }
    totalPrice { gross { amount currency } }
    lines { id quantity variant { id sku product { id name } } }
    shippingMethods { id name active price { amount currency } }`;

const Q = {
  SHOP: `query BenchShop($slug: String) {
    shop { name channelCurrencies }
    channel(slug: $slug) {
      id slug name isActive currencyCode defaultCountry { code }
      warehouses { id slug name }
      orderSettings { allowUnpaidOrders }
      paymentSettings { defaultTransactionFlowStrategy }
      taxConfiguration { id }
    }
  }`,

  TOKEN_CREATE: `mutation BenchTokenCreate($email: String!, $password: String!) {
    tokenCreate(email: $email, password: $password) {
      token refreshToken csrfToken
      user { id email isStaff }
      errors { field message code }
    }
  }`,

  TOKEN_REFRESH: `mutation BenchTokenRefresh($refreshToken: String!) {
    tokenRefresh(refreshToken: $refreshToken) { token }
  }`,

  TOKENS_DEACTIVATE_ALL: `mutation BenchTokensDeactivateAll {
    tokensDeactivateAll { errors { field message code } }
  }`,

  ACCOUNT_REGISTER: `mutation BenchAccountRegister($input: AccountRegisterInput!) {
    accountRegister(input: $input) {
      user { id email }
      errors { field message code }
    }
  }`,

  REQUEST_PASSWORD_RESET: `mutation BenchRequestPasswordReset($email: String!, $redirectUrl: String!, $channel: String) {
    requestPasswordReset(email: $email, redirectUrl: $redirectUrl, channel: $channel) {
      errors { field message code }
    }
  }`,

  PRODUCTS: `query BenchProducts($first: Int!, $after: String, $channel: String, $search: String, $slugs: [String!]) {
    products(first: $first, after: $after, channel: $channel, search: $search, filter: { slugs: $slugs }) {
      totalCount
      pageInfo { hasNextPage endCursor }
      edges {
        node {
          id name slug
          category { id name }
          thumbnail { url }
          media { id url }
          pricing { priceRange { start { gross { amount currency } } stop { gross { amount currency } } } }
          variants { id sku name quantityAvailable }
        }
      }
    }
  }`,

  // Seeding repair probe: a published listing without an availability date is
  // not purchasable (Product.isAvailable stays false), so existing rows from an
  // older seed must be repaired idempotently.
  PRODUCT_AVAILABILITY: `query BenchProductAvailability($first: Int!, $after: String, $channel: String) {
    products(first: $first, after: $after, channel: $channel) {
      pageInfo { hasNextPage endCursor }
      edges {
        node {
          id
          channelListings { channel { id } availableForPurchaseAt }
        }
      }
    }
  }`,

  PRODUCT_CHANNEL_LISTING_UPDATE: `mutation BenchProductChannelListingUpdate($id: ID!, $input: ProductChannelListingUpdateInput!) {
    productChannelListingUpdate(id: $id, input: $input) {
      product { id }
      errors { field message code }
    }
  }`,

  PRODUCT: `query BenchProduct($id: ID!, $channel: String) {
    product(id: $id, channel: $channel) {
      id name slug
      category { id name }
      defaultVariant { id sku }
      variants {
        id sku name quantityAvailable
        pricing { price { gross { amount currency } } }
      }
      pricing { priceRange { start { gross { amount currency } } stop { gross { amount currency } } } }
      media { id url alt }
      isAvailable
    }
  }`,


  CHECKOUT_CREATE: `mutation BenchCheckoutCreate($input: CheckoutCreateInput!) {
    checkoutCreate(input: $input) {
      checkout { ${CHECKOUT_FIELDS} }
      errors { field message code }
    }
  }`,

  CHECKOUT_CUSTOMER_ATTACH: `mutation BenchCheckoutCustomerAttach($id: ID!, $customerId: ID!) {
    checkoutCustomerAttach(id: $id, customerId: $customerId) {
      checkout { id }
      errors { field message code }
    }
  }`,

  CHECKOUT_LINES_ADD: `mutation BenchCheckoutLinesAdd($id: ID!, $lines: [CheckoutLineInput!]!) {
    checkoutLinesAdd(id: $id, lines: $lines) {
      checkout { ${CHECKOUT_FIELDS} }
      errors { field message code }
    }
  }`,

  CHECKOUT_LINES_UPDATE: `mutation BenchCheckoutLinesUpdate($id: ID!, $lines: [CheckoutLineUpdateInput!]!) {
    checkoutLinesUpdate(id: $id, lines: $lines) {
      checkout { ${CHECKOUT_FIELDS} }
      errors { field message code }
    }
  }`,

  CHECKOUT_LINES_DELETE: `mutation BenchCheckoutLinesDelete($id: ID!, $linesIds: [ID!]!) {
    checkoutLinesDelete(id: $id, linesIds: $linesIds) {
      checkout { ${CHECKOUT_FIELDS} }
      errors { field message code }
    }
  }`,

  CHECKOUT_ADD_PROMO: `mutation BenchCheckoutAddPromoCode($id: ID!, $promoCode: String!) {
    checkoutAddPromoCode(id: $id, promoCode: $promoCode) {
      checkout { id voucherCode discountName discount { amount } totalPrice { gross { amount currency } } }
      errors { field message code }
    }
  }`,

  CHECKOUT_EMAIL_UPDATE: `mutation BenchCheckoutEmailUpdate($id: ID!, $email: String!) {
    checkoutEmailUpdate(id: $id, email: $email) {
      checkout { id email }
      errors { field message code }
    }
  }`,

  CHECKOUT_SHIPPING_ADDRESS: `mutation BenchCheckoutShippingAddress($id: ID!, $address: AddressInput!) {
    checkoutShippingAddressUpdate(id: $id, shippingAddress: $address) {
      checkout { id shippingAddress { id } }
      errors { field message code }
    }
  }`,

  CHECKOUT_BILLING_ADDRESS: `mutation BenchCheckoutBillingAddress($id: ID!, $address: AddressInput!) {
    checkoutBillingAddressUpdate(id: $id, billingAddress: $address) {
      checkout { id billingAddress { id } }
      errors { field message code }
    }
  }`,

  CHECKOUT_SHIPPING_METHODS: `query BenchCheckoutShippingMethods($id: ID!) {
    checkout(id: $id) {
      id
      isShippingRequired
      shippingMethods { id name active price { amount currency } }
      totalPrice { gross { amount currency } }
    }
  }`,

  CHECKOUT_DELIVERY_UPDATE: `mutation BenchCheckoutDeliveryUpdate($id: ID!, $deliveryMethodId: ID) {
    checkoutDeliveryMethodUpdate(id: $id, deliveryMethodId: $deliveryMethodId) {
      checkout { id shippingPrice { gross { amount currency } } totalPrice { gross { amount currency } } }
      errors { field message code }
    }
  }`,

  CHECKOUT_COMPLETE: `mutation BenchCheckoutComplete($id: ID!) {
    checkoutComplete(id: $id) {
      order {
        id number
        status chargeStatus
        total { gross { amount currency } }
        lines { id quantity variant { id sku } }
      }
      confirmationNeeded
      errors { field message code }
    }
  }`,

  ORDER: `query BenchOrder($id: ID!) {
    order(id: $id) {
      id number status chargeStatus
      created
      total { gross { amount currency } }
      totalCharged { amount currency }
      user { id email }
      channel { slug }
      lines { id quantity productName variantName productSku totalPrice { gross { amount currency } } }
    }
  }`,

  ORDER_TRANSACTIONS: `query BenchOrderTransactions($id: ID!) {
    order(id: $id) {
      id number
      total { gross { amount currency } }
      transactions { id pspReference name chargedAmount { amount currency } }
    }
  }`,

  TRANSACTION_CREATE: `mutation BenchTransactionCreate($id: ID!, $transaction: TransactionCreateInput!, $transactionEvent: TransactionEventInput) {
    transactionCreate(id: $id, transaction: $transaction, transactionEvent: $transactionEvent) {
      transaction { id pspReference chargedAmount { amount currency } }
      errors { field message code }
    }
  }`,

  ME_ADDRESSES: `query BenchMeAddresses {
    me { id email addresses { id firstName lastName companyName streetAddress1 streetAddress2 city cityArea postalCode countryArea country { code } phone } }
  }`,

  CUSTOMER_ADDRESSES: `query BenchCustomerAddresses($id: ID!) {
    user(id: $id) { id email addresses { id firstName lastName companyName streetAddress1 streetAddress2 city cityArea postalCode countryArea country { code } phone } }
  }`,

  ADDRESS_CREATE: `mutation BenchAddressCreate($userId: ID!, $address: AddressInput!) {
    addressCreate(userId: $userId, input: $address) {
      address { id }
      errors { field message code }
    }
  }`,

  CUSTOMER_CREATE: `mutation BenchCustomerCreate($input: UserCreateInput!) {
    customerCreate(input: $input) {
      user { id email }
      errors { field message code }
    }
  }`,

  CUSTOMERS: `query BenchCustomers($first: Int!, $after: String, $search: String) {
    customers(first: $first, after: $after, filter: { search: $search }) {
      totalCount
      pageInfo { hasNextPage endCursor }
      edges { node { id email firstName lastName } }
    }
  }`,

  VOUCHERS: `query BenchVouchers($first: Int!, $after: String) {
    vouchers(first: $first, after: $after) {
      totalCount
      pageInfo { hasNextPage endCursor }
      edges { node { id name code type usageLimit singleUse endDate channelListings { channel { slug } discountValue } } }
    }
  }`,

  CHANNELS: `query BenchChannels {
    channels { id slug name isActive currencyCode warehouses { id } }
  }`,

  WAREHOUSES: `query BenchWarehouses($first: Int) {
    warehouses(first: $first) { edges { node { id name slug email } } }
  }`,

  SHIPPING_ZONES: `query BenchShippingZones($first: Int) {
    shippingZones(first: $first) {
      edges { node { id name warehouses { id } channels { id } shippingMethods { id name channelListings { channel { id } price { amount currency } } } } }
    }
  }`,

  TAX_CLASSES: `query BenchTaxClasses($first: Int) {
    taxClasses(first: $first) { edges { node { id name } } }
  }`,

  PRODUCT_TYPES: `query BenchProductTypes($first: Int) {
    productTypes(first: $first) { edges { node { id name slug } } }
  }`,

  CATEGORIES: `query BenchCategories($first: Int) {
    categories(first: $first) { edges { node { id name slug parent { id } } } }
  }`,

  ATTRIBUTES: `query BenchAttributes($first: Int) {
    attributes(first: $first) { edges { node { id name slug choices(first: 20) { edges { node { id name slug } } } } } }
  }`,

  ATTRIBUTE_CREATE: `mutation BenchAttributeCreate($input: AttributeCreateInput!) {
    attributeCreate(input: $input) { attribute { id name slug } errors { field message code } }
  }`,

  PRODUCT_TYPE_CREATE: `mutation BenchProductTypeCreate($input: ProductTypeInput!) {
    productTypeCreate(input: $input) { productType { id name slug } errors { field message code } }
  }`,

  CATEGORY_CREATE: `mutation BenchCategoryCreate($input: CategoryInput!, $parent: ID) {
    categoryCreate(input: $input, parent: $parent) { category { id name slug } errors { field message code } }
  }`,

  WAREHOUSE_CREATE: `mutation BenchWarehouseCreate($input: WarehouseCreateInput!) {
    createWarehouse(input: $input) { warehouse { id name slug } errors { field message code } }
  }`,

  SHIPPING_ZONE_CREATE: `mutation BenchShippingZoneCreate($input: ShippingZoneCreateInput!) {
    shippingZoneCreate(input: $input) { shippingZone { id name } errors { field message code } }
  }`,

  SHIPPING_ZONE_UPDATE: `mutation BenchShippingZoneUpdate($id: ID!, $input: ShippingZoneUpdateInput!) {
    shippingZoneUpdate(id: $id, input: $input) { shippingZone { id name } errors { field message code } }
  }`,

  SHIPPING_PRICE_CREATE: `mutation BenchShippingPriceCreate($input: ShippingPriceInput!) {
    shippingPriceCreate(input: $input) { shippingMethod { id name } errors { field message code } }
  }`,

  SHIPPING_CHANNEL_LISTING: `mutation BenchShippingChannelListing($id: ID!, $input: ShippingMethodChannelListingInput!) {
    shippingMethodChannelListingUpdate(id: $id, input: $input) { shippingMethod { id } errors { field message code } }
  }`,

  TAX_CLASS_CREATE: `mutation BenchTaxClassCreate($input: TaxClassCreateInput!) {
    taxClassCreate(input: $input) { taxClass { id name } errors { field message code } }
  }`,

  TAX_CONFIG_UPDATE: `mutation BenchTaxConfigurationUpdate($id: ID!, $input: TaxConfigurationUpdateInput!) {
    taxConfigurationUpdate(id: $id, input: $input) { taxConfiguration { id } errors { field message code } }
  }`,

  TAX_COUNTRY_UPDATE: `mutation BenchTaxCountryUpdate($countryCode: CountryCode!, $rates: [TaxClassRateInput!]!) {
    taxCountryConfigurationUpdate(countryCode: $countryCode, updateTaxClassRates: $rates) {
      taxCountryConfiguration { country { code } }
      errors { field message code }
    }
  }`,

  CHANNEL_CREATE: `mutation BenchChannelCreate($input: ChannelCreateInput!) {
    channelCreate(input: $input) { channel { id slug isActive } errors { field message code } }
  }`,

  CHANNEL_UPDATE: `mutation BenchChannelUpdate($id: ID!, $input: ChannelUpdateInput!) {
    channelUpdate(id: $id, input: $input) { channel { id slug isActive } errors { field message code } }
  }`,

  CHANNEL_ACTIVATE: `mutation BenchChannelActivate($id: ID!) {
    channelActivate(id: $id) { channel { id isActive } errors { field message code } }
  }`,

  PRODUCT_BULK_CREATE: `mutation BenchProductBulkCreate($products: [ProductBulkCreateInput!]!) {
    productBulkCreate(products: $products, errorPolicy: REJECT_EVERYTHING) {
      count
      results { product { id name slug variants { id sku } } errors { path message code } }
      errors { path message code }
    }
  }`,

  PRODUCT_MEDIA_CREATE: `mutation BenchProductMediaCreate($productId: ID!, $file: Upload!, $alt: String) {
    productMediaCreate(input: { product: $productId, image: $file, alt: $alt }) {
      media { id url }
      errors { field message code }
    }
  }`,

  VOUCHER_CREATE: `mutation BenchVoucherCreate($input: VoucherInput!) {
    voucherCreate(input: $input) { voucher { id name code } errors { field message code } }
  }`,

  VOUCHER_CHANNEL_LISTING: `mutation BenchVoucherChannelListing($id: ID!, $input: VoucherChannelListingInput!) {
    voucherChannelListingUpdate(id: $id, input: $input) { voucher { id } errors { field message code } }
  }`,

  ORDER_BULK_CREATE: `mutation BenchOrderBulkCreate($orders: [OrderBulkCreateInput!]!, $stockUpdatePolicy: StockUpdatePolicyEnum) {
    orderBulkCreate(orders: $orders, errorPolicy: REJECT_EVERYTHING, stockUpdatePolicy: $stockUpdatePolicy) {
      count
      results { order { id number } errors { path message code } }
      errors { path message code }
    }
  }`,

  ORDER_BY_EXTERNAL_REFERENCE: `query BenchOrderByReference($externalReference: String!) {
    order(externalReference: $externalReference) { id number }
  }`,

  ORDER_LIST: `query BenchOrderList($first: Int!, $after: String) {
    orders(first: $first, after: $after) {
      totalCount
      pageInfo { hasNextPage endCursor }
      edges { node { id number status chargeStatus total { gross { amount currency } } created } }
    }
  }`,

  CHECKOUT_LIST: `query BenchCheckoutList($first: Int!, $after: String) {
    checkouts(first: $first, after: $after) {
      pageInfo { hasNextPage endCursor }
      edges { node { id email totalPrice { gross { amount } } created } }
    }
  }`,


  PRODUCT_UPDATE: `mutation BenchProductUpdate($id: ID!, $input: ProductInput!) {
    productUpdate(id: $id, input: $input) { product { id name updatedAt } errors { field message code } }
  }`,

  PRODUCT_DELETE: `mutation BenchProductDelete($id: ID!) {
    productDelete(id: $id) { product { id } errors { field message code } }
  }`,

  VARIANT_UPDATE: `mutation BenchVariantUpdate($id: ID!, $input: ProductVariantInput!) {
    productVariantUpdate(id: $id, input: $input) { productVariant { id sku } errors { field message code } }
  }`,

  ORDER_CONFIRM: `mutation BenchOrderConfirm($id: ID!) {
    orderConfirm(id: $id) { order { id status } errors { field message code } }
  }`,

  ORDER_CANCEL: `mutation BenchOrderCancel($id: ID!) {
    orderCancel(id: $id) { order { id status } errors { field message code } }
  }`,

  ORDER_MARK_PAID: `mutation BenchOrderMarkPaid($id: ID!) {
    orderMarkAsPaid(id: $id) { order { id chargeStatus } errors { field message code } }
  }`,

  STOCK_BULK_UPDATE: `mutation BenchStockBulkUpdate($stocks: [StockBulkUpdateInput!]!) {
    stockBulkUpdate(stocks: $stocks) { count errors { field message code } }
  }`,


  UPDATE_METADATA: `mutation BenchUpdateMetadata($id: ID!, $input: [MetadataInput!]!) {
    updateMetadata(id: $id, input: $input) { errors { field message code } }
  }`,

  CUSTOMER_UPDATE: `mutation BenchCustomerUpdate($id: ID!, $input: CustomerInput!) {
    customerUpdate(id: $id, input: $input) { user { id firstName } errors { field message code } }
  }`,
};

/* ------------------------------------------------------------------------- */
/* Dataset seeding                                                           */
/* ------------------------------------------------------------------------- */

// One canonical product image shared by every platform (media/bench-product.png).
// Read it instead of embedding a second copy; BENCH_MEDIA_FILE can point at the
// same file from another checkout layout.
const BENCH_MEDIA_FILE =
  process.env.BENCH_MEDIA_FILE || path.join(__dirname, '..', '..', 'media', 'bench-product.png');
function benchImagePng() {
  return fs.readFileSync(BENCH_MEDIA_FILE);
}

function productSlug(index) {
  return `bench-product-${pad(index)}`;
}

function productName(index) {
  return `Bench Product ${pad(index)}`;
}

function customerEmail(index) {
  return `bench-customer-${pad(index)}@example.invalid`;
}

function syntheticAddress(index, slot = 0) {
  return {
    firstName: 'Bench',
    lastName: `Customer ${pad(index)}`,
    streetAddress1: `${index + 1} Bench Street`,
    streetAddress2: slot === 0 ? '' : `Apt ${slot + 1}`,
    city: 'Bench City',
    postalCode: `1000${slot + 1}`,
    countryArea: 'NY',
    country: 'US',
  };
}

function datasetHash(dataset) {
  return crypto.createHash('sha256').update(JSON.stringify(dataset)).digest('hex');
}

async function ensureWarehouse(config, ctx, session, log) {
  const tags = (step) => tagRequest(ctx, { family: 'setup', operation: 'seed.warehouse', route: 'graphql:warehouses', step });
  const data = await gql(config, ctx, session, {
    query: Q.WAREHOUSES,
    variables: { first: 50 },
    tags: tags('lookup'),
  });
  const found = data.warehouses.edges.map((edge) => edge.node).find((item) => item.slug === config.warehouseSlug);
  if (found) return found;

  const created = await gql(config, ctx, session, {
    query: Q.WAREHOUSE_CREATE,
    variables: {
      input: {
        name: 'Bench Warehouse',
        slug: config.warehouseSlug,
        email: 'bench-warehouse@example.invalid',
        address: {
          firstName: 'Bench',
          lastName: 'Warehouse',
          streetAddress1: '1 Bench Way',
          city: 'Bench City',
          postalCode: '10001',
          countryArea: 'NY',
          country: config.country,
        },
      },
    },
    tags: tags('create'),
  });
  const warehouse = mutationPayload(created, 'createWarehouse').warehouse;
  log.info('warehouse created', { id: warehouse.id });
  return warehouse;
}

async function ensureShippingZone(config, ctx, session, log) {
  const tags = (step) => tagRequest(ctx, { family: 'setup', operation: 'seed.shippingZone', route: 'graphql:shippingZones', step });
  const data = await gql(config, ctx, session, {
    query: Q.SHIPPING_ZONES,
    variables: { first: 50 },
    tags: tags('lookup'),
  });
  const found = data.shippingZones.edges.map((edge) => edge.node).find((item) => item.name === 'Bench Shipping');
  if (found) return found;

  const created = await gql(config, ctx, session, {
    query: Q.SHIPPING_ZONE_CREATE,
    variables: {
      input: {
        name: 'Bench Shipping',
        description: 'commerce-bench synthetic shipping zone',
        countries: [config.country],
      },
    },
    tags: tags('create'),
  });
  const zone = mutationPayload(created, 'shippingZoneCreate').shippingZone;
  log.info('shipping zone created', { id: zone.id });
  return zone;
}

// Saleor only lets a shipping zone hold warehouses that share a channel with
// it, and the channel is created after the zone, so the warehouse assignment
// happens once the channel exists.
async function ensureShippingZoneWarehouse(config, ctx, session, log, { shippingZoneId, warehouseId }) {
  const tags = (step) => tagRequest(ctx, { family: 'setup', operation: 'seed.shippingZone', route: 'graphql:shippingZones', step });
  const zones = await gql(config, ctx, session, {
    query: Q.SHIPPING_ZONES,
    variables: { first: 50 },
    tags: tags('warehouses'),
  });
  const zone = zones.shippingZones.edges.map((edge) => edge.node).find((item) => item.id === shippingZoneId);
  if ((zone?.warehouses || []).some((item) => item.id === warehouseId)) return zone;
  const updated = await gql(config, ctx, session, {
    query: Q.SHIPPING_ZONE_UPDATE,
    variables: { id: shippingZoneId, input: { addWarehouses: [warehouseId] } },
    tags: tags('warehouseUpdate'),
  });
  mutationPayload(updated, 'shippingZoneUpdate');
  log.info('shipping zone warehouse assigned', { shippingZoneId, warehouseId });
  return zone;
}

async function ensureChannel(config, ctx, session, log, { warehouseId, shippingZoneId }) {
  const tags = (step) => tagRequest(ctx, { family: 'setup', operation: 'seed.channel', route: 'graphql:channel', step });
  const shop = await gql(config, ctx, session, {
    query: Q.SHOP,
    variables: { slug: config.channel },
    tags: tags('lookup'),
  });
  let channel = shop.channel;

  if (!channel) {
    const created = await gql(config, ctx, session, {
      query: Q.CHANNEL_CREATE,
      variables: {
        input: {
          name: 'Bench Channel',
          slug: config.channel,
          currencyCode: config.currency,
          defaultCountry: config.country,
          addWarehouses: [warehouseId],
          addShippingZones: [shippingZoneId],
          orderSettings: { allowUnpaidOrders: true, automaticallyConfirmAllNewOrders: true },
          paymentSettings: { defaultTransactionFlowStrategy: 'CHARGE' },
        },
      },
      tags: tags('create'),
    });
    channel = mutationPayload(created, 'channelCreate').channel;
    log.info('channel created', { id: channel.id, slug: channel.slug });
  } else {
    const needsWarehouse = !(channel.warehouses || []).some((item) => item.id === warehouseId);
    const zones = await gql(config, ctx, session, {
      query: Q.SHIPPING_ZONES,
      variables: { first: 50 },
      tags: tags('shippingZones'),
    });
    const zone = zones.shippingZones.edges
      .map((edge) => edge.node)
      .find((item) => item.id === shippingZoneId);
    const needsZone = !(zone?.channels || []).some((item) => item.id === channel.id);
    const needsUnpaid = channel.orderSettings?.allowUnpaidOrders !== true;
    if (needsWarehouse || needsZone || needsUnpaid) {
      const updated = await gql(config, ctx, session, {
        query: Q.CHANNEL_UPDATE,
        variables: {
          id: channel.id,
          input: {
            ...(needsWarehouse ? { addWarehouses: [warehouseId] } : {}),
            ...(needsZone ? { addShippingZones: [shippingZoneId] } : {}),
            ...(needsUnpaid ? { orderSettings: { allowUnpaidOrders: true } } : {}),
          },
        },
        tags: tags('update'),
      });
      channel = mutationPayload(updated, 'channelUpdate').channel || channel;
    }
  }

  if (!channel.isActive) {
    const activated = await gql(config, ctx, session, {
      query: Q.CHANNEL_ACTIVATE,
      variables: { id: channel.id },
      tags: tags('activate'),
    });
    mutationPayload(activated, 'channelActivate');
    channel.isActive = true;
    log.info('channel activated', { id: channel.id });
  }

  // Re-read so callers get the full channel shape (tax configuration,
  // order/payment settings) rather than the narrow mutation payload.
  const fresh = await gql(config, ctx, session, {
    query: Q.SHOP,
    variables: { slug: config.channel },
    tags: tags('refresh'),
  });
  return fresh.channel || channel;
}

async function ensureTaxClasses(config, ctx, session, log, channel) {
  const tags = (operation, step) => tagRequest(ctx, { family: 'setup', operation, route: 'graphql:taxes', step });
  const data = await gql(config, ctx, session, {
    query: Q.TAX_CLASSES,
    variables: { first: 50 },
    tags: tags('seed.taxClasses', 'lookup'),
  });
  const existing = data.taxClasses.edges.map((edge) => edge.node);
  const specs = [
    { name: 'Bench Standard', rate: 0 },
    { name: 'Bench Reduced', rate: 10 },
  ];
  const classes = {};
  for (const spec of specs) {
    let found = existing.find((item) => item.name === spec.name);
    if (!found) {
      const created = await gql(config, ctx, session, {
        query: Q.TAX_CLASS_CREATE,
        variables: {
          input: {
            name: spec.name,
            createCountryRates: [{ countryCode: config.country, rate: spec.rate }],
          },
        },
        tags: tags('seed.taxClasses', 'create'),
      });
      found = mutationPayload(created, 'taxClassCreate').taxClass;
      log.info('tax class created', { id: found.id, name: spec.name });
    }
    classes[spec.name] = found;
  }

  const taxConfigId = channel?.taxConfiguration?.id;
  if (taxConfigId) {
    const updated = await gql(config, ctx, session, {
      query: Q.TAX_CONFIG_UPDATE,
      variables: {
        id: taxConfigId,
        input: {
          chargeTaxes: true,
          taxCalculationStrategy: 'FLAT_RATES',
          displayGrossPrices: true,
          pricesEnteredWithTax: true,
        },
      },
      tags: tags('seed.taxConfiguration', 'update'),
    });
    mutationPayload(updated, 'taxConfigurationUpdate');
    const rates = await gql(config, ctx, session, {
      query: Q.TAX_COUNTRY_UPDATE,
      variables: {
        countryCode: config.country,
        rates: [
          { taxClassId: classes['Bench Standard'].id, rate: 0 },
          { taxClassId: classes['Bench Reduced'].id, rate: 10 },
        ],
      },
      tags: tags('seed.taxConfiguration', 'countryRates'),
    });
    mutationPayload(rates, 'taxCountryConfigurationUpdate');
  }
  return classes;
}

async function ensureShippingMethods(config, ctx, session, log, { shippingZoneId, channelId, taxClassId }) {
  const tags = (operation, step) =>
    tagRequest(ctx, { family: 'setup', operation, route: 'graphql:shippingPrice', step });
  const zoneData = await gql(config, ctx, session, {
    query: Q.SHIPPING_ZONES,
    variables: { first: 50 },
    tags: tags('seed.shippingMethods', 'lookup'),
  });
  const zone = zoneData.shippingZones.edges
    .map((edge) => edge.node)
    .find((item) => item.id === shippingZoneId);
  const existing = new Map((zone?.shippingMethods || []).map((method) => [method.name, method]));

  const specs = [
    { name: 'Bench Standard', price: '5.00' },
    { name: 'Bench Express', price: '15.00' },
    { name: 'Bench Economy', price: '3.00' },
  ];
  const methods = [];
  for (const spec of specs) {
    let method = existing.get(spec.name);
    if (!method) {
      const created = await gql(config, ctx, session, {
        query: Q.SHIPPING_PRICE_CREATE,
        variables: {
          input: {
            shippingZone: shippingZoneId,
            name: spec.name,
            type: 'PRICE',
            taxClass: taxClassId,
          },
        },
        tags: tags('seed.shippingMethods', 'create'),
      });
      method = mutationPayload(created, 'shippingPriceCreate').shippingMethod;
      log.info('shipping method created', { id: method.id, name: spec.name });
    }
    const listing = await gql(config, ctx, session, {
      query: Q.SHIPPING_CHANNEL_LISTING,
      variables: {
        id: method.id,
        input: { addChannels: [{ channelId, price: spec.price }] },
      },
      tags: tags('seed.shippingMethods', 'channelListing'),
    });
    mutationPayload(listing, 'shippingMethodChannelListingUpdate');
    methods.push({ id: method.id, name: spec.name, price: spec.price });
  }
  return methods;
}

async function ensureAttributes(config, ctx, session, log) {
  const tags = (step) => tagRequest(ctx, { family: 'setup', operation: 'seed.attributes', route: 'graphql:attributes', step });
  const read = async () => {
    const data = await gql(config, ctx, session, {
      query: Q.ATTRIBUTES,
      variables: { first: 100 },
      tags: tags('lookup'),
    });
    return data.attributes.edges.map((edge) => edge.node);
  };
  let attributes = await read();
  const specs = [
    { name: 'Size', slug: 'size', values: ['S', 'M'] },
    { name: 'Color', slug: 'color', values: ['Black', 'White'] },
  ];
  for (const spec of specs) {
    if (attributes.some((item) => item.slug === spec.slug)) continue;
    const created = await gql(config, ctx, session, {
      query: Q.ATTRIBUTE_CREATE,
      variables: {
        input: {
          name: spec.name,
          slug: spec.slug,
          type: 'PRODUCT_TYPE',
          inputType: 'DROPDOWN',
          values: spec.values.map((name) => ({ name })),
        },
      },
      tags: tags('create'),
    });
    mutationPayload(created, 'attributeCreate');
    log.info('attribute created', { slug: spec.slug });
  }
  attributes = await read();
  const result = {};
  for (const spec of specs) {
    const attribute = attributes.find((item) => item.slug === spec.slug);
    if (!attribute) throw new PlatformError('ATTRIBUTE_MISSING', `attribute ${spec.slug} not found after create`);
    const choices = attribute.choices.edges.map((edge) => edge.node);
    result[spec.slug] = {
      id: attribute.id,
      choices: Object.fromEntries(choices.map((choice) => [choice.name, choice.id])),
    };
  }
  return result;
}

async function ensureProductType(config, ctx, session, log, { attributes, taxClassId }) {
  const tags = (step) => tagRequest(ctx, { family: 'setup', operation: 'seed.productType', route: 'graphql:productTypes', step });
  const data = await gql(config, ctx, session, {
    query: Q.PRODUCT_TYPES,
    variables: { first: 50 },
    tags: tags('lookup'),
  });
  const found = data.productTypes.edges.map((edge) => edge.node).find((item) => item.slug === 'bench-product');
  if (found) return found;
  const created = await gql(config, ctx, session, {
    query: Q.PRODUCT_TYPE_CREATE,
    variables: {
      input: {
        name: 'Bench Product',
        slug: 'bench-product',
        kind: 'NORMAL',
        variantAttributes: [attributes.size.id, attributes.color.id],
        isShippingRequired: true,
        taxClass: taxClassId,
      },
    },
    tags: tags('create'),
  });
  const productType = mutationPayload(created, 'productTypeCreate').productType;
  log.info('product type created', { id: productType.id });
  return productType;
}

async function ensureCategories(config, ctx, session, log, dataset) {
  const tags = (step) => tagRequest(ctx, { family: 'setup', operation: 'seed.categories', route: 'graphql:categories', step });
  const data = await gql(config, ctx, session, {
    query: Q.CATEGORIES,
    variables: { first: 100 },
    tags: tags('lookup'),
  });
  const bySlug = new Map(data.categories.edges.map((edge) => [edge.node.slug, edge.node]));
  const categories = [];
  for (let index = 0; index < dataset.categories; index += 1) {
    const slug = `bench-category-${pad(index, 2)}`;
    let category = bySlug.get(slug);
    if (!category) {
      const parentIndex = index === 0 ? null : index <= 3 ? 0 : 1 + ((index - 4) % 3);
      const parentId = parentIndex === null ? null : categories[parentIndex]?.id;
      const created = await gql(config, ctx, session, {
        query: Q.CATEGORY_CREATE,
        variables: {
          input: { name: `Bench Category ${pad(index, 2)}`, slug },
          parent: parentId,
        },
        tags: tags('create'),
      });
      category = mutationPayload(created, 'categoryCreate').category;
      log.info('category created', { id: category.id, slug });
    }
    categories[index] = category;
  }
  return categories;
}

async function ensureProducts(config, ctx, session, log, dataset, refs) {
  const tags = (operation, step) =>
    tagRequest(ctx, { family: 'setup', operation, route: 'graphql:products', step });
  const products = new Array(dataset.products);
  const toCreate = [];

  for (const batch of chunk([...Array(dataset.products).keys()], 100)) {
    const slugs = batch.map(productSlug);
    const data = await gql(config, ctx, session, {
      query: Q.PRODUCTS,
      variables: { first: 100, after: null, channel: config.channel, search: null, slugs },
      tags: tags('seed.products', 'lookup'),
    });
    const existing = new Map(data.products.edges.map((edge) => [edge.node.slug, edge.node]));
    for (const index of batch) {
      const found = existing.get(productSlug(index));
      if (found) {
        products[index] = {
          id: found.id,
          slug: found.slug,
          name: found.name,
          variants: found.variants,
          hasMedia: (found.media || []).length > 0,
        };
      } else {
        toCreate.push(index);
      }
    }
  }

  let createdCount = 0;
  for (const group of chunk(toCreate, config.productBatchSize)) {
    const inputs = group.map((index) => {
      const hot = index < dataset.hotProducts;
      const stock = hot ? dataset.hotStock : dataset.coldStock;
      const price = (10 + (index % 90)).toFixed(2);
      return {
        name: productName(index),
        slug: productSlug(index),
        productType: refs.productType.id,
        category: refs.categories[index % refs.categories.length].id,
        channelListings: [
          {
            channelId: refs.channel.id,
            isPublished: true,
            visibleInListings: true,
            publishedAt: '2024-01-01T00:00:00.000Z',
            // A published listing is not purchasable until it has an
            // availability date; without it Product.isAvailable is false and
            // every cart/checkout line add is rejected as unavailable.
            availableForPurchaseAt: '2024-01-01T00:00:00.000Z',
          },
        ],
        variants: [
          {
            sku: `BENCH-${pad(index)}-S`,
            name: 'Size S / Black',
            attributes: [
              { id: refs.attributes.size.id, dropdown: { id: refs.attributes.size.choices.S } },
              { id: refs.attributes.color.id, dropdown: { id: refs.attributes.color.choices.Black } },
            ],
            channelListings: [{ channelId: refs.channel.id, price }],
            stocks: [{ warehouse: refs.warehouse.id, quantity: stock }],
          },
          {
            sku: `BENCH-${pad(index)}-M`,
            name: 'Size M / White',
            attributes: [
              { id: refs.attributes.size.id, dropdown: { id: refs.attributes.size.choices.M } },
              { id: refs.attributes.color.id, dropdown: { id: refs.attributes.color.choices.White } },
            ],
            channelListings: [{ channelId: refs.channel.id, price }],
            stocks: [{ warehouse: refs.warehouse.id, quantity: stock }],
          },
        ],
      };
    });

    const data = await gql(config, ctx, session, {
      query: Q.PRODUCT_BULK_CREATE,
      variables: { products: inputs },
      tags: tags('seed.products', 'create'),
    });
    const payload = mutationPayload(data, 'productBulkCreate');
    (payload.results || []).forEach((result, offset) => {
      const index = group[offset];
      if (result.errors && result.errors.length) {
        throw new ExpectedNegativeError(result.errors[0].code || 'PRODUCT_CREATE_FAILED', result.errors[0].message);
      }
      products[index] = {
        id: result.product.id,
        slug: result.product.slug,
        name: result.product.name,
        variants: result.product.variants,
        hasMedia: false,
      };
    });
    createdCount += group.length;
    if (createdCount % 500 === 0 || createdCount === toCreate.length) {
      log.info('products seeded', { created: createdCount, total: dataset.products });
    }
  }

  const missing = products.filter((item) => !item);
  if (missing.length) throw new PlatformError('PRODUCT_SEED_INCOMPLETE', `${missing.length} products were not seeded`);
  return products;
}

/**
 * Idempotent repair for listings created before availableForPurchaseAt was
 * set: Product.isAvailable is false without it, which makes every cart and
 * checkout line add fail as unavailable. New products get the date at create
 * time; this only touches existing rows that are missing it.
 */
async function ensureProductAvailability(config, ctx, session, log, refs) {
  const tags = (operation, step) =>
    tagRequest(ctx, { family: 'setup', operation, route: 'graphql:productChannelListing', step });
  const missing = [];
  let after = null;
  let scanned = 0;
  do {
    const data = await gql(config, ctx, session, {
      query: Q.PRODUCT_AVAILABILITY,
      variables: { first: 100, after, channel: config.channel },
      tags: tags('seed.availability', 'lookup'),
    });
    for (const edge of data.products.edges) {
      const listing = (edge.node.channelListings || []).find((item) => item.channel.id === refs.channel.id);
      if (!listing || !listing.availableForPurchaseAt) missing.push(edge.node.id);
    }
    scanned += data.products.edges.length;
    after = data.products.pageInfo.hasNextPage ? data.products.pageInfo.endCursor : null;
  } while (after);

  if (!missing.length) {
    log.info('product availability already set', { scanned });
    return { scanned, updated: 0 };
  }

  let updated = 0;
  await pool(missing, config.seedConcurrency, async (id) => {
    const data = await gql(config, ctx, session, {
      query: Q.PRODUCT_CHANNEL_LISTING_UPDATE,
      variables: {
        id,
        input: {
          updateChannels: [
            {
              channelId: refs.channel.id,
              isAvailableForPurchase: true,
              availableForPurchaseAt: '2024-01-01T00:00:00.000Z',
            },
          ],
        },
      },
      tags: tags('seed.availability', 'update'),
    });
    mutationPayload(data, 'productChannelListingUpdate');
    updated += 1;
    if (updated % 500 === 0) log.info('product availability updated', { updated, total: missing.length });
  });
  log.info('product availability repaired', { scanned, updated });
  return { scanned, updated };
}

async function ensureMedia(config, ctx, session, log, products) {
  if (!config.seedImages) return { uploaded: 0, skipped: products.length };
  const tags = () => tagRequest(ctx, { family: 'setup', operation: 'seed.media', route: 'graphql:productMediaCreate', step: 'upload' });
  const pending = products.filter((product) => !product.hasMedia);
  let uploaded = 0;
  await pool(pending, config.seedConcurrency, async (product) => {
    const data = await gqlMultipart(config, ctx, session, {
      query: Q.PRODUCT_MEDIA_CREATE,
      variables: { productId: product.id, alt: 'Bench product image' },
      file: { field: 'file', filename: 'bench-product.png', contentType: 'image/png', buffer: benchImagePng() },
      tags: tags(),
    });
    mutationPayload(data, 'productMediaCreate');
    uploaded += 1;
    if (uploaded % 1000 === 0) log.info('product media uploaded', { uploaded, total: pending.length });
  });
  return { uploaded, skipped: products.length - pending.length };
}

async function ensureCustomers(config, ctx, session, log, dataset) {
  const tags = (operation, step) =>
    tagRequest(ctx, { family: 'setup', operation, route: 'graphql:customers', step });
  const customers = new Array(dataset.customers);
  let done = 0;
  await pool([...Array(dataset.customers).keys()], config.seedConcurrency, async (index) => {
    const email = customerEmail(index);
    const lookup = await gql(config, ctx, session, {
      query: Q.CUSTOMERS,
      variables: { first: 1, after: null, search: email },
      tags: tags('seed.customers', 'lookup'),
    });
    let customer = lookup.customers.edges.map((edge) => edge.node).find((node) => node.email === email);
    if (!customer) {
      const created = await gql(config, ctx, session, {
        query: Q.CUSTOMER_CREATE,
        variables: {
          input: {
            email,
            firstName: 'Bench',
            lastName: `Customer ${pad(index)}`,
            isActive: true,
            note: 'commerce-bench synthetic customer',
          },
        },
        tags: tags('seed.customers', 'create'),
      });
      const payload = mutationPayload(created, 'customerCreate');
      customer = payload.user;
      if (!customer) throw new PlatformError('CUSTOMER_NOT_CREATED', `customer ${email} was not created`);
    }

    const addressesData = await gql(config, ctx, session, {
      query: Q.CUSTOMER_ADDRESSES,
      variables: { id: customer.id },
      tags: tags('seed.customers', 'addresses'),
    });
    // The query selects `user(id:)`, so read the same field name. Reading
    // `customer` here always yielded [], which re-created (and re-linked) two
    // addresses per customer on every seed run.
    const addresses = [...((addressesData.user && addressesData.user.addresses) || [])];
    for (let slot = addresses.length; slot < dataset.addressesPerCustomer; slot += 1) {
      const addressCreated = await gql(config, ctx, session, {
        query: Q.ADDRESS_CREATE,
        variables: { userId: customer.id, address: syntheticAddress(index, slot) },
        tags: tags('seed.customers', 'addressCreate'),
      });
      const payload = mutationPayload(addressCreated, 'addressCreate');
      addresses.push(payload.address);
    }
    customers[index] = { id: customer.id, email, addresses };
    done += 1;
    if (done % 500 === 0) log.info('customers seeded', { done, total: dataset.customers });
  });
  return customers;
}

const VOUCHER_SPECS = Object.freeze([
  { code: 'BENCH-SINGLE-USE', discountValueType: 'FIXED', value: '5.00', singleUse: true, usageLimit: 1 },
  { code: 'BENCH-PERCENT-10', discountValueType: 'PERCENTAGE', value: '10', singleUse: false, usageLimit: null },
  { code: 'BENCH-FIXED-5', discountValueType: 'FIXED', value: '5.00', singleUse: false, usageLimit: null },
  { code: 'BENCH-EXPIRED-1', discountValueType: 'FIXED', value: '5.00', singleUse: false, usageLimit: null, expired: true },
  { code: 'BENCH-EXPIRED-2', discountValueType: 'PERCENTAGE', value: '5', singleUse: false, usageLimit: null, expired: true },
]);

async function ensureVouchers(config, ctx, session, log, channelId) {
  const tags = (operation, step) =>
    tagRequest(ctx, { family: 'setup', operation, route: 'graphql:vouchers', step });
  const data = await gql(config, ctx, session, {
    query: Q.VOUCHERS,
    variables: { first: 100, after: null },
    tags: tags('seed.vouchers', 'lookup'),
  });
  const existing = new Set(data.vouchers.edges.map((edge) => edge.node.code));
  const vouchers = [];
  for (const spec of VOUCHER_SPECS) {
    let voucher = data.vouchers.edges.map((edge) => edge.node).find((item) => item.code === spec.code);
    if (!existing.has(spec.code)) {
      const created = await gql(config, ctx, session, {
        query: Q.VOUCHER_CREATE,
        variables: {
          input: {
            type: 'ENTIRE_ORDER',
            addCodes: [spec.code],
            startDate: '2024-01-01T00:00:00.000Z',
            ...(spec.expired ? { endDate: '2024-06-01T00:00:00.000Z' } : {}),
            discountValueType: spec.discountValueType,
            singleUse: spec.singleUse,
            ...(spec.usageLimit ? { usageLimit: spec.usageLimit } : {}),
          },
        },
        tags: tags('seed.vouchers', 'create'),
      });
      voucher = mutationPayload(created, 'voucherCreate').voucher;
      log.info('voucher created', { code: spec.code });
    }
    const listing = await gql(config, ctx, session, {
      query: Q.VOUCHER_CHANNEL_LISTING,
      variables: {
        id: voucher.id,
        input: { addChannels: [{ channelId, discountValue: spec.value }] },
      },
      tags: tags('seed.vouchers', 'channelListing'),
    });
    mutationPayload(listing, 'voucherChannelListingUpdate');
    vouchers.push({ id: voucher.id, code: spec.code, ...spec });
  }
  return vouchers;
}

async function ensureHistoricalOrders(config, ctx, session, log, dataset, refs) {
  const tags = (step) => tagRequest(ctx, { family: 'setup', operation: 'seed.orders', route: 'graphql:orderBulkCreate', step });
  const variantIds = refs.products.flatMap((product) => product.variants.map((variant) => variant.id));
  if (!variantIds.length) throw new PlatformError('NO_VARIANTS', 'cannot seed orders without variants');

  // Coarse idempotency probe: if the first historical order exists, assume the
  // batch was seeded. A failed partial batch is recovered from the snapshot.
  const existing = await gql(config, ctx, session, {
    query: Q.ORDER_BY_EXTERNAL_REFERENCE,
    variables: { externalReference: 'bench-hist-00000' },
    tags: tagRequest(ctx, { family: 'setup', operation: 'seed.orders', route: 'graphql:order', step: 'lookup' }),
  });
  if (existing.order) {
    log.info('historical orders already seeded; skipping', { existing: existing.order.number });
    return { created: 0, skipped: true, firstOrder: existing.order };
  }

  const indices = [...Array(dataset.historicalOrders).keys()];
  let created = 0;
  let firstOrder = null;
  for (const batch of chunk(indices, config.orderBatchSize)) {
    const orders = batch.map((index) => {
      const customer = refs.customers[index % refs.customers.length];
      const createdAt = new Date(Date.UTC(2025, 0, 1) + index * 3600 * 1000).toISOString();
      return {
        externalReference: `bench-hist-${pad(index)}`,
        channel: config.channel,
        createdAt,
        status: 'UNFULFILLED',
        user: { email: customer.email },
        billingAddress: syntheticAddress(index, 0),
        shippingAddress: syntheticAddress(index, 1),
        currency: config.currency,
        languageCode: 'EN',
        lines: [
          {
            variantId: variantIds[index % variantIds.length],
            quantity: 1,
            isShippingRequired: true,
            isGiftCard: false,
            createdAt,
            taxClassId: refs.taxClasses['Bench Standard'].id,
            totalPrice: { gross: '10.00', net: '10.00' },
            undiscountedTotalPrice: { gross: '10.00', net: '10.00' },
            warehouse: refs.warehouse.id,
            taxRate: '0',
          },
        ],
        deliveryMethod: {
          warehouseId: refs.warehouse.id,
        },
      };
    });

    const data = await gql(config, ctx, session, {
      query: Q.ORDER_BULK_CREATE,
      variables: { orders, stockUpdatePolicy: 'SKIP' },
      tags: tags('create'),
    });
    const payload = mutationPayload(data, 'orderBulkCreate');
    const failed = (payload.results || []).find((result) => result.errors && result.errors.length);
    if (failed) {
      throw new ExpectedNegativeError(failed.errors[0].code || 'ORDER_CREATE_FAILED', failed.errors[0].message);
    }
    if (!firstOrder) firstOrder = (payload.results || []).find((result) => result.order)?.order || null;
    created += batch.length;
    if (created % 500 === 0 || created === dataset.historicalOrders) {
      log.info('historical orders seeded', { created, total: dataset.historicalOrders });
    }
  }
  return { created, skipped: false, firstOrder };
}

function handleEntry(value, extra = {}) {
  if (value === undefined || value === null || value === '') return null;
  return { handle: String(value), ...extra };
}

function buildHandleManifest(refs, orders) {
  const product = refs.products?.[0];
  const address = refs.customers?.[0]?.addresses?.[0];
  const shipping = refs.shippingMethods?.[0];
  const single = (refs.vouchers || []).find((voucher) => voucher.singleUse) || (refs.vouchers || [])[0];
  const percent = (refs.vouchers || []).find((voucher) => voucher.code === 'BENCH-PERCENT-10');
  const order = orders?.firstOrder;
  // One customer per VU. The password is the shared fixture secret assigned by
  // fixtures/seed.sh, so only the identity (email/id) travels in the manifest.
  const customerPool = (refs.customers || [])
    .slice(0, CUSTOMER_POOL_SIZE)
    .map((customer) => ({ email: customer.email, id: customer.id }));
  return {
    version: 1,
    platform: PLATFORM,
    customerPool,
    handles: {
      // Canonical bench-product-00001 is the first logical product. Saleor's
      // product slugs are 0-based, so it is bench-product-00000 here.
      product: handleEntry(product?.id, { id: product?.id, slug: product?.slug }),
      hotProduct: handleEntry(product?.id, { id: product?.id, slug: product?.slug }),
      order: handleEntry(order?.id, { id: order?.id, number: order?.number }),
      address: handleEntry(address?.id, { id: address?.id }),
      shippingMethod: handleEntry(shipping?.id, { id: shipping?.id, name: shipping?.name }),
      coupon: handleEntry(single?.code),
      couponPercent: handleEntry(percent?.code),
    },
  };
}

function writeHandleManifest(manifest) {
  const out = process.env.BENCH_HANDLES_OUT;
  if (!out) return null;
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(out, 0o600);
  return out;
}

async function seed(ctx) {
  const config = resolveConfig(ctx);  const dataset = canonicalDataset(ctx.dataset);
  const log = makeLogger(ctx);
  const providedSession = ctx.session && ctx.session.accessToken ? ctx.session : null;
  if (!providedSession) {
    requireConfig(config, ['adminEmail', 'adminPassword'], 'seeding (SALEOR_ADMIN_EMAIL/SALEOR_ADMIN_PASSWORD)');
  }

  const session = providedSession || (await login(ctx, { user: { admin: true } }));
  const refs = {};
  refs.warehouse = await ensureWarehouse(config, ctx, session, log);
  refs.shippingZone = await ensureShippingZone(config, ctx, session, log);
  refs.channel = await ensureChannel(config, ctx, session, log, {
    warehouseId: refs.warehouse.id,
    shippingZoneId: refs.shippingZone.id,
  });
  refs.shippingZone = await ensureShippingZoneWarehouse(config, ctx, session, log, {
    shippingZoneId: refs.shippingZone.id,
    warehouseId: refs.warehouse.id,
  });
  refs.taxClasses = await ensureTaxClasses(config, ctx, session, log, refs.channel);
  refs.shippingMethods = await ensureShippingMethods(config, ctx, session, log, {
    shippingZoneId: refs.shippingZone.id,
    channelId: refs.channel.id,
    taxClassId: refs.taxClasses['Bench Standard'].id,
  });
  refs.attributes = await ensureAttributes(config, ctx, session, log);
  refs.productType = await ensureProductType(config, ctx, session, log, {
    attributes: refs.attributes,
    taxClassId: refs.taxClasses['Bench Standard'].id,
  });
  refs.categories = await ensureCategories(config, ctx, session, log, dataset);
  refs.products = await ensureProducts(config, ctx, session, log, dataset, refs);
  const availability = await ensureProductAvailability(config, ctx, session, log, refs);
  const media = await ensureMedia(config, ctx, session, log, refs.products);
  refs.customers = await ensureCustomers(config, ctx, session, log, dataset);
  refs.vouchers = await ensureVouchers(config, ctx, session, log, refs.channel.id);
  let orders = { created: 0, skipped: true };
  if (config.seedOrders) {
    orders = await ensureHistoricalOrders(config, ctx, session, log, dataset, refs);
  }

  const hash = datasetHash(dataset);
  const marker = await gql(config, ctx, session, {
    query: Q.UPDATE_METADATA,
    variables: {
      id: refs.channel.id,
      input: [
        { key: 'bench.seed.hash', value: hash },
        { key: 'bench.seed.version', value: config.saleorVersion },
        { key: 'bench.seed.at', value: new Date().toISOString() },
      ],
    },
    tags: tagRequest(ctx, { family: 'setup', operation: 'seed.marker', route: 'graphql:updateMetadata', step: 'write' }),
  });
  mutationPayload(marker, 'updateMetadata');

  log.info('seed complete', { datasetHash: hash });
  const handleManifest = buildHandleManifest(refs, orders);
  writeHandleManifest(handleManifest);
  return {
    platform: PLATFORM,
    dataset,
    datasetHash: hash,
    channel: refs.channel.slug,
    warehouse: refs.warehouse.slug,
    shippingMethods: refs.shippingMethods.length,
    products: refs.products.length,
    customers: refs.customers.length,
    vouchers: refs.vouchers.length,
    orders: orders.created,
    ordersSkipped: orders.skipped,
    media,
    availability,
    handles: handleManifest.handles,
    // Passwords for seeded customers are set by fixtures/seed.sh through the
    // Django shell: the Admin GraphQL API has no password field.
    customerPasswordAssignment: 'fixtures/seed.sh',
  };
}

/* ------------------------------------------------------------------------- */
/* Lifecycle                                                                 */
/* ------------------------------------------------------------------------- */

async function runFixtureScript(ctx, script) {
  const env = { ...process.env, ...(ctx.env || {}) };
  const scriptPath = path.join(__dirname, 'fixtures', script);
  if (!fs.existsSync(scriptPath)) throw new CapabilityGapError(script, 'fixture script is missing');
  const { stdout, stderr } = await execFileAsync('bash', [scriptPath], { env, timeout: 3600000 });
  return { script, stdout: stdout.trim(), stderr: stderr.trim() };
}

async function reset(ctx) {
  return runFixtureScript(ctx, 'reset.sh');
}

async function snapshot(ctx) {
  return runFixtureScript(ctx, 'snapshot.sh');
}

function loadCapabilities() {
  return JSON.parse(fs.readFileSync(CAPABILITIES_PATH, 'utf8'));
}

async function init(ctx) {
  const config = resolveConfig(ctx);
  // Query.channel is staff/app-only in Saleor 3.23. The harness init probe has
  // no session, so use an admin session when credentials are available; the
  // shop query still works anonymously if they are not.
  let session = ctx.session || null;
  if (!session && config.adminEmail && config.adminPassword) {
    try {
      session = await login(ctx, { user: { admin: true } });
    } catch {
      session = null;
    }
  }
  const data = await gql(config, ctx, session, {
    query: Q.SHOP,
    variables: { slug: config.channel },
    tags: tagRequest(ctx, { family: 'setup', operation: 'init', route: 'graphql:shop', step: 'probe' }),
  });
  const channel = data.channel;
  if (!channel) {
    throw new CapabilityGapError(
      'init',
      `channel "${config.channel}" does not exist; run fixtures/seed.sh first`,
      { channel: config.channel },
    );
  }
  if (!channel.isActive) {
    throw new ExpectedNegativeError('CHANNEL_INACTIVE', `channel "${config.channel}" is inactive`);
  }

  const capabilities = loadCapabilities();
  const required = ctx.requiredOperations || [];
  for (const operation of required) {
    const entry = capabilities.operations[operation];
    if (!entry || entry.status === 'na') {
      throw new CapabilityGapError(
        operation,
        entry?.reason || 'operation is not declared in capabilities.json',
      );
    }
  }

  return {
    platform: PLATFORM,
    adapterVersion: ADAPTER_VERSION,
    saleorVersion: config.saleorVersion,
    apiUrl: config.apiUrl,
    channel: {
      id: channel.id,
      slug: channel.slug,
      currency: channel.currencyCode,
      country: channel.defaultCountry?.code,
    },
    capabilities: Object.fromEntries(
      Object.entries(capabilities.operations).map(([key, value]) => [key, value.status]),
    ),
  };
}

/**
 * A login failure is retryable only when it is transient: transport/timeout,
 * throttling or a 5xx. Rejected credentials stay a single attempt so a genuine
 * auth failure is not hidden behind retries.
 */
function isRetryableLoginError(error) {
  if (!error || error.expected === true) return false;
  if (error instanceof TransportError) return true;
  if (error.code === 'RATE_LIMITED') return true;
  const status = Number(error.status ?? error.details?.status);
  return status === 408 || status === 429 || status >= 500;
}

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function loginWithRetry(run) {
  let lastError;
  for (let attempt = 1; attempt <= LOGIN_MAX_ATTEMPTS; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      lastError = error;
      if (attempt === LOGIN_MAX_ATTEMPTS || !isRetryableLoginError(error)) throw error;
      await sleepMs(LOGIN_RETRY_BASE_MS * attempt);
    }
  }
  throw lastError;
}

async function login(ctx, { user } = {}) {
  const config = resolveConfig(ctx);
  const admin = Boolean(user && (user.admin === true || user.role === 'admin'));
  const email = admin ? config.adminEmail : user?.email;
  const password = admin ? config.adminPassword : user?.password ?? config.customerPassword;
  if (!email || !password) {
    throw new ConfigurationError(
      admin
        ? 'Admin login requires SALEOR_ADMIN_EMAIL and SALEOR_ADMIN_PASSWORD'
        : 'Customer login requires user.email and a password (user.password or SALEOR_CUSTOMER_PASSWORD)',
    );
  }

  const data = await loginWithRetry(() => gql(config, ctx, null, {
    query: Q.TOKEN_CREATE,
    variables: { email, password },
    tags: tagRequest(ctx, { family: 'auth', operation: 'login', route: 'graphql:tokenCreate', step: 'request' }),
  }));
  const payload = data.tokenCreate;
  if (!payload || !payload.token || (payload.errors && payload.errors.length)) {
    const first = payload?.errors?.[0];
    throw new AuthError(first?.code || 'INVALID_CREDENTIALS', first?.message || 'Saleor rejected the credentials');
  }
  return newSession({
    kind: admin ? 'admin' : 'customer',
    email,
    userId: payload.user?.id,
    accessToken: payload.token,
    refreshToken: payload.refreshToken,
  });
}

async function logout(ctx, session) {
  const config = resolveConfig(ctx);
  if (session?.accessToken) {
    const data = await gql(config, ctx, session, {
      query: Q.TOKENS_DEACTIVATE_ALL,
      tags: tagRequest(ctx, { family: 'auth', operation: 'logout', route: 'graphql:tokensDeactivateAll', step: 'request' }),
    });
    mutationPayload(data, 'tokensDeactivateAll');
  }
  if (session) {
    session.accessToken = null;
    session.refreshToken = null;
  }
  return { ok: true };
}

async function refresh(ctx, session) {
  const config = resolveConfig(ctx);
  if (!session?.refreshToken) throw new AuthError('NO_REFRESH_TOKEN', 'Session has no refresh token');
  const token = await refreshSession(config, ctx, session);
  return { refreshed: true, expiresAt: decodeJwtExpiry(token) };
}

async function register(ctx, { email, password, redirectUrl } = {}) {
  const config = resolveConfig(ctx);
  const secret = password || config.customerPassword;
  if (!email || !secret) throw new ConfigurationError('register requires email and password');
  const data = await gql(config, ctx, null, {
    query: Q.ACCOUNT_REGISTER,
    variables: {
      input: {
        email,
        password: secret,
        channel: config.channel,
        redirectUrl: redirectUrl || 'http://localhost:8000/account-confirm',
      },
    },
    tags: tagRequest(ctx, { family: 'auth', operation: 'register', route: 'graphql:accountRegister', step: 'request' }),
  });
  const payload = mutationPayload(data, 'accountRegister');
  return { registered: true, userId: payload.user?.id, email: payload.user?.email };
}

async function forgotPassword(ctx, { email, redirectUrl } = {}) {
  const config = resolveConfig(ctx);
  if (!email) throw new ConfigurationError('forgotPassword requires email');
  const data = await gql(config, ctx, null, {
    query: Q.REQUEST_PASSWORD_RESET,
    variables: {
      email,
      redirectUrl: redirectUrl || 'http://localhost:8000/reset-password',
      channel: config.channel,
    },
    tags: tagRequest(ctx, { family: 'auth', operation: 'forgotPassword', route: 'graphql:requestPasswordReset', step: 'request' }),
  });
  mutationPayload(data, 'requestPasswordReset');
  // Saleor sends the email asynchronously through Celery. EMAIL_URL=console://
  // keeps it out of the real world; the token is not returned in-band.
  return { accepted: true, delivered: false };
}

async function catalogList(ctx, session, { cursor, first = 24 } = {}) {
  const config = resolveConfig(ctx);
  const data = await gql(config, ctx, session, {
    query: Q.PRODUCTS,
    variables: { first, after: cursor || null, channel: config.channel, search: null, slugs: null },
    tags: tagRequest(ctx, { family: 'catalog_reads', operation: 'catalogList', route: 'graphql:products', step: cursor ? 'page' : 'first' }),
  });
  const connection = data.products;
  return {
    items: connection.edges.map((edge) => edge.node),
    totalCount: connection.totalCount,
    nextCursor: connection.pageInfo.endCursor,
    hasNextPage: connection.pageInfo.hasNextPage,
  };
}

async function productDetail(ctx, session, { productId } = {}) {
  const config = resolveConfig(ctx);
  if (!productId) throw new ExpectedNegativeError('PRODUCT_ID_REQUIRED', 'productDetail requires productId');
  const data = await gql(config, ctx, session, {
    query: Q.PRODUCT,
    variables: { id: productId, channel: config.channel },
    tags: tagRequest(ctx, { family: 'catalog_reads', operation: 'productDetail', route: 'graphql:product', step: 'request' }),
  });
  if (!data.product) throw new ExpectedNegativeError('PRODUCT_NOT_FOUND', `product ${productId} not found`);
  return data.product;
}

async function search(ctx, session, { query } = {}) {
  const config = resolveConfig(ctx);
  const term = String(query || '').trim();
  const data = await gql(config, ctx, session, {
    query: Q.PRODUCTS,
    variables: { first: 24, after: null, channel: config.channel, search: term, slugs: null },
    tags: tagRequest(ctx, { family: 'catalog_reads', operation: 'search', route: 'graphql:products.search', step: 'request' }),
  });
  const connection = data.products;
  return {
    query: term,
    items: connection.edges.map((edge) => edge.node),
    totalCount: connection.totalCount,
    nextCursor: connection.pageInfo.endCursor,
  };
}

/* ------------------------------------------------------------------------- */
/* Cart and checkout                                                         */
/* ------------------------------------------------------------------------- */

async function ensureCheckout(ctx, session, config) {
  if (!session) throw new AuthError('SESSION_REQUIRED', 'Cart operations require a session');
  if (session.checkoutId) return session.checkoutId;

  const data = await gql(config, ctx, session, {
    query: Q.CHECKOUT_CREATE,
    variables: {
      input: {
        channel: config.channel,
        email: session.email,
        lines: [],
      },
    },
    tags: tagRequest(ctx, { family: 'cart', operation: 'cartAdd', route: 'graphql:checkoutCreate', step: 'create' }),
  });
  const payload = mutationPayload(data, 'checkoutCreate');
  const checkout = payload.checkout;
  if (!checkout) throw new PlatformError('CHECKOUT_NOT_CREATED', 'Saleor returned no checkout');
  session.checkoutId = checkout.id;
  session.checkoutToken = checkout.token;

  if (session.userId && !checkout.user) {
    const attach = await gql(config, ctx, session, {
      query: Q.CHECKOUT_CUSTOMER_ATTACH,
      variables: { id: checkout.id, customerId: session.userId },
      tags: tagRequest(ctx, { family: 'cart', operation: 'cartAdd', route: 'graphql:checkoutCustomerAttach', step: 'attach' }),
    });
    mutationPayload(attach, 'checkoutCustomerAttach');
  }
  return checkout.id;
}

async function resolveVariant(ctx, session, config, productId) {
  const data = await gql(config, ctx, session, {
    query: Q.PRODUCT,
    variables: { id: productId, channel: config.channel },
    tags: tagRequest(ctx, { family: 'cart', operation: 'cartAdd', route: 'graphql:product.variants', step: 'resolve' }),
  });
  const product = data.product;
  if (!product) throw new ExpectedNegativeError('PRODUCT_NOT_FOUND', `product ${productId} not found`);
  if (!product.variants || product.variants.length === 0) {
    throw new ExpectedNegativeError('NO_VARIANTS', `product ${productId} has no purchasable variants`);
  }
  // Spread traffic over variants deterministically within a session.
  const variant = product.variants[session.variantCursor % product.variants.length];
  session.variantCursor += 1;
  return { variantId: variant.id, sku: variant.sku, productName: product.name };
}

function checkoutLine(checkout, variantId) {
  return (checkout?.lines || []).find((line) => line.variant?.id === variantId) || null;
}

async function cartAdd(ctx, session, { productId, qty = 1 } = {}) {
  const config = resolveConfig(ctx);
  if (!productId) throw new ExpectedNegativeError('PRODUCT_ID_REQUIRED', 'cartAdd requires productId');
  const quantity = Math.max(1, Number(qty) || 1);
  const checkoutId = await ensureCheckout(ctx, session, config);
  const variant = await resolveVariant(ctx, session, config, productId);

  const data = await gql(config, ctx, session, {
    query: Q.CHECKOUT_LINES_ADD,
    variables: { id: checkoutId, lines: [{ variantId: variant.variantId, quantity }] },
    tags: tagRequest(ctx, { family: 'cart', operation: 'cartAdd', route: 'graphql:checkoutLinesAdd', step: 'request' }),
  });
  const payload = mutationPayload(data, 'checkoutLinesAdd');
  const line = checkoutLine(payload.checkout, variant.variantId);
  return {
    checkoutId,
    lineId: line?.id || null,
    variantId: variant.variantId,
    sku: variant.sku,
    quantity: line?.quantity ?? quantity,
    total: payload.checkout?.totalPrice?.gross?.amount,
    currency: payload.checkout?.totalPrice?.gross?.currency,
  };
}

async function cartUpdate(ctx, session, { lineId, qty } = {}) {
  const config = resolveConfig(ctx);
  if (!session?.checkoutId) throw new ExpectedNegativeError('EMPTY_CART', 'cartUpdate requires an active checkout');
  if (!lineId) throw new ExpectedNegativeError('LINE_ID_REQUIRED', 'cartUpdate requires lineId');
  const quantity = Number(qty);
  if (!Number.isFinite(quantity)) {
    throw new ExpectedNegativeError('QUANTITY_INVALID', 'cartUpdate requires a numeric qty');
  }

  if (quantity <= 0) {
    const removed = await gql(config, ctx, session, {
      query: Q.CHECKOUT_LINES_DELETE,
      variables: { id: session.checkoutId, linesIds: [lineId] },
      tags: tagRequest(ctx, { family: 'cart', operation: 'cartUpdate', route: 'graphql:checkoutLinesDelete', step: 'remove' }),
    });
    mutationPayload(removed, 'checkoutLinesDelete');
    return { checkoutId: session.checkoutId, lineId, removed: true };
  }

  const data = await gql(config, ctx, session, {
    query: Q.CHECKOUT_LINES_UPDATE,
    variables: { id: session.checkoutId, lines: [{ lineId, quantity }] },
    tags: tagRequest(ctx, { family: 'cart', operation: 'cartUpdate', route: 'graphql:checkoutLinesUpdate', step: 'request' }),
  });
  const payload = mutationPayload(data, 'checkoutLinesUpdate');
  const line = (payload.checkout?.lines || []).find((item) => item.id === lineId);
  return {
    checkoutId: session.checkoutId,
    lineId,
    quantity: line?.quantity ?? quantity,
    total: payload.checkout?.totalPrice?.gross?.amount,
  };
}

async function cartRemove(ctx, session, { lineId } = {}) {
  const config = resolveConfig(ctx);
  if (!session?.checkoutId) throw new ExpectedNegativeError('EMPTY_CART', 'cartRemove requires an active checkout');
  if (!lineId) throw new ExpectedNegativeError('LINE_ID_REQUIRED', 'cartRemove requires lineId');
  const data = await gql(config, ctx, session, {
    query: Q.CHECKOUT_LINES_DELETE,
    variables: { id: session.checkoutId, linesIds: [lineId] },
    tags: tagRequest(ctx, { family: 'cart', operation: 'cartRemove', route: 'graphql:checkoutLinesDelete', step: 'request' }),
  });
  mutationPayload(data, 'checkoutLinesDelete');
  return { checkoutId: session.checkoutId, lineId, removed: true };
}

async function couponApply(ctx, session, { code } = {}) {
  const config = resolveConfig(ctx);
  if (!session?.checkoutId) throw new ExpectedNegativeError('EMPTY_CART', 'couponApply requires an active checkout');
  if (!code) throw new ExpectedNegativeError('COUPON_CODE_REQUIRED', 'couponApply requires code');
  const data = await gql(config, ctx, session, {
    query: Q.CHECKOUT_ADD_PROMO,
    variables: { id: session.checkoutId, promoCode: code },
    tags: tagRequest(ctx, { family: 'cart', operation: 'couponApply', route: 'graphql:checkoutAddPromoCode', step: 'request' }),
  });
  const payload = mutationPayload(data, 'checkoutAddPromoCode');
  return {
    checkoutId: session.checkoutId,
    voucherCode: payload.checkout?.voucherCode || null,
    discountName: payload.checkout?.discountName || null,
    discountAmount: payload.checkout?.discount?.amount ?? 0,
    total: payload.checkout?.totalPrice?.gross?.amount,
  };
}

function toAddressInput(address) {
  const fields = {
    firstName: address.firstName,
    lastName: address.lastName,
    companyName: address.companyName,
    streetAddress1: address.streetAddress1,
    streetAddress2: address.streetAddress2,
    city: address.city,
    cityArea: address.cityArea,
    postalCode: address.postalCode,
    countryArea: address.countryArea,
    country: address.country?.code,
    phone: address.phone,
  };
  return pruneUndefined(fields);
}

/**
 * Address candidates for a checkout, in preference order.
 *
 * The handle manifest is shared across VUs and an address belongs to one
 * customer, so a customer VU never uses the manifest's addressId: it cycles
 * through its own address book. The book can contain stale/shared rows (an
 * older seed re-linked identical addresses to several users), and Saleor
 * rejects those at the address mutation with ADDRESS_NOT_FOUND, so the caller
 * tries several candidates instead of trusting the first one.
 */
async function resolveAddressCandidates(ctx, session, config, addressId) {
  const query = session.kind === 'admin' ? Q.CUSTOMER_ADDRESSES : Q.ME_ADDRESSES;
  const variables = session.kind === 'admin' ? { id: ctx.addressOwnerId } : {};
  if (session.kind === 'admin' && !ctx.addressOwnerId) {
    throw new CapabilityGapError(
      'checkout',
      'admin sessions need ctx.addressOwnerId to resolve an addressId; customer sessions use me.addresses',
    );
  }
  const data = await gql(config, ctx, session, {
    query,
    variables,
    tags: tagRequest(ctx, { family: 'checkout', operation: 'checkout', route: 'graphql:addresses', step: 'resolve' }),
  });
  const addresses = (session.kind === 'admin' ? data.user : data.me)?.addresses || [];
  if (!addresses.length) throw new ExpectedNegativeError('NO_ADDRESS', 'customer has no address; seed addresses first');
  if (addressId && session.kind === 'admin') {
    const match = addresses.find((address) => address.id === addressId);
    if (!match) throw new ExpectedNegativeError('ADDRESS_NOT_FOUND', `address ${addressId} not found for customer`);
    return [toAddressInput(match)];
  }
  const start = session.addressCursor++ % addresses.length;
  const ordered = [...addresses.slice(start), ...addresses.slice(0, start)];
  return ordered.map(toAddressInput);
}

function pickShippingMethod(methods, selector) {
  if (!methods || methods.length === 0) {
    throw new ExpectedNegativeError('NO_SHIPPING_METHOD', 'checkout has no shipping methods');
  }
  if (selector === undefined || selector === null || selector === '') return methods[0];
  const byId = methods.find((method) => method.id === selector);
  if (byId) return byId;
  const text = String(selector);
  const byName = methods.find((method) => method.name.toLowerCase() === text.toLowerCase());
  if (byName) return byName;
  const index = Number(text);
  if (Number.isInteger(index) && methods[index]) return methods[index];
  // The handle manifest is shared across VUs and resets, so its shipping
  // method id can be stale. Any real method still exercises the checkout
  // path; only an empty method list is a genuine failure.
  return methods[0];
}

async function checkout(ctx, session, { addressId, shippingMethod } = {}) {
  const config = resolveConfig(ctx);
  if (!session?.checkoutId) throw new ExpectedNegativeError('EMPTY_CHECKOUT', 'checkout requires an active checkout (cart)');
  const checkoutId = session.checkoutId;
  const candidates = await resolveAddressCandidates(ctx, session, config, addressId);

  if (session.email) {
    const emailUpdate = await gql(config, ctx, session, {
      query: Q.CHECKOUT_EMAIL_UPDATE,
      variables: { id: checkoutId, email: session.email },
      tags: tagRequest(ctx, { family: 'checkout', operation: 'checkout', route: 'graphql:checkoutEmailUpdate', step: 'email' }),
    });
    mutationPayload(emailUpdate, 'checkoutEmailUpdate');
  }

  let address = null;
  let addressError = null;
  for (const candidate of candidates.slice(0, 8)) {
    try {
      const shippingAddress = await gql(config, ctx, session, {
        query: Q.CHECKOUT_SHIPPING_ADDRESS,
        variables: { id: checkoutId, address: candidate },
        tags: tagRequest(ctx, { family: 'checkout', operation: 'checkout', route: 'graphql:checkoutShippingAddressUpdate', step: 'shippingAddress' }),
      });
      mutationPayload(shippingAddress, 'checkoutShippingAddressUpdate');
      address = candidate;
      break;
    } catch (error) {
      if (error.code !== 'ADDRESS_NOT_FOUND') throw error;
      addressError = error;
    }
  }
  if (!address) throw addressError || new ExpectedNegativeError('NO_ADDRESS', 'no usable customer address');

  const billingAddress = await gql(config, ctx, session, {
    query: Q.CHECKOUT_BILLING_ADDRESS,
    variables: { id: checkoutId, address },
    tags: tagRequest(ctx, { family: 'checkout', operation: 'checkout', route: 'graphql:checkoutBillingAddressUpdate', step: 'billingAddress' }),
  });
  mutationPayload(billingAddress, 'checkoutBillingAddressUpdate');

  const methodsData = await gql(config, ctx, session, {
    query: Q.CHECKOUT_SHIPPING_METHODS,
    variables: { id: checkoutId },
    tags: tagRequest(ctx, { family: 'checkout', operation: 'checkout', route: 'graphql:checkout.shippingMethods', step: 'shippingMethods' }),
  });
  const method = pickShippingMethod(methodsData.checkout?.shippingMethods, shippingMethod);

  const delivery = await gql(config, ctx, session, {
    query: Q.CHECKOUT_DELIVERY_UPDATE,
    variables: { id: checkoutId, deliveryMethodId: method.id },
    tags: tagRequest(ctx, { family: 'checkout', operation: 'checkout', route: 'graphql:checkoutDeliveryMethodUpdate', step: 'delivery' }),
  });
  mutationPayload(delivery, 'checkoutDeliveryMethodUpdate');

  const completed = await gql(config, ctx, session, {
    query: Q.CHECKOUT_COMPLETE,
    variables: { id: checkoutId },
    tags: tagRequest(ctx, { family: 'checkout', operation: 'checkout', route: 'graphql:checkoutComplete', step: 'complete' }),
  });
  const payload = mutationPayload(completed, 'checkoutComplete');
  if (!payload.order) {
    throw new ExpectedNegativeError('ORDER_NOT_CREATED', 'checkout completed without creating an order');
  }
  session.checkoutId = null;
  session.checkoutToken = null;
  return {
    checkoutId,
    orderId: payload.order.id,
    orderNumber: payload.order.number,
    total: payload.order.total?.gross?.amount,
    currency: payload.order.total?.gross?.currency,
    shippingMethod: method.name,
  };
}

const adminSessionCache = new WeakMap();

async function adminSessionFor(ctx) {
  if (ctx.adminSession?.accessToken) return ctx.adminSession;
  const cached = adminSessionCache.get(ctx);
  if (cached) return cached;
  const session = await login(ctx, { user: { admin: true } });
  adminSessionCache.set(ctx, session);
  return session;
}

async function pay(ctx, session, { orderId } = {}) {
  const config = resolveConfig(ctx);
  if (!orderId) throw new ExpectedNegativeError('ORDER_ID_REQUIRED', 'pay requires orderId');
  const admin = await adminSessionFor(ctx);
  const orderData = await gql(config, ctx, admin, {
    query: Q.ORDER_TRANSACTIONS,
    variables: { id: orderId },
    tags: tagRequest(ctx, { family: 'checkout', operation: 'pay', route: 'graphql:order.transactions', step: 'read' }),
  });
  const order = orderData.order;
  if (!order) throw new ExpectedNegativeError('ORDER_NOT_FOUND', `order ${orderId} not found`);
  const pspReference = `bench-fake-order-${order.number}`;

  // Replay guard at the fake provider level. Saleor core has no idempotency key
  // for transactionCreate; a real payment app owns this. Concurrent calls can
  // still race, which is exactly what the duplicate-capture invariant measures.
  const existing = (order.transactions || []).find((transaction) => transaction.pspReference === pspReference);
  if (existing) {
    return {
      orderId,
      intent: true,
      transactionId: existing.id,
      pspReference,
      amount: Number(existing.chargedAmount?.amount || 0),
      currency: existing.chargedAmount?.currency,
      captured: true,
      verified: true,
      replayed: true,
    };
  }

  const amount = order.total?.gross?.amount;
  const currency = order.total?.gross?.currency;
  const data = await gql(config, ctx, admin, {
    query: Q.TRANSACTION_CREATE,
    variables: {
      id: orderId,
      transaction: {
        name: 'Bench Fake Provider',
        pspReference,
        amountCharged: { amount, currency },
        availableActions: [],
      },
      transactionEvent: { pspReference, message: 'fake capture by commerce-bench' },
    },
    tags: tagRequest(ctx, { family: 'checkout', operation: 'pay', route: 'graphql:transactionCreate', step: 'capture' }),
  });
  const payload = mutationPayload(data, 'transactionCreate');

  // Verify the capture by reading the order's transactions back.
  const afterData = await gql(config, ctx, admin, {
    query: Q.ORDER_TRANSACTIONS,
    variables: { id: orderId },
    tags: tagRequest(ctx, { family: 'checkout', operation: 'pay', route: 'graphql:order.transactions', step: 'verify' }),
  });
  const after = (afterData.order?.transactions || []).find((transaction) => transaction.pspReference === pspReference);

  return {
    orderId,
    intent: true,
    transactionId: payload.transaction?.id,
    pspReference,
    amount: Number(payload.transaction?.chargedAmount?.amount || amount),
    currency: payload.transaction?.chargedAmount?.currency || currency,
    captured: true,
    verified: Boolean(after),
    replayed: false,
  };
}

async function orderRead(ctx, session, { orderId } = {}) {
  const config = resolveConfig(ctx);
  if (!orderId) throw new ExpectedNegativeError('ORDER_ID_REQUIRED', 'orderRead requires orderId');
  const data = await gql(config, ctx, session, {
    query: Q.ORDER,
    variables: { id: orderId },
    tags: tagRequest(ctx, { family: 'checkout', operation: 'orderRead', route: 'graphql:order', step: 'request' }),
  });
  if (!data.order) throw new ExpectedNegativeError('ORDER_NOT_FOUND', `order ${orderId} not found`);
  return data.order;
}

/* ------------------------------------------------------------------------- */
/* Admin operations                                                          */
/* ------------------------------------------------------------------------- */

async function fetchConnection(ctx, session, config, { query, key, variables, tags }) {
  const data = await gql(config, ctx, session, { query, variables, tags });
  const connection = data[key];
  if (!connection) throw new PlatformError('EMPTY_CONNECTION', `Saleor returned no ${key} connection`);
  return {
    items: connection.edges.map((edge) => edge.node),
    pageInfo: connection.pageInfo,
    totalCount: connection.totalCount,
  };
}

async function adminRead(ctx, session, { resource, cursor, first = 50 } = {}) {
  const config = resolveConfig(ctx);
  if (!resource) throw new ExpectedNegativeError('RESOURCE_REQUIRED', 'adminRead requires a resource');
  // Admin reads are staff-only; the harness session is a customer (or empty).
  session = await adminSessionFor(ctx);
  const tags = (route, step) =>
    tagRequest(ctx, { family: 'admin', operation: 'adminRead', route, step });
  const after = cursor || null;

  switch (resource) {
    case 'products': {
      const page = await fetchConnection(ctx, session, config, {
        query: Q.PRODUCTS,
        key: 'products',
        variables: { first, after, channel: config.channel, search: null, slugs: null },
        tags: tags('graphql:admin.products', after ? 'page' : 'first'),
      });
      return { resource, ...page, nextCursor: page.pageInfo.endCursor, hasNextPage: page.pageInfo.hasNextPage };
    }
    case 'orders': {
      const page = await fetchConnection(ctx, session, config, {
        query: Q.ORDER_LIST,
        key: 'orders',
        variables: { first, after },
        tags: tags('graphql:admin.orders', after ? 'page' : 'first'),
      });
      return { resource, ...page, nextCursor: page.pageInfo.endCursor, hasNextPage: page.pageInfo.hasNextPage };
    }
    case 'customers': {
      const page = await fetchConnection(ctx, session, config, {
        query: Q.CUSTOMERS,
        key: 'customers',
        variables: { first, after, search: null },
        tags: tags('graphql:admin.customers', after ? 'page' : 'first'),
      });
      return { resource, ...page, nextCursor: page.pageInfo.endCursor, hasNextPage: page.pageInfo.hasNextPage };
    }
    case 'vouchers': {
      const page = await fetchConnection(ctx, session, config, {
        query: Q.VOUCHERS,
        key: 'vouchers',
        variables: { first, after },
        tags: tags('graphql:admin.vouchers', after ? 'page' : 'first'),
      });
      return { resource, ...page, nextCursor: page.pageInfo.endCursor, hasNextPage: page.pageInfo.hasNextPage };
    }
    case 'checkouts': {
      const page = await fetchConnection(ctx, session, config, {
        query: Q.CHECKOUT_LIST,
        key: 'checkouts',
        variables: { first, after },
        tags: tags('graphql:admin.checkouts', after ? 'page' : 'first'),
      });
      return { resource, ...page, nextCursor: page.pageInfo.endCursor, hasNextPage: page.pageInfo.hasNextPage };
    }
    case 'channels': {
      const data = await gql(config, ctx, session, {
        query: Q.CHANNELS,
        tags: tags('graphql:admin.channels', 'request'),
      });
      return { resource, items: data.channels, hasNextPage: false };
    }
    case 'warehouses': {
      const page = await fetchConnection(ctx, session, config, {
        query: Q.WAREHOUSES,
        key: 'warehouses',
        variables: { first },
        tags: tags('graphql:admin.warehouses', 'request'),
      });
      return { resource, ...page, hasNextPage: false };
    }
    case 'shippingZones': {
      const page = await fetchConnection(ctx, session, config, {
        query: Q.SHIPPING_ZONES,
        key: 'shippingZones',
        variables: { first },
        tags: tags('graphql:admin.shippingZones', 'request'),
      });
      return { resource, ...page, hasNextPage: false };
    }
    case 'productTypes': {
      const page = await fetchConnection(ctx, session, config, {
        query: Q.PRODUCT_TYPES,
        key: 'productTypes',
        variables: { first },
        tags: tags('graphql:admin.productTypes', 'request'),
      });
      return { resource, ...page, hasNextPage: false };
    }
    default:
      throw new CapabilityGapError('adminRead', `unknown admin resource "${resource}"`, { resource });
  }
}

async function adminMutate(ctx, session, { action, targetId, input } = {}) {
  const config = resolveConfig(ctx);
  if (!action) throw new ExpectedNegativeError('ACTION_REQUIRED', 'adminMutate requires an action');
  // Admin mutations are staff-only; the harness session is a customer (or empty).
  session = await adminSessionFor(ctx);
  const tags = (route, step) =>
    tagRequest(ctx, { family: 'admin', operation: 'adminMutate', route, step });
  const stamp = crypto.randomBytes(4).toString('hex');

  switch (action) {
    case 'product.update': {
      if (!targetId) throw new ExpectedNegativeError('TARGET_REQUIRED', 'product.update requires targetId');
      const data = await gql(config, ctx, session, {
        query: Q.PRODUCT_UPDATE,
        variables: { id: targetId, input: input || { name: `Bench Product ${stamp}` } },
        tags: tags('graphql:productUpdate', 'mutate'),
      });
      const payload = mutationPayload(data, 'productUpdate');
      return { action, product: payload.product };
    }
    case 'product.delete': {
      if (!targetId) throw new ExpectedNegativeError('TARGET_REQUIRED', 'product.delete requires targetId');
      const data = await gql(config, ctx, session, {
        query: Q.PRODUCT_DELETE,
        variables: { id: targetId },
        tags: tags('graphql:productDelete', 'mutate'),
      });
      const payload = mutationPayload(data, 'productDelete');
      return { action, productId: payload.product?.id };
    }
    case 'variant.update': {
      if (!targetId) throw new ExpectedNegativeError('TARGET_REQUIRED', 'variant.update requires targetId');
      const data = await gql(config, ctx, session, {
        query: Q.VARIANT_UPDATE,
        variables: { id: targetId, input: input || { sku: `BENCH-MUT-${stamp}` } },
        tags: tags('graphql:productVariantUpdate', 'mutate'),
      });
      const payload = mutationPayload(data, 'productVariantUpdate');
      return { action, variant: payload.productVariant };
    }
    case 'order.confirm': {
      if (!targetId) throw new ExpectedNegativeError('TARGET_REQUIRED', 'order.confirm requires targetId');
      const data = await gql(config, ctx, session, {
        query: Q.ORDER_CONFIRM,
        variables: { id: targetId },
        tags: tags('graphql:orderConfirm', 'mutate'),
      });
      return { action, order: mutationPayload(data, 'orderConfirm').order };
    }
    case 'order.cancel': {
      if (!targetId) throw new ExpectedNegativeError('TARGET_REQUIRED', 'order.cancel requires targetId');
      const data = await gql(config, ctx, session, {
        query: Q.ORDER_CANCEL,
        variables: { id: targetId },
        tags: tags('graphql:orderCancel', 'mutate'),
      });
      return { action, order: mutationPayload(data, 'orderCancel').order };
    }
    case 'order.markPaid': {
      if (!targetId) throw new ExpectedNegativeError('TARGET_REQUIRED', 'order.markPaid requires targetId');
      const data = await gql(config, ctx, session, {
        query: Q.ORDER_MARK_PAID,
        variables: { id: targetId },
        tags: tags('graphql:orderMarkAsPaid', 'mutate'),
      });
      return { action, order: mutationPayload(data, 'orderMarkAsPaid').order };
    }
    case 'stock.update': {
      if (!targetId) throw new ExpectedNegativeError('TARGET_REQUIRED', 'stock.update requires targetId (variant id)');
      let warehouseId = input?.warehouseId;
      if (!warehouseId) {
        const page = await fetchConnection(ctx, session, config, {
          query: Q.WAREHOUSES,
          key: 'warehouses',
          variables: { first: 1 },
          tags: tags('graphql:warehouses', 'resolve'),
        });
        warehouseId = page.items[0]?.id;
      }
      if (!warehouseId) throw new ExpectedNegativeError('WAREHOUSE_NOT_FOUND', 'no warehouse available for stock.update');
      const quantity = Number(input?.quantity ?? 100000);
      const data = await gql(config, ctx, session, {
        query: Q.STOCK_BULK_UPDATE,
        variables: { stocks: [{ variantId: targetId, warehouseId, quantity }] },
        tags: tags('graphql:stockBulkUpdate', 'mutate'),
      });
      const payload = mutationPayload(data, 'stockBulkUpdate');
      return { action, count: payload.count };
    }
    case 'voucher.create': {
      const code = `BENCH-MUT-${stamp.toUpperCase()}`;
      const data = await gql(config, ctx, session, {
        query: Q.VOUCHER_CREATE,
        variables: {
          input: {
            type: 'ENTIRE_ORDER',
            addCodes: [code],
            startDate: new Date(Date.now() - 60000).toISOString(),
            discountValueType: 'FIXED',
            ...(input || {}),
          },
        },
        tags: tags('graphql:voucherCreate', 'mutate'),
      });
      const payload = mutationPayload(data, 'voucherCreate');
      return { action, voucher: payload.voucher, code };
    }
    case 'customer.update': {
      if (!targetId) throw new ExpectedNegativeError('TARGET_REQUIRED', 'customer.update requires targetId');
      const data = await gql(config, ctx, session, {
        query: Q.CUSTOMER_UPDATE,
        variables: { id: targetId, input: input || { firstName: `Bench ${stamp}` } },
        tags: tags('graphql:customerUpdate', 'mutate'),
      });
      const payload = mutationPayload(data, 'customerUpdate');
      return { action, customer: payload.user };
    }
    case 'channel.metadata': {
      if (!targetId) throw new ExpectedNegativeError('TARGET_REQUIRED', 'channel.metadata requires targetId');
      const data = await gql(config, ctx, session, {
        query: Q.UPDATE_METADATA,
        variables: { id: targetId, input: [{ key: 'bench.admin.mutate', value: stamp }] },
        tags: tags('graphql:updateMetadata', 'mutate'),
      });
      mutationPayload(data, 'updateMetadata');
      return { action, channelId: targetId, value: stamp };
    }
    default:
      throw new CapabilityGapError('adminMutate', `unknown admin action "${action}"`, { action });
  }
}

/* ------------------------------------------------------------------------- */
/* Invariants                                                                */
/* ------------------------------------------------------------------------- */

function psqlEnv(databaseUrl) {
  const url = new URL(databaseUrl);
  const env = {
    PGHOST: url.hostname,
    PGPORT: url.port || '5432',
    PGUSER: decodeURIComponent(url.username),
    PGDATABASE: decodeURIComponent(url.pathname.replace(/^\//, '')),
    PGCONNECT_TIMEOUT: '10',
  };
  if (url.password) env.PGPASSWORD = decodeURIComponent(url.password);
  const sslmode = url.searchParams.get('sslmode');
  if (sslmode) env.PGSSLMODE = sslmode;
  return env;
}

function parseInvariantRows(stdout) {
  const result = {};
  for (const rawLine of String(stdout).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('--') || line.startsWith('metric|')) continue;
    const [metric, value] = line.split('|');
    if (!metric) continue;
    const number = Number(value);
    result[metric.trim()] = Number.isFinite(number) ? number : 0;
  }
  return result;
}

async function invariants(ctx) {
  const config = resolveConfig(ctx);
  requireConfig(config, ['databaseUrl'], 'invariants (SALEOR_DATABASE_URL)');
  const tags = tagRequest(ctx, {
    family: 'setup',
    operation: 'invariants',
    route: 'sql:invariants',
    step: 'query',
  });

  let stdout;
  if (typeof ctx.sql === 'function') {
    const rows = await ctx.sql(fs.readFileSync(INVARIANTS_SQL_PATH, 'utf8'), tags);
    stdout = Array.isArray(rows)
      ? rows.map((row) => (typeof row === 'string' ? row : `${row.metric}|${row.value}`)).join('\n')
      : String(rows);
  } else {
    try {
      ({ stdout } = await execFileAsync(
        'psql',
        ['-X', '-q', '-A', '-t', '-F', '|', '-v', 'ON_ERROR_STOP=1', '-f', INVARIANTS_SQL_PATH],
        { env: { ...process.env, ...psqlEnv(config.databaseUrl) } },
      ));
    } catch (error) {
      throw new PlatformError('SQL_PROBE_FAILED', `invariants SQL failed: ${error.stderr || error.message}`, {
        tags,
        exitCode: error.code,
      });
    }
  }

  const counters = parseInvariantRows(stdout);
  return {
    negative_stock: counters.negative_stock || 0,
    oversold_orders: counters.oversold_orders || 0,
    duplicate_captures: counters.duplicate_captures || 0,
    coupon_reuse: counters.coupon_reuse || 0,
    deadlocks: counters.deadlocks || 0,
  };
}


/* ------------------------------------------------------------------------- */
/* CLI                                                                       */
/* ------------------------------------------------------------------------- */

async function main(argv) {
  const command = argv[2] || 'help';
  const ctx = { env: process.env, config: {}, logger: console };
  switch (command) {
    case 'seed': {
      const result = await seed(ctx);
      console.log(JSON.stringify(result, null, 2));
      break;
    }
    case 'invariants': {
      const result = await invariants(ctx);
      console.log(JSON.stringify(result, null, 2));
      break;
    }
    case 'ping': {
      const result = await init(ctx);
      console.log(JSON.stringify(result, null, 2));
      break;
    }
    case 'capabilities': {
      console.log(JSON.stringify(loadCapabilities(), null, 2));
      break;
    }
    case 'reset': {
      const result = await reset(ctx);
      console.log(JSON.stringify(result, null, 2));
      break;
    }
    case 'snapshot': {
      const result = await snapshot(ctx);
      console.log(JSON.stringify(result, null, 2));
      break;
    }
    case 'help':
    default:
      console.log('usage: node adapter.js <seed|invariants|ping|capabilities|reset|snapshot>');
      if (command !== 'help') process.exitCode = 2;
  }
}

const operations = {
  init,
  seed,
  reset,
  login,
  logout,
  catalogList,
  productDetail,
  search,
  cartAdd,
  cartUpdate,
  cartRemove,
  couponApply,
  checkout,
  pay,
  orderRead,
  adminRead,
  adminMutate,
  invariants,
};

module.exports = {
  platform: PLATFORM,
  adapterVersion: ADAPTER_VERSION,
  contractVersion: CONTRACT_VERSION,
  saleorVersion: DEFAULT_SALEOR_VERSION,
  operations,
  ...operations,
  register,
  forgotPassword,
  refresh,
  snapshot,
  loadCapabilities,
  resolveConfig,
  errors: {
    BenchAdapterError,
    ConfigurationError,
    CapabilityGapError,
    PlatformError,
    ExpectedNegativeError,
    AuthError,
    TransportError,
  },
};

if (require.main === module) {
  main(process.argv)
    .then(() => {
      // Flush keep-alive sockets so short CLI runs exit promptly.
      httpAgent.destroy();
      httpsAgent.destroy();
    })
    .catch((error) => {
      const safe = error instanceof BenchAdapterError ? error.toJSON() : { name: error.name, message: error.message };
      console.error(JSON.stringify(safe, null, 2));
      httpAgent.destroy();
      httpsAgent.destroy();
      process.exit(1);
    });
}

