/**
 * Adapter conformance checker.
 *
 * Validates the adapter contract without deploying a stack:
 *   - the module loads and exports the required operations (or declares N/A);
 *   - capabilities.json is consistent with the implementation;
 *   - every attempted HTTP request is tagged with the five contract tags;
 *   - capability gaps are declared, not silent skips;
 *   - no obvious secret literal or external-effect shortcut is present.
 *
 * Mock mode swaps HTTP/SQL/fixture bridges for deterministic fakes. It never
 * opens a real connection. Adapters that bypass the ctx transport (direct
 * node:http, for example) are reported as `direct-transport` and only their
 * static checks run, because a mock cannot intercept their socket.
 */

import {
  CONTRACT_OPERATIONS, OPTIONAL_OPERATIONS, capabilityFor, normalizeCapability, capabilitySummary,
} from './dispatch.js';
import { taggingReport } from './tags.js';
import { buildCtx } from './ctx.js';
import { classifyError } from './classify.js';
import { createMockAdapter } from './mock-adapter.js';
import { CANONICAL_DATASET } from './dataset.js';

export const VALID_STATUSES = new Set(['supported', 'partial', 'unsupported', 'n/a', 'na', 'gap', 'undeclared']);

function normalizeManifest(manifest) {
  if (!manifest) return null;
  if (manifest.operations) return manifest;
  return { operations: manifest };
}

/** Normalize any adapter module shape (CJS object, ESM namespace, default export). */
export function normalizeAdapterModule(mod, platformHint = 'unknown') {
  const root = mod?.default && (mod.default.operations || typeof mod.default.init === 'function')
    ? mod.default
    : mod;
  const operations = {};
  for (const source of [root, mod, root?.operations]) {
    for (const [name, value] of Object.entries(source || {})) {
      if (typeof value === 'function') operations[name] = value;
    }
  }
  const capabilities = mod?.capabilities || root?.capabilities || null;
  const platform = mod?.PLATFORM || root?.PLATFORM || mod?.platform || root?.platform || platformHint;
  const version = mod?.ADAPTER_VERSION || root?.ADAPTER_VERSION || mod?.adapterVersion || root?.adapterVersion || '0.0.0';
  const errorTypes = [];
  for (const source of [root, mod, mod?.errors, root?.errors]) {
    for (const [name, value] of Object.entries(source || {})) {
      if (typeof value === 'function' && /Error$/.test(name) && !errorTypes.includes(name)) errorTypes.push(name);
    }
  }
  return { platform, version, operations, capabilities, errorTypes, root };
}

function check(id, status, detail, extra = {}) {
  return { id, status, detail, ...extra };
}

function checkCapabilities({ platform, normalized, manifest }) {
  const checks = [];
  const source = normalizeManifest(manifest) || normalizeManifest(normalized.capabilities);
  if (!source) {
    checks.push(check('capabilities-manifest', 'warn', 'no capabilities manifest supplied or exported'));
    return checks;
  }
  const declaredPlatform = source.platform;
  if (declaredPlatform && platform !== 'mock' && declaredPlatform !== platform) {
    checks.push(check('capabilities-platform', 'fail', `manifest platform ${declaredPlatform} != adapter platform ${platform}`));
  } else {
    checks.push(check('capabilities-platform', 'pass', `platform ${declaredPlatform || platform}`));
  }
  const operations = source.operations || {};
  const invalid = Object.entries(operations).filter(([, entry]) => {
    const status = normalizeCapability(entry).status;
    return !VALID_STATUSES.has(status);
  });
  checks.push(invalid.length
    ? check('capabilities-status', 'fail', `invalid status for ${invalid.map(([name]) => name).join(', ')}`)
    : check('capabilities-status', 'pass', `${Object.keys(operations).length} operations declared`));
  return checks;
}

function checkRequiredOperations({ normalized, manifest }) {
  const checks = [];
  const manifestOperations = normalizeManifest(manifest)?.operations || normalizeManifest(normalized.capabilities)?.operations || {};
  const missing = [];
  const gaps = [];
  for (const operation of CONTRACT_OPERATIONS) {
    if (typeof normalized.operations[operation] === 'function') continue;
    const declared = normalizeCapability(manifestOperations[operation]);
    if (['unsupported', 'n/a', 'na', 'gap'].includes(declared.status)) gaps.push(operation);
    else missing.push(operation);
  }
  checks.push(missing.length
    ? check('required-operations', 'fail', `missing and not declared N/A: ${missing.join(', ')}`)
    : check('required-operations', 'pass', gaps.length ? `all present or declared N/A (${gaps.join(', ')})` : 'all present'));
  const optionalMissing = OPTIONAL_OPERATIONS.filter((operation) => typeof normalized.operations[operation] !== 'function');
  if (optionalMissing.length) {
    checks.push(check('optional-operations', 'warn', `not implemented: ${optionalMissing.join(', ')} (matrix may dispatch them as N/A)`));
  } else {
    checks.push(check('optional-operations', 'pass', 'refresh/register/forgotPassword present'));
  }
  return checks;
}

