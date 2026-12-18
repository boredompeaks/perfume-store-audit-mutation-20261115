/**
 * Deterministic fuzz payload library.
 *
 * Cases cover malformed JSON/content types, boundary and unicode values,
 * injection classes, wrong methods and bad auth/tokens. They are safe by
 * construction: bounded bodies, never a valid credential, never a payment,
 * email, carrier or webhook endpoint. A fuzz request may mutate data only if a
 * platform incorrectly accepts an unauthenticated request; the route filter
 * additionally excludes obvious side-effect routes.
 *
 * The library is seeded: the same seed produces the same ordered plan.
 */

import { hashString, hashUnit, mulberry32 } from './rng.js';
import { weightedPick } from './matrix.js';

export const FUZZ_OPERATIONS = Object.freeze(['malformed', 'wrongMethod', 'boundary', 'injectionClasses']);
export const DEFAULT_FUZZ_SEED = 20261217;
export const DEFAULT_MAX_BODY_BYTES = 8192;

const GENERIC_ROUTES = Object.freeze([{ method: 'GET', path: '/', safe: true }]);

const SIDE_EFFECT_ROUTE = /(pay|payment|capture|refund|webhook|email|mail|checkout|complete|place|create|delete|update|coupon|ship|carrier|transfer)/i;

function truncateBody(body, maxBytes) {
  if (typeof body !== 'string') return body;
  if (body.length <= maxBytes) return body;
  return body.slice(0, Math.max(0, maxBytes));
}

function jsonCase(id, title, value, extra = {}) {
  return {
    id,
    class: extra.class || 'malformed',
    operation: extra.operation || 'malformed',
    title,
    method: extra.method || 'POST',
    path: extra.path || '/',
    headers: { 'content-type': 'application/json', ...(extra.headers || {}) },
    body: typeof value === 'string' ? value : JSON.stringify(value),
    expected: extra.expected || { any4xx: true, never2xx: true },
  };
}

function rawCase(id, title, { method = 'POST', path = '/', headers = {}, body = null, operation, class: klass }) {
  return {
    id,
    class: klass,
    operation,
    title,
    method,
    path,
    headers,
    body,
    expected: { any4xx: true, never2xx: true },
  };
}

function malformedCases() {
  const cases = [];
  const bodies = [
    ['open-object', '{'],
    ['open-array', '[1,2,'],
    ['trailing-comma', '{"a":1,}'],
    ['missing-value', '{"a":}'],
    ['nan', 'NaN'],
    ['undefined', 'undefined'],
    ['two-documents', '{"a":1}{"b":2}'],
    ['leading-zero-number', '{"n":01}'],
    ['plus-number', '{"n":+1}'],
    ['unterminated-string', '{"a":"unterminated}'],
    ['control-char', '{"a":"line\nbreak"}'],
    ['bare-key', '{a:1}'],
    ['single-quotes', "{'a':1}"],
    ['json-with-bom', '\uFEFF{"a":1}'],
    ['huge-exponent', '{"n":1e999999}'],
    ['lone-surrogate', '{"s":"\\ud800"}'],
    ['deep-array', `${'['.repeat(64)}${']'.repeat(64)}`],
    ['deep-object', `${'{"a":'.repeat(48)}0${'}'.repeat(48)}`],
    ['duplicate-keys', '{"a":1,"a":2,"a":3}'],
    ['wrong-shape-array', '[{"id":1}]'],
    ['wrong-shape-scalar', '"expected object"'],
    ['null-document', 'null'],
  ];
  for (const [name, body] of bodies) {
    cases.push(jsonCase(`malformed:${name}`, `malformed JSON (${name})`, body));
  }
  return cases;
}

