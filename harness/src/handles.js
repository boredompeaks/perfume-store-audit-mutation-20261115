/**
 * Canonical handle vocabulary and per-platform handle manifests.
 *
 * The harness never sends a literal platform id. It sends one canonical handle
 * per logical object, and each platform's seed writes a manifest that maps
 * those canonical keys to the real id/sku/slug/code for that platform:
 *
 *   adapters/<platform>/fixtures/handles.json
 *
 * Manifest shape (mode 0600, written by the seed):
 *
 *   {
 *     "version": 1,
 *     "platform": "cartwright",
 *     "handles": {
 *       "product":        {"handle": "bench-product-00001", "id": 1},
 *       "hotProduct":     {"handle": "bench-product-00001", "id": 1},
 *       "order":          {"handle": "17", "number": "ORD-2024-00000001"},
 *       "address":        {"handle": "3"},
 *       "shippingMethod": {"handle": "bench-standard"},
 *       "coupon":         {"handle": "BENCH-ONCE"},
 *       "couponPercent":  {"handle": "BENCH-PCT10"}
 *     }
 *   }
 *
 * `handle` is the value an adapter accepts. The other fields are descriptive
 * metadata; `handleOf()` falls back to id/sku/slug/code for manifests written
 * in the older flat shape.
 */

export const HANDLE_MANIFEST_VERSION = 1;

export const CANONICAL_HANDLE_KEYS = Object.freeze([
  'product',
  'hotProduct',
  'order',
  'address',
  'shippingMethod',
  'coupon',
  'couponPercent',
]);

/** Canonical logical handles used by the mock adapter and unit tests. */
export const CANONICAL_HANDLE_DEFAULTS = Object.freeze({
  product: 'bench-product-00001',
  hotProduct: 'bench-product-00001',
  order: 'bench-order-00001',
  address: 'bench-address-00001',
  shippingMethod: 'bench-shipping-00001',
  coupon: 'bench-coupon-single',
  couponPercent: 'bench-coupon-percent',
});

const REQUIRED_HANDLE_KEYS = Object.freeze(['product', 'order', 'address', 'shippingMethod', 'coupon']);

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Canonical staff identity entry: a username plus the TOTP secret enrolled for
 * it. The password stays in the adapter environment (one fixture password is
 * shared); only per-identity values travel in the manifest.
 */
export function normalizeStaffIdentity(entry) {
  if (entry === undefined || entry === null) return null;
  if (typeof entry === 'string') {
    const username = entry.trim();
    return username ? { username, totpSecret: '' } : null;
  }
  if (!isObject(entry)) return null;
  const username = String(entry.username ?? entry.user ?? entry.login ?? '').trim();
  const totpSecret = String(entry.totpSecret ?? entry.totp_secret ?? entry.secret ?? '').trim();
  if (!username && !totpSecret) return null;
  return { username, totpSecret };
}

/**
 * Canonical customer identity entry: the login name (email is the Saleor
 * identity) plus the platform id when the seed knows it. The password is a
 * shared fixture secret in the adapter environment, never in the manifest.
 */
export function normalizeCustomerIdentity(entry) {
  if (entry === undefined || entry === null) return null;
  if (typeof entry === 'string') {
    const email = entry.trim();
    return email ? { email } : null;
  }
  if (!isObject(entry)) return null;
  const email = String(entry.email ?? entry.login ?? '').trim();
  const username = String(entry.username ?? entry.user ?? '').trim();
  const id = entry.id === undefined || entry.id === null ? '' : String(entry.id).trim();
  if (!email && !username) return null;
  return {
    ...(email ? { email } : {}),
    ...(username ? { username } : {}),
    ...(id ? { id } : {}),
  };
}

/** Return the adapter-facing value of one manifest entry. */
export function handleOf(entry) {
  if (entry === undefined || entry === null) return null;
  if (typeof entry === 'string' || typeof entry === 'number') {
    const text = String(entry).trim();
    return text === '' ? null : text;
  }
  if (!isObject(entry)) return null;
  for (const key of ['handle', 'id', 'sku', 'slug', 'code']) {
    const value = entry[key];
    if (value !== undefined && value !== null && String(value).trim() !== '') return String(value);
  }
  return null;
}

/**
 * Normalize a manifest object or JSON text.
 * Accepts `{handles:{...}}` and a flat `{product:..., order:...}` mapping.
 */
export function parseHandleManifest(input, { platform = null } = {}) {
  if (input === undefined || input === null || input === '') return null;
  let raw = input;
  if (typeof input === 'string') {
    try {
      raw = JSON.parse(input);
    } catch (error) {
      throw new Error(`handle manifest is not valid JSON: ${error.message}`);
    }
  }
  if (!isObject(raw)) throw new Error('handle manifest must be a JSON object');
  const handles = isObject(raw.handles) ? raw.handles : raw;
  const staffPool = (Array.isArray(raw.staffPool) ? raw.staffPool : [])
    .map(normalizeStaffIdentity)
    .filter(Boolean);
  const customerPool = (Array.isArray(raw.customerPool) ? raw.customerPool : [])
    .map(normalizeCustomerIdentity)
    .filter(Boolean);
  return {
    version: Number(raw.version ?? HANDLE_MANIFEST_VERSION),
    platform: raw.platform ?? platform ?? null,
    handles: { ...handles },
    staffPool,
    customerPool,
  };
}