const SECRET_PATTERNS = [
  ['private-key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['stripe-live', /\bsk_live_[A-Za-z0-9]+/],
  ['aws-key', /\bAKIA[0-9A-Z]{16}\b/],
  ['bearer-literal', /Bearer\s+[A-Za-z0-9._~+/=-]{30,}/],
  ['password-literal', /password\s*[:=]\s*['"][^'"\s]{4,}['"]/i],
];

function checkSource({ source = '', normalized }) {
  const checks = [];
  if (!source) {
    checks.push(check('source-hygiene', 'skip', 'source text not provided'));
  } else {
    const hits = SECRET_PATTERNS.filter(([, pattern]) => pattern.test(source)).map(([name]) => name);
    checks.push(hits.length
      ? check('source-hygiene', 'fail', `possible secret literal: ${hits.join(', ')}`)
      : check('source-hygiene', 'pass', 'no obvious secret literal'));

    const tags = /(ctx\.(?:tag|tags|onRequest|recordRequest)|tags\s*:)/.test(source);
    checks.push(tags
      ? check('tagging-hooks', 'pass', 'adapter references a tagging hook')
      : check('tagging-hooks', 'fail', 'adapter never references ctx.tag/tags/onRequest/recordRequest'));

    if (/node:https?|require\(['"]https?['"]\)|from ['"]https?['"]/.test(source)) {
      checks.push(check('transport', 'warn', 'direct node HTTP transport: k6 load must go through the runner adapter driver'));
    } else if (/ctx\.(?:http|fetch)/.test(source)) {
      checks.push(check('transport', 'pass', 'uses the injected HTTP client'));
    } else if (/(^|[^.\w])fetch\s*\(/.test(source)) {
      checks.push(check('transport', 'warn', 'global fetch transport: a mock cannot intercept it, so it is not exercised'));
    } else {
      checks.push(check('transport', 'skip', 'no transport reference found'));
    }

    if (/(stripe|paypal|braintree|shippo|sendgrid|mailgun|twilio)\.(com|net)|api\.(stripe|paypal)\.com/i.test(source)) {
      checks.push(check('external-effects', 'warn', 'references a real external service host; confirm it is disabled/faked'));
    } else {
      checks.push(check('external-effects', 'pass', 'no real external service host referenced'));
    }
  }

  checks.push(normalized.errorTypes.length
    ? check('error-taxonomy', 'pass', `typed errors: ${normalized.errorTypes.join(', ')}`)
    : check('error-taxonomy', 'warn', 'no *Error exports found; classification relies on duck-typed markers'));
  return checks;
}

/* ------------------------------------------------------------------------- */
/* Mock transport                                                            */
/* ------------------------------------------------------------------------- */

function mockHeaders(extra = {}) {
  const map = {
    'content-type': 'application/json',
    nonce: 'mock-nonce',
    'cart-token': 'mock-cart-token',
    ...Object.fromEntries(Object.entries(extra).map(([key, value]) => [key.toLowerCase(), value])),
  };
  return {
    ...map,
    get: (name) => map[String(name).toLowerCase()] ?? null,
    getSetCookie: () => [],
  };
}

export function mockResponse(body, { status = 200, headers = {} } = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body ?? {});
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: mockHeaders(headers),
    text: async () => text,
    json: async () => JSON.parse(text),
    url: '',
  };
}

function topLevelGraphqlFields(queryText) {
  const text = String(queryText || '');
  const start = text.indexOf('{');
  if (start === -1) return [];
  const fields = [];
  let depth = 0;
  let index = start;
  while (index < text.length) {
    const char = text[index];
    if (char === '"') {
      index += 1;
      while (index < text.length && text[index] !== '"') index += text[index] === '\\' ? 2 : 1;
    } else if (char === '{') {
      depth += 1;
    } else if (char === '}') {
      depth -= 1;
      if (depth === 0) break;
    } else if (depth === 1 && /[A-Za-z_]/.test(char)) {
      let end = index;
      while (end < text.length && /[A-Za-z0-9_]/.test(text[end])) end += 1;
      const name = text.slice(index, end);
      const rest = text.slice(end).trimStart();
      if (!rest.startsWith(':')) fields.push(name);
      index = end - 1;
    }
    index += 1;
  }
  return [...new Set(fields)];
}

function genericEntity(field) {
  const errors = [];
  const checkout = { id: 'mock-checkout', token: 'mock-checkout-token', email: 'mock@example.invalid', lines: [], shippingMethods: [], totalPrice: { gross: { amount: 0, currency: 'USD' } }, discount: null, voucherCode: null };
  const entity = {
    id: `mock-${field}-1`,
    pk: 1,
    name: `Mock ${field}`,
    slug: `mock-${field}`,
    number: '1',
    errors,
    count: 0,
    totalCount: 0,
    edges: [],
    nodes: [],
    results: [],
    items: [],
    pageInfo: { hasNextPage: false, endCursor: null, startCursor: null },
    token: 'mock-token',
    refreshToken: 'mock-refresh',
    csrfToken: null,
    tokenCreate: { token: 'mock-token', refreshToken: 'mock-refresh', csrfToken: null, user: { id: 'mock-user', email: 'mock@example.invalid', isStaff: true }, errors },
    tokenRefresh: { token: 'mock-token' },
    user: { id: 'mock-user', email: 'mock@example.invalid', isStaff: true, addresses: [], firstName: 'Mock', lastName: 'User' },
    me: { id: 'mock-user', email: 'mock@example.invalid', addresses: [] },
    checkout,
    order: { id: 'mock-order-1', number: '1', status: 'processing', chargeStatus: 'CAPTURED', total: { gross: { amount: 0, currency: 'USD' } }, lines: [], transactions: [], user: { id: 'mock-user' } },
    channel: { id: 'mock-channel', slug: 'bench', isActive: true, warehouses: [], taxConfiguration: { id: 'mock-tax' }, paymentSettings: {}, orderSettings: {} },
    shop: { name: 'Mock', channelCurrencies: ['USD'], channel: { id: 'mock-channel', slug: 'bench', isActive: true, warehouses: [], taxConfiguration: { id: 'mock-tax' }, paymentSettings: {}, orderSettings: {} } },
    warehouse: { id: 'mock-warehouse', slug: 'bench-warehouse', name: 'Mock' },
    shippingZone: { id: 'mock-zone', shippingMethods: [] },
    shippingMethod: { id: 'mock-shipping', name: 'Mock', price: { amount: 0, currency: 'USD' } },
    taxClass: { id: 'mock-tax-class', name: 'Mock' },
    product: { id: 'mock-product-1', name: 'Mock Product', slug: 'mock-product', category: null, defaultVariant: { id: 'mock-variant-1', sku: 'MOCK' }, variants: [], media: [], pricing: { priceRange: { start: { gross: { amount: 0, currency: 'USD' } }, stop: { gross: { amount: 0, currency: 'USD' } } } }, isAvailable: true },
    products: { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, edges: [] },
    customers: { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, edges: [] },
    orders: { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, edges: [] },
    checkouts: { pageInfo: { hasNextPage: false, endCursor: null }, edges: [] },
    vouchers: { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, edges: [] },
    channels: [],
    warehouses: { edges: [] },
    shippingZones: { edges: [] },
    taxClasses: { edges: [] },
    productTypes: { edges: [] },
    categories: { edges: [] },
    attributes: { edges: [] },
  };
  const mutationFields = [
    'checkoutCreate', 'checkoutCustomerAttach', 'checkoutLinesAdd', 'checkoutLinesUpdate', 'checkoutLinesDelete',
    'checkoutAddPromoCode', 'checkoutEmailUpdate', 'checkoutShippingAddress', 'checkoutBillingAddress',
    'checkoutDeliveryMethodUpdate', 'checkoutComplete', 'addressCreate', 'customerCreate', 'attributeCreate',
    'productTypeCreate', 'categoryCreate', 'createWarehouse', 'shippingZoneCreate', 'shippingPriceCreate',
    'shippingMethodChannelListingUpdate', 'taxClassCreate', 'taxConfigurationUpdate', 'taxCountryConfigurationUpdate',
    'channelCreate', 'channelUpdate', 'channelActivate', 'productBulkCreate', 'productMediaCreate', 'voucherCreate',
    'voucherChannelListingUpdate', 'orderBulkCreate', 'productUpdate', 'productDelete', 'productVariantUpdate',
    'orderConfirm', 'orderCancel', 'orderMarkAsPaid', 'stockBulkUpdate', 'updateMetadata', 'customerUpdate',
    'transactionCreate', 'accountRegister', 'requestPasswordReset', 'tokensDeactivateAll',
  ];
  for (const name of mutationFields) {
    entity[name] = {
      errors,
      id: 'mock-id',
      count: 0,
      results: [],
      order: { id: 'mock-order-1', number: '1' },
      product: { id: 'mock-product-1' },
      productVariant: { id: 'mock-variant-1' },
      checkout,
      user: { id: 'mock-user', email: 'mock@example.invalid' },
      media: { id: 'mock-media' },
      attribute: { id: 'mock-attribute' },
      productType: { id: 'mock-type' },
      category: { id: 'mock-category' },
      warehouse: { id: 'mock-warehouse' },
      shippingZone: { id: 'mock-zone' },
      shippingMethod: { id: 'mock-shipping' },
      taxClass: { id: 'mock-tax-class' },
      channel: { id: 'mock-channel', isActive: true },
      voucher: { id: 'mock-voucher' },
      transaction: { id: 'mock-tx' },
    };
  }
  return entity;
}

function restMock(method, path) {
  if (path === '/wp-json/' || path === '/wp-json') return { namespaces: ['wc/store', 'wc/store/v1', 'wc/v3'] };
  if (/login|emailpass/.test(path)) return { token: 'mock-token' };
  if (/customers\/me/.test(path)) return { customer: { id: 'mock-customer', addresses: [] } };
  if (/\/health/.test(path)) return {};
  if (/payment-collections/.test(path)) return { payment_collection: { id: 'mock-payment-collection' } };
  if (/\/complete/.test(path)) return { type: 'order', order: { id: 'mock-order-1' } };
  if (/carts/.test(path)) {
    return {
      cart: {
        id: 'mock-cart',
        items: [{ id: 'mock-line', variant_id: 'mock-variant', quantity: 1 }],
        shipping_rates: [{ package_id: 1, shipping_rates: [{ rate_id: 'mock-rate', name: 'Mock' }] }],
      },
    };
  }
  if (/products/.test(path)) return { products: [{ id: 'mock-product', variations: [], prices: {} }], data: [{ id: 'mock-product' }], meta: { current_page: 1, last_page: 1 } };
  if (/orders/.test(path)) {
    return {
      order: { id: 'mock-order-1', payment_collection: { payments: [{ id: 'mock-payment', provider_id: 'mock' }] } },
      data: [],
      records: [],
    };
  }
  if (/checkout/.test(path)) {
    return { order_id: 'mock-order-1', order_key: 'mock-key', status: 'processing', payment_result: { payment_status: 'success' }, redirect_url: '/checkout/order-received/1' };
  }
  return { data: [], message: 'ok', id: 'mock-id' };
}

/** Fetch-compatible mock transport. Never opens a socket. */
export function createMockFetch({ respond = null, calls = [] } = {}) {
  return async function mockFetch(url, init = {}) {
    const method = String(init.method || 'GET').toUpperCase();
    const path = (() => {
      try {
        return new URL(url).pathname;
      } catch {
        return String(url);
      }
    })();
    calls.push({ method, path, url: String(url), tags: init.tags || null });
    if (typeof respond === 'function') {
      const custom = await respond({ method, path, url, init });
      if (custom) return custom;
    }
    let payload;
    let body = init.body;
    if (typeof body === 'string') {
      try {
        body = JSON.parse(body);
      } catch {
        body = null;
      }
    }
    const gql = body && (body.query || body.mutation);
    if (gql) {
      const fields = topLevelGraphqlFields(gql);
      payload = { data: Object.fromEntries(fields.map((field) => [field, genericEntity(field)])) };
    } else {
      payload = restMock(method, path);
    }
    return mockResponse(payload);
  };
}

/** Build a ctx wired for mock mode. All bridges are deterministic fakes. */
export function createMockCtx({ platform = 'mock', adapter, fetchImpl = null, family = 'catalog_reads', state = {} } = {}) {
  const calls = [];
  const fetch = fetchImpl || createMockFetch({ calls });
  return buildCtx({
    env: {},
    target: { baseUrl: 'http://127.0.0.1:8080', nginx: true },
    dataset: CANONICAL_DATASET,
    adapter,
    run: { runId: 'conformance', platform, profile: 'oob', family, phase: 'conformance' },
    http: fetch,
    fetch,
    fixtures: {
      fixturesDir: 'fixtures',
      runFixture: async (name) => ({ mock: true, fixture: name }),
      execFile: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
      exec: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
    },
    db: {
      query: async () => [{ metric: 'negative_stock', value: 0 }],
      runSql: async () => [],
      sql: async () => [{ n: 0 }],
      readFile: async () => '',
      invariantsSql: 'SELECT 1',
      invariantsSqlPath: 'invariants.sql',
    },
    state: {
      publishableKey: 'mock-publishable-key',
      adminEmail: 'admin@example.invalid',
      adminPassword: 'mock-admin-password',
      regionId: 'mock-region',
      salesChannelId: 'mock-channel',
      cartId: 'mock-cart',
      customerEmail: 'mock@example.invalid',
      addresses: {},
      address: {
        first_name: 'Mock', last_name: 'Customer', address_1: '1 Mock Way', city: 'Mock', state: 'NY', postcode: '10001', country: 'US', email: 'mock@example.invalid', phone: '5555550100',
      },
      guestSession: {},
      adminSession: { token: 'mock-admin-token', type: 'admin' },
      productIds: ['mock-product-1'],
      hotProductIds: ['mock-hot-1'],
      customerIds: ['mock-customer-1'],
      orderIds: ['mock-order-1'],
      shippingMethodId: 'mock-shipping',
      addressId: 'mock-address',
      ...state,
    },
    logger: { debug() {}, info() {}, warn() {}, error() {}, log() {} },
  });
}

/* ------------------------------------------------------------------------- */
/* Checker                                                                   */
/* ------------------------------------------------------------------------- */

const EXERCISE_ARGS = {
  init: [],
  invariants: [],
  login: [{ user: { email: 'mock@example.invalid', password: 'mock' } }],
  catalogList: [null, {}],
  productDetail: [null, { productId: 'mock-product-1' }],
  search: [null, { query: 'mock' }],
};

/**
 * Run conformance checks.
 * @param {{platform:string, module:object, manifest?:object, source?:string,
 *          exercise?:boolean, mockAdapter?:object}} options
 */
export async function checkAdapter({
  platform, module: adapterModule = null, manifest = null, source = '', exercise = false,
}) {
  const normalized = adapterModule
    ? normalizeAdapterModule(adapterModule, platform)
    : normalizeAdapterModule(createMockAdapter({ platform: platform || 'mock' }), platform || 'mock');
  const resolvedPlatform = platform || normalized.platform;
  const checks = [
    ...checkCapabilities({ platform: resolvedPlatform, normalized, manifest }),
    ...checkRequiredOperations({ normalized, manifest }),
    ...checkSource({ source, normalized }),
  ];

  const report = {
    platform: resolvedPlatform,
    adapter_version: normalized.version,
    mock: true,
    checks,
    operations: capabilitySummary({
      operations: normalized.operations,
      capabilities: normalizeManifest(manifest) || normalizeManifest(normalized.capabilities) || {},
    }),
    tagging: { total: 0, complete: true, missing: [] },
    exercised: [],
  };

  const directTransport = checks.some((entry) => entry.id === 'transport' && /^direct/.test(entry.detail));
  const globalFetch = checks.some((entry) => entry.id === 'transport' && /^global fetch/.test(entry.detail));
  const shouldExercise = exercise && !directTransport && !globalFetch;
  if (shouldExercise) {
    const handle = {
      platform: resolvedPlatform,
      version: normalized.version,
      operations: normalized.operations,
      capabilities: normalized.capabilities,
      invoke: async (operation, ctx, ...args) => normalized.operations[operation](ctx, ...args),
    };
    const ctx = createMockCtx({ platform: resolvedPlatform, adapter: handle });
    for (const [operation, args] of Object.entries(EXERCISE_ARGS)) {
      const impl = normalized.operations[operation];
      if (typeof impl !== 'function') continue;
      let error = null;
      try {
        await impl(ctx, ...args);
      } catch (caught) {
        error = caught;
      }
      const classified = classifyError(error, { operation });
      report.exercised.push({
        operation,
        outcome: classified.outcome,
        expected: classified.expected,
        message: classified.message,
      });
    }
    report.tagging = taggingReport(ctx.requests);
    if (report.tagging.total > 0 && !report.tagging.complete) {
      checks.push(check('http-tagging', 'fail', `untagged requests: ${report.tagging.missing.length}`));
    } else if (report.tagging.total > 0) {
      checks.push(check('http-tagging', 'pass', `${report.tagging.total} requests tagged`));
    } else {
      checks.push(check('http-tagging', 'skip', 'adapter made no HTTP requests during the safe exercise'));
    }
  } else {
    checks.push(check('mock-exercise', 'skip', exercise ? 'transport cannot be mocked' : 'mock exercise not requested'));
  }

  const counts = checks.reduce((acc, entry) => {
    acc[entry.status] = (acc[entry.status] || 0) + 1;
    return acc;
  }, {});
  report.summary = counts;
  report.ok = !checks.some((entry) => entry.status === 'fail');
  return report;
}