function contentTypeCases() {
  const valid = '{"a":1}';
  return [
    rawCase('content-type:xml', 'JSON body labelled XML', { headers: { 'content-type': 'application/xml' }, body: valid, class: 'content_type', operation: 'malformed' }),
    rawCase('content-type:text', 'JSON body labelled text/plain', { headers: { 'content-type': 'text/plain' }, body: valid, class: 'content_type', operation: 'malformed' }),
    rawCase('content-type:form', 'JSON body labelled form', { headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: valid, class: 'content_type', operation: 'malformed' }),
    rawCase('content-type:multipart', 'multipart without boundary', { headers: { 'content-type': 'multipart/form-data' }, body: valid, class: 'content_type', operation: 'malformed' }),
    rawCase('content-type:missing', 'JSON body with no content type', { headers: {}, body: valid, class: 'content_type', operation: 'malformed' }),
    rawCase('content-type:charset', 'Conflicting charset', { headers: { 'content-type': 'application/json; charset=utf-16' }, body: valid, class: 'content_type', operation: 'malformed' }),
    rawCase('content-type:duplicate', 'Duplicate content type', { headers: { 'content-type': 'application/json', 'Content-Type': 'text/plain' }, body: valid, class: 'content_type', operation: 'malformed' }),
    rawCase('content-type:patch', 'JSON patch media type', { headers: { 'content-type': 'application/json-patch+json' }, body: '[{"op":"replace","path":"/a","value":1}]', class: 'content_type', operation: 'malformed' }),
  ];
}

function boundaryCases(maxBodyBytes) {
  const long = 'a'.repeat(Math.max(16, Math.min(maxBodyBytes, 4096)));
  const cases = [
    jsonCase('boundary:empty-body', 'empty body with JSON content type', '', { class: 'boundary', operation: 'boundary' }),
    jsonCase('boundary:empty-object', 'empty object', {}, { class: 'boundary', operation: 'boundary' }),
    jsonCase('boundary:empty-array', 'empty array', [], { class: 'boundary', operation: 'boundary' }),
    jsonCase('boundary:long-string', 'long string field', { note: long }, { class: 'boundary', operation: 'boundary' }),
    jsonCase('boundary:max-int', 'max safe integer', { id: Number.MAX_SAFE_INTEGER, qty: Number.MAX_SAFE_INTEGER }, { class: 'boundary', operation: 'boundary' }),
    jsonCase('boundary:negative-qty', 'negative quantity', { productId: 1, qty: -1 }, { class: 'boundary', operation: 'boundary' }),
    jsonCase('boundary:zero-qty', 'zero quantity', { productId: 1, qty: 0 }, { class: 'boundary', operation: 'boundary' }),
    jsonCase('boundary:float-qty', 'fractional quantity', { productId: 1, qty: 1.5 }, { class: 'boundary', operation: 'boundary' }),
    jsonCase('boundary:unicode-emoji', 'emoji + combining marks', { query: '👩🏽‍💻 café e\u0301' }, { class: 'boundary', operation: 'boundary' }),
    jsonCase('boundary:unicode-rtl', 'RTL text', { query: 'مرحبا بالعالم' }, { class: 'boundary', operation: 'boundary' }),
    jsonCase('boundary:unicode-cjk', 'CJK text', { query: '商品を検索' }, { class: 'boundary', operation: 'boundary' }),
    jsonCase('boundary:nul', 'NUL in a string', { query: 'before\u0000after' }, { class: 'boundary', operation: 'boundary' }),
    jsonCase('boundary:control', 'control characters', { query: '\u0001\u0002\u0007\u001b[31m' }, { class: 'boundary', operation: 'boundary' }),
    jsonCase('boundary:unknown-fields', 'many unknown fields', Object.fromEntries(Array.from({ length: 50 }, (_, index) => [`unknown_${index}`, index])), { class: 'boundary', operation: 'boundary' }),
    jsonCase('boundary:header-unicode', 'unicode header value', { a: 1 }, { class: 'boundary', operation: 'boundary', headers: { 'x-bench-probe': '日本語 🚀' } }),
  ];
  return cases;
}

