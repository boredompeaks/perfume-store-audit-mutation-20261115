/**
 * Per-VU session and state propagation.
 *
 * The harness keeps one state object per VU (keyed by k6's VU id) so a login
 * handle, cart/line ids and order ids survive across operations and iterations
 * without being shared between VUs. Adapter sessions stay opaque: the harness
 * only stores the handle the adapter returned and passes it back unchanged.
 */

import { DEFAULT_PAGE_SIZE, normalizePagination, absorbPagination } from './pagination.js';

/**
 * Operations that bootstrap a session (or need no session). Every other
 * operation receives the current per-VU session as its first argument.
 */
export const SESSIONLESS_OPERATIONS = Object.freeze([
  'init', 'seed', 'reset', 'invariants',
  'login', 'register', 'forgotPassword',
]);

export const AUTH_RESULT_OPERATIONS = Object.freeze(['login', 'register']);

function copyList(value) {
  return Array.isArray(value) ? value.slice() : value;
}

/**
 * The canonical staff identity for one VU: pool index is the 1-based VU id, so
 * assignments are deterministic and no two VUs share a TOTP identity (and its
 * replay watermark). Out-of-range VUs get no identity rather than a reused one.
 */
export function staffIdentityForVu(pool, vuId) {
  if (!Array.isArray(pool) || pool.length === 0) return null;
  const index = Number(vuId);
  if (!Number.isInteger(index) || index < 1) return null;
  return pool[index - 1] ?? null;
}

/**
 * The canonical customer identity for one VU, using the same deterministic
 * index as the staff pool. Customer and staff pools are separate: a VU's
 * customer login never comes from the admin identity list. Out-of-range VUs
 * get no identity rather than a reused one.
 */
export function customerIdentityForVu(pool, vuId) {
  return staffIdentityForVu(pool, vuId);
}

/** Create an isolated state object for one VU from immutable run defaults. */
export function createSessionState(base = {}) {
  return {
    ...base,
    productIds: copyList(base.productIds),
    hotProductIds: copyList(base.hotProductIds),
    orderIds: copyList(base.orderIds),
    customerIds: copyList(base.customerIds),
    staffPool: Array.isArray(base.staffPool) ? base.staffPool.map((identity) => ({ ...identity })) : [],
    staffIdentity: base.staffIdentity ?? null,
    customerPool: Array.isArray(base.customerPool) ? base.customerPool.map((identity) => ({ ...identity })) : [],
    customerIdentity: base.customerIdentity ?? null,
    session: base.session ?? null,
    adminSession: base.adminSession ?? null,
    cartId: base.cartId ?? null,
    lineId: base.lineId ?? null,
    orderId: base.orderId ?? null,
    orderReady: base.orderReady ?? false,
    // One pagination state per VU. `cursor` is opaque adapter output.
    page: base.page ?? 1,
    pageSize: base.pageSize ?? DEFAULT_PAGE_SIZE,
    cursor: base.cursor ?? null,
    adminPage: base.adminPage ?? 1,
    adminPageSize: base.adminPageSize ?? base.pageSize ?? DEFAULT_PAGE_SIZE,
    adminCursor: base.adminCursor ?? null,
  };
}

/**
 * The canonical auth descriptor. Each adapter reads a different subset:
 *   Cartwright/Medusa/Bagisto  {user:{email,password}}
 *   Saleor                    {user:{email,password}} and {email,password}
 *   WooCommerce               {user:{login,password}}
 * Every field is present at both levels so no adapter fails on argument
 * parsing just because it reads a different name.
 */
function authArgs(state = {}, { password = true } = {}) {
  // The per-VU pool identity (when present) is authoritative: every VU must
  // authenticate as its own customer so carts and orders are never shared.
  // When a pool exists but this VU is past its end, fall back to nothing rather
  // than reusing another VU's identity.
  const hasPool = Array.isArray(state.customerPool) && state.customerPool.length > 0;
  const identity = state.customerIdentity || null;
  const email = identity?.email ?? (hasPool ? null : state.customerEmail) ?? null;
  const username = identity?.username ?? (hasPool ? null : state.customerUsername) ?? null;
  const login = identity
    ? (identity.username ?? identity.email ?? null)
    : (hasPool ? null : state.customerLogin ?? username ?? email);
  const secret = password ? (state.customerPassword ?? null) : null;
  const user = {};
  if (email) user.email = email;
  if (username) user.username = username;
  if (login) user.login = login;
  if (secret) user.password = secret;
  const out = { user };
  if (email) out.email = email;
  if (username) out.username = username;
  if (login) out.login = login;
  if (secret) out.password = secret;
  return out;
}

/** Map-backed store with one entry per VU key; entries are never shared. */
export function createVuStateStore({ maxEntries = 100000 } = {}) {
  const states = new Map();
  const keyOf = (key) => String(key ?? 'default');
  return {
    get(key, base = {}) {
      const id = keyOf(key);
      if (!states.has(id)) {
        if (states.size >= maxEntries) states.delete(states.keys().next().value);
        const state = createSessionState(base);
        if (!state.staffIdentity) state.staffIdentity = staffIdentityForVu(state.staffPool, id);
        if (!state.customerIdentity) state.customerIdentity = customerIdentityForVu(state.customerPool, id);
        states.set(id, state);
      }
      return states.get(id);
    },
    has(key) {
      return states.has(keyOf(key));
    },
    reset() {
      states.clear();
    },
    get size() {
      return states.size;
    },
  };
}

/**
 * Build the adapter argument list for one operation from a per-VU state.
 * The session handle is argument 0 for every operation that accepts one.
 */