/** A manifest that only contains the canonical logical handles (mock mode). */
export function defaultHandleManifest(platform = 'mock') {
  return {
    version: HANDLE_MANIFEST_VERSION,
    platform,
    handles: Object.fromEntries(
      CANONICAL_HANDLE_KEYS.map((key) => [key, { handle: CANONICAL_HANDLE_DEFAULTS[key] }]),
    ),
  };
}

/** Validate a normalized manifest. Never throws; returns errors and warnings. */
export function validateHandleManifest(manifest, { platform = null, requireAll = true } = {}) {
  const errors = [];
  const warnings = [];
  if (!manifest || !isObject(manifest.handles)) {
    return { valid: false, errors: ['manifest has no handles object'], warnings };
  }
  if (manifest.platform && platform && manifest.platform !== platform) {
    errors.push(`manifest platform ${manifest.platform} != active platform ${platform}`);
  }
  if (manifest.version !== undefined && Number(manifest.version) !== HANDLE_MANIFEST_VERSION) {
    warnings.push(`manifest version ${manifest.version} is not ${HANDLE_MANIFEST_VERSION}`);
  }
  const keys = requireAll ? REQUIRED_HANDLE_KEYS : [];
  for (const key of keys) {
    if (!handleOf(manifest.handles[key])) errors.push(`missing canonical handle: ${key}`);
  }
  for (const [key, entry] of Object.entries(manifest.handles)) {
    if (!CANONICAL_HANDLE_KEYS.includes(key)) warnings.push(`unknown handle key: ${key}`);
    else if (!handleOf(entry)) errors.push(`handle ${key} is empty`);
  }
  const singleUse = handleOf(manifest.handles.coupon);
  const percent = handleOf(manifest.handles.couponPercent);
  if (singleUse && percent && singleUse === percent) {
    warnings.push('coupon and couponPercent resolve to the same code');
  }
  const usernames = new Set();
  const secrets = new Set();
  for (const [index, identity] of (manifest.staffPool || []).entries()) {
    if (!identity.username) errors.push(`staffPool[${index}] has no username`);
    if (!identity.totpSecret) errors.push(`staffPool[${index}] has no TOTP secret`);
    if (identity.username && usernames.has(identity.username)) errors.push(`duplicate staff username: ${identity.username}`);
    if (identity.totpSecret && secrets.has(identity.totpSecret)) errors.push(`duplicate staff TOTP secret at index ${index}`);
    usernames.add(identity.username);
    secrets.add(identity.totpSecret);
  }
  // Customer identities are assigned one per VU, so a duplicate would make two
  // VUs share an account (and its server-side cart/order state).
  const customerLogins = new Set();
  for (const [index, identity] of (manifest.customerPool || []).entries()) {
    const login = identity.email || identity.username;
    if (!login) errors.push(`customerPool[${index}] has no email or username`);
    if (login && customerLogins.has(login)) errors.push(`duplicate customer identity: ${login}`);
    if (login && usernames.has(login)) {
      errors.push(`customerPool[${index}] reuses a staff identity: ${login}`);
    }
    customerLogins.add(login);
  }
  return { valid: errors.length === 0, errors, warnings };
}

/** Resolve one canonical key to the platform value, or null. */
export function resolveHandle(manifest, key) {
  return handleOf(manifest?.handles?.[key]);
}

/**
 * Map a manifest onto the per-VU state consumed by session.argsForOperation().
 * Platform adapters keep receiving only real platform values.
 */
export function stateFromHandleManifest(manifest, base = {}) {
  const state = { ...base };
  const handles = manifest?.handles || {};
  const product = resolveHandle(manifest, 'product');
  const hotProduct = resolveHandle(manifest, 'hotProduct') || product;
  const order = resolveHandle(manifest, 'order');
  const address = resolveHandle(manifest, 'address');
  const shippingMethod = resolveHandle(manifest, 'shippingMethod');
  const coupon = resolveHandle(manifest, 'coupon');
  const couponPercent = resolveHandle(manifest, 'couponPercent');

  if (product) state.productIds = [product];
  if (hotProduct) state.hotProductIds = [hotProduct];
  if (order) {
    state.orderId = order;
    state.orderIds = [order];
  }
  if (address) state.addressId = address;
  if (shippingMethod) state.shippingMethodId = shippingMethod;
  if (coupon) state.couponCode = coupon;
  if (couponPercent) state.couponPercentCode = couponPercent;

  const addressEntry = handles.address;
  if (address && isObject(addressEntry)) {
    const addressObject = addressEntry.address || addressEntry.value;
    if (addressObject) state.addresses = { ...(base.addresses || {}), [address]: addressObject };
  }
  const orderEntry = handles.order;
  if (order && isObject(orderEntry) && orderEntry.orderKey) state.orderKey = orderEntry.orderKey;
  if (Array.isArray(manifest?.staffPool) && manifest.staffPool.length) {
    state.staffPool = manifest.staffPool.map((identity) => ({ ...identity }));
  }
  if (Array.isArray(manifest?.customerPool) && manifest.customerPool.length) {
    state.customerPool = manifest.customerPool.map((identity) => ({ ...identity }));
  }
  return state;
}