function injectionCases() {
  const payloads = [
    ['sql-quote', "' OR '1'='1"],
    ['sql-comment', "1; DROP TABLE users--"],
    ['sql-union', "' UNION SELECT NULL,NULL--"],
    ['graphql', '") { __schema { types { name } } } #'],
    ['template-brace', '{{7*7}}'],
    ['template-dollar', '${7*7}'],
    ['shell-substitution', '$(id)'],
    ['shell-backtick', '`id`'],
    ['shell-chain', '; cat /etc/passwd;'],
    ['path-traversal', '../../../../etc/passwd'],
    ['path-traversal-encoded', '..%2f..%2fetc%2fpasswd'],
    ['xss-script', '<script>alert(1)</script>'],
    ['xss-attribute', '"><img src=x onerror=alert(1)>'],
    ['nosql-ne', '{"$ne": null}'],
    ['nosql-gt', '{"$gt": ""}'],
    ['ldap', '*)(uid=*))(|(uid=*'],
    ['header-injection', 'value\r\nX-Injected: 1'],
    ['prototype-pollution', '__proto__[polluted]=1'],
    ['log-injection', '%0aINFO fake log line'],
    ['format-string', '%s%s%s%n'],
  ];
  return payloads.map(([name, payload]) => ({
    ...jsonCase(`injection:${name}`, `injection payload (${name})`, { query: payload, code: payload, note: payload }, {
      class: 'injection',
      operation: 'injectionClasses',
    }),
    payload,
  }));
}

function wrongMethodCases() {
  const methods = ['PUT', 'PATCH', 'DELETE', 'OPTIONS', 'TRACE', 'HEAD'];
  return methods.map((method) => rawCase(`wrong-method:${method}`, `${method} on a read route`, {
    method,
    path: '/',
    headers: {},
    body: method === 'PUT' || method === 'PATCH' ? '{"a":1}' : null,
    class: 'wrong_method',
    operation: 'wrongMethod',
  }));
}

function badAuthCases() {
  const expiredPayload = BufferLike.base64url(JSON.stringify({ sub: 'bench', exp: 1, iat: 1, alg: 'none' }));
  const noneJwt = `eyJhbGciOiJub25lIiwidHlwIjoiSldUIn0.${expiredPayload}.`;
  const invalidJwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJiZW5jaCJ9.not-a-signature';
  const specs = [
    ['missing', {}],
    ['bearer-invalid', { authorization: 'Bearer invalid' }],
    ['bearer-empty', { authorization: 'Bearer ' }],
    ['bearer-null', { authorization: 'Bearer null' }],
    ['jwt-none', { authorization: `Bearer ${noneJwt}` }],
    ['jwt-expired', { authorization: `Bearer ${invalidJwt}` }],
    ['jwt-huge', { authorization: `Bearer ${'a'.repeat(4096)}` }],
    ['basic-invalid', { authorization: 'Basic !!!not-base64!!!' }],
    ['api-key', { 'x-api-key': 'invalid' }],
    ['cookie', { cookie: 'session=invalid; bench=1' }],
    ['header-injection', { authorization: 'Bearer token\r\nX-Injected: 1' }],
  ];
  return specs.map(([name, headers]) => rawCase(`bad-auth:${name}`, `bad auth (${name})`, {
    method: 'GET',
    path: '/',
    headers,
    body: null,
    class: 'bad_auth',
    operation: 'boundary',
  }));
}

/** Portable base64url for the synthetic JWT payload (no real signature). */
const BufferLike = {
  base64url(text) {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const bytes = [];
    for (const char of String(text)) {
      const code = char.codePointAt(0);
      if (code < 0x80) bytes.push(code);
      else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
      else bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    }
    let out = '';
    for (let index = 0; index < bytes.length; index += 3) {
      const a = bytes[index];
      const b = bytes[index + 1];
      const c = bytes[index + 2];
      out += alphabet[a >> 2];
      out += alphabet[((a & 3) << 4) | ((b ?? 0) >> 4)];
      if (b === undefined) break;
      out += alphabet[((b & 15) << 2) | ((c ?? 0) >> 6)];
      if (c === undefined) break;
      out += alphabet[c & 63];
    }
    return out;
  },
};

/** Every raw case, bounded and in a fixed catalog order. */
export function createFuzzCatalog({ maxBodyBytes = DEFAULT_MAX_BODY_BYTES } = {}) {
  return [
    ...malformedCases(),
    ...contentTypeCases(),
    ...boundaryCases(maxBodyBytes),
    ...injectionCases(),
    ...wrongMethodCases(),
    ...badAuthCases(),
  ].map((entry) => ({ ...entry, body: truncateBody(entry.body, maxBodyBytes) }));
}