export function argsForOperation(operation, state = {}) {
  const productId = state.productIds?.[0];
  const orderId = state.orderId || state.orderIds?.[0];
  const session = state.session ?? null;
  const lineId = state.lineId ?? null;
  switch (operation) {
    case 'init':
    case 'seed':
    case 'reset':
    case 'invariants':
      return [];
    case 'login':
      // Never invent a credential: without an explicit password the adapter
      // falls back to its own configured identity.
      return [authArgs(state)];
    case 'register': {
      const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
      // Registration creates a new account: it must not reuse the VU's
      // assigned customer identity (that account already exists).
      return [authArgs({
        ...state,
        customerPool: [],
        customerIdentity: null,
        customerUsername: null,
        customerLogin: null,
        customerEmail: state.registerEmail ?? `bench+${suffix}@example.invalid`,
        customerPassword: state.registerPassword ?? 'bench-Pw-9A!',
      })];
    }
    case 'forgotPassword':
      return [authArgs(state, { password: false })];
    case 'logout':
    case 'refresh':
      return [session];
    case 'catalogList':
      return [session, normalizePagination({ cursor: state.cursor, page: state.page, pageSize: state.pageSize })];
    case 'productDetail':
      return [session, { productId }];
    case 'search':
      return [session, {
        query: 'bench',
        ...normalizePagination({ cursor: state.cursor, page: state.page, pageSize: state.pageSize }),
      }];
    case 'cartAdd':
      return [session, { productId, qty: 1 }];
    case 'cartUpdate':
      return [session, { lineId, qty: 2 }];
    case 'cartRemove':
      return [session, { lineId }];
    case 'couponApply':
      return [session, { code: state.couponCode ?? null }];
    case 'checkout':
      return [session, { addressId: state.addressId ?? null, shippingMethod: state.shippingMethodId ?? null }];
    case 'pay':
      return [session, { orderId, ...(state.orderKey ? { orderKey: state.orderKey } : {}) }];
    case 'orderRead':
      return [session, { orderId, ...(state.orderKey ? { orderKey: state.orderKey } : {}) }];
    case 'adminRead':
      return [session, {
        resource: 'orders',
        ...(state.staffIdentity ? { staff: state.staffIdentity } : {}),
        ...normalizePagination({
          cursor: state.adminCursor,
          page: state.adminPage,
          pageSize: state.adminPageSize,
        }),
      }];
    case 'adminMutate':
      return [session, {
        action: 'order.cancel',
        targetId: orderId,
        ...(state.staffIdentity ? { staff: state.staffIdentity } : {}),
      }];
    default:
      return [session];
  }
}

const CART_RESULT_OPERATIONS = Object.freeze(['cartAdd', 'cartUpdate', 'cartRemove', 'couponApply']);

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

/** Absorb ids/handles from a successful adapter result into the VU state. */
export function absorbResult(state, operation, result) {
  if (!state) return state;
  if (AUTH_RESULT_OPERATIONS.includes(operation) && result !== undefined && result !== null) {
    if (operation === 'login' || isSessionResult(result)) state.session = result;
  }
  if (operation === 'logout') state.session = null;
  if (result && typeof result === 'object') {
    if (result.cartId) state.cartId = result.cartId;
    if (result.cart?.id) state.cartId = result.cart.id;
    if (result.lineId) state.lineId = result.lineId;
    if (result.line?.id) state.lineId = result.line.id;
    if (result.orderId) state.orderId = result.orderId;
    if (result.order?.id) state.orderId = result.order.id;
    if (result.order_id) state.orderId = result.order_id;
    // checkout results are sometimes the order itself (Cartwright returns the
    // normalized order with a top-level id), so keep the created handle.
    if (operation === 'checkout' && result.id !== undefined
      && result.orderId === undefined && result.order_id === undefined && result.order?.id === undefined) {
      state.orderId = result.id;
    }
    if (result.orderKey) state.orderKey = result.orderKey;
    if (operation === 'checkout' && result.key && !state.orderKey) state.orderKey = result.key;
    // Cart results are the cart itself: its first item is the live line.
    if (CART_RESULT_OPERATIONS.includes(operation)) {
      const items = Array.isArray(result.items) ? result.items : result.cart?.items;
      if (Array.isArray(items)) state.lineId = items.length ? (items[0]?.id ?? null) : null;
    }
    if (operation === 'checkout') {
      // Placing an order consumes the cart and its line. A created order is the
      // only in-VU proof that pay/orderRead have a real order to address.
      state.lineId = null
      state.cartId = null;
      if (state.orderId !== undefined && state.orderId !== null && state.orderId !== '') state.orderReady = true;
    }
    if ((operation === 'pay' || operation === 'orderRead') && result) state.orderReady = true;
    if (['catalogList', 'search', 'adminRead'].includes(operation)) {
      // Keep cursor and page together: a numeric cursor is a page number,
      // an opaque cursor advances the tracked page by one.
      const target = operation === 'adminRead'
        ? { page: 'adminPage', cursor: 'adminCursor' }
        : { page: 'page', cursor: 'cursor' };
      const view = { page: state[target.page], cursor: state[target.cursor] };
      absorbPagination(view, result);
      state[target.page] = view.page;
      state[target.cursor] = view.cursor;
    }
  }
  return state;
}

/** Absorb a dispatcher record (only successful dispatches update state). */
export function absorbRecord(state, record) {
  if (!state || !record || !record.ok) return state;
  return absorbResult(state, record.operation, record.result);
}