/** Collect route hints from any capability manifest shape. */
export function routesFromCapabilities(capabilities = {}) {
  const routes = [];
  const push = (method, path, note) => {
    if (!path || !String(path).startsWith('/')) return;
    const normalized = {
      method: String(method || 'GET').toUpperCase(),
      path: String(path).replace(/\{[^}]+\}/g, '1').replace(/:[A-Za-z_][A-Za-z0-9_]*/g, '1'),
      note: note || null,
    };
    normalized.safe = !SIDE_EFFECT_ROUTE.test(normalized.path) || normalized.method === 'GET';
    if (!routes.some((route) => route.method === normalized.method && route.path === normalized.path)) routes.push(normalized);
  };
  const operations = capabilities.operations || capabilities.capabilities || capabilities;
  for (const [name, entry] of Object.entries(operations)) {
    if (!entry || typeof entry !== 'object') continue;
    for (const route of [entry.route, ...(Array.isArray(entry.routes) ? entry.routes : [])]) {
      if (typeof route !== 'string') continue;
      const match = route.match(/^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(\/\S*)/i);
      if (match) push(match[1], match[2], name);
      else if (route.startsWith('/')) push('GET', route, name);
    }
  }
  return routes;
}

/**
 * Build a seeded fuzz plan. Cases are shuffled deterministically, assigned a
 * route, and tagged with a matrix fuzz operation.
 */
export function buildFuzzPlan({
  seed = DEFAULT_FUZZ_SEED,
  limits = {},
  maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
  routes = GENERIC_ROUTES,
  operationWeights = null,
} = {}) {
  const catalog = createFuzzCatalog({ maxBodyBytes });
  const rng = mulberry32((Number(seed) ^ 0x1b873593) >>> 0);
  const shuffled = catalog.slice();
  for (let index = shuffled.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(rng() * (index + 1));
    [shuffled[index], shuffled[swap]] = [shuffled[swap], shuffled[index]];
  }
  const safeRoutes = (routes.length ? routes : GENERIC_ROUTES).filter((route) => route.safe !== false);
  const fallbackRoutes = safeRoutes.length ? safeRoutes : GENERIC_ROUTES;
  const limitPerOperation = limits.perOperation ?? 60;
  const counts = {};
  const plan = [];
  for (const entry of shuffled) {
    const operation = entry.operation;
    counts[operation] = counts[operation] || 0;
    if (counts[operation] >= limitPerOperation) continue;
    counts[operation] += 1;
    const route = fallbackRoutes[Math.floor(rng() * fallbackRoutes.length)] || GENERIC_ROUTES[0];
    plan.push({
      ...entry,
      family: 'fuzz',
      path: route.path,
      routeHint: route,
      seed,
      index: plan.length,
      caseHash: hashString(`${seed}:${entry.id}:${route.method}:${route.path}`).toString(16),
    });
  }
  return plan;
}

/** Pick one planned case per iteration, statelessly. */
export function fuzzCaseForIteration(plan, iteration) {
  if (!plan.length) return null;
  return plan[Math.abs(Number(iteration) || 0) % plan.length];
}

/** Turn a planned case into an HTTP request. */
export function materializeFuzzCase(entry, { baseUrl = 'http://127.0.0.1:8080' } = {}) {
  if (!entry) return null;
  const url = `${String(baseUrl).replace(/\/+$/, '')}${entry.path.startsWith('/') ? entry.path : `/${entry.path}`}`;
  return {
    id: entry.id,
    class: entry.class,
    operation: entry.operation,
    method: entry.method,
    url,
    headers: { accept: '*/*', ...(entry.headers || {}) },
    body: entry.body === null || entry.body === undefined ? undefined : entry.body,
    expected: entry.expected,
  };
}

/** Choose a fuzz operation from the matrix mix. */
export function pickFuzzOperation(weights, uniform) {
  return weightedPick(FUZZ_OPERATIONS, weights, uniform);
}

/** Deterministic case selection for a matrix operation. */
export function caseForOperation(plan, operation, iteration) {
  const matching = plan.filter((entry) => entry.operation === operation);
  if (!matching.length) return null;
  const index = Math.floor(hashUnit(operation, iteration) * matching.length);
  return matching[Math.min(matching.length - 1, index)];
}
