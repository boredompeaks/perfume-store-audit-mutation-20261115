/**
 * Mock adapter implementing the adapter contract.
 *
 * Used by unit tests and by the conformance CLI in mock mode, so the harness
 * can be validated without deploying any platform stack. It is deliberately
 * plain: it tags every operation, honors declared capability gaps and can be
 * configured to raise an expected negative or an unexpected error.
 *
 * No real credentials, no external effects.
 */

import {
  CapabilityGapError, ExpectedNegativeError, HarnessError,
} from './errors.js';
import { CONTRACT_OPERATIONS, capabilityFor, normalizeCapability } from './dispatch.js';

function tag(ctx, operation, family, step = 'mock') {
  if (ctx && typeof ctx.tag === 'function') {
    ctx.tag({ family, operation, route: `mock:${operation}`, step });
  }
}

function sessionFor(user = {}) {
  return { kind: user.kind || 'customer', email: user.email || 'mock@example.invalid', token: 'mock-token', cartId: 'mock-cart' };
}

/**
 * Create a mock adapter handle.
 * @param {{platform?:string, failures?:object, gaps?:string[], capabilities?:object}} options
 */
export function createMockAdapter({
  platform = 'mock', failures = {}, gaps = [], capabilities = null, version = '1.0.0',
} = {}) {
  const gapSet = new Set(gaps);
  const fail = (operation) => {
    const mode = failures[operation];
    if (mode === 'expected') throw new ExpectedNegativeError('MOCK_NEGATIVE', `${operation} deliberately rejected`, { status: 422 });
    if (mode === 'unexpected') throw new HarnessError('MOCK_UNEXPECTED', `${operation} deliberately failed`, { status: 500 });
    if (mode === 'gap') throw new CapabilityGapError(operation, 'mock capability gap');
    if (typeof mode === 'number') throw new HarnessError(`HTTP_${mode}`, `${operation} returned ${mode}`, { status: mode });
  };
  const guard = (operation) => {
    if (gapSet.has(operation)) throw new CapabilityGapError(operation, 'declared unsupported by mock adapter');
    fail(operation);
  };

  const operations = {
    async init(ctx) {
      guard('init');
      tag(ctx, 'init', 'lifecycle', 'health');
      return { platform, version, capabilities };
    },
    async seed(ctx) { guard('seed'); tag(ctx, 'seed', 'setup', 'seed'); return { seeded: true }; },
    async reset(ctx) { guard('reset'); tag(ctx, 'reset', 'setup', 'reset'); return { reset: true }; },
    async login(ctx, { user } = {}) {
      guard('login');
      tag(ctx, 'login', ctx?.family || 'auth', 'authenticate');
      if (!user) throw new CapabilityGapError('login', 'user is required');
      if (user.password === 'wrong') throw new ExpectedNegativeError('INVALID_CREDENTIALS', 'mock invalid credentials', { status: 401 });
      return sessionFor(user);
    },
    async logout(ctx, session) { guard('logout'); tag(ctx, 'logout', ctx?.family || 'auth', 'logout'); if (session) session.token = null; return { ok: true }; },
    async catalogList(ctx, session, { cursor } = {}) {
      guard('catalogList');
      tag(ctx, 'catalogList', ctx?.family || 'catalog_reads', 'list');
      return { items: [{ id: 'mock-product-1', name: 'Mock Product' }], count: 1, nextCursor: cursor ? null : 'mock-cursor' };
    },
    async productDetail(ctx, session, { productId } = {}) {
      guard('productDetail');
      tag(ctx, 'productDetail', ctx?.family || 'catalog_reads', 'detail');
      if (!productId) throw new CapabilityGapError('productDetail', 'productId is required');
      return { product: { id: productId, name: 'Mock Product', variants: [{ id: `${productId}-v1`, sku: 'MOCK-1' }] } };
    },
    async search(ctx, session, { query } = {}) {
      guard('search');
      tag(ctx, 'search', ctx?.family || 'catalog_reads', 'search');
      if (!query) throw new CapabilityGapError('search', 'query is required');
      return { hits: [], metadata: { query, count: 0 } };
    },
    async cartAdd(ctx, session, { productId, qty = 1 } = {}) {
      guard('cartAdd');
      tag(ctx, 'cartAdd', ctx?.family || 'cart', 'add');
      if (!productId) throw new CapabilityGapError('cartAdd', 'productId is required');
      if (session) session.lineId = 'mock-line-1';
      return { cartId: session?.cartId || 'mock-cart', lineId: 'mock-line-1', productId, qty };
    },
    async cartUpdate(ctx, session, { lineId, qty } = {}) {
      guard('cartUpdate');
      tag(ctx, 'cartUpdate', ctx?.family || 'cart', 'update');
      if (!lineId) throw new CapabilityGapError('cartUpdate', 'lineId is required');
      return { lineId, qty };
    },
    async cartRemove(ctx, session, { lineId } = {}) {
      guard('cartRemove');
      tag(ctx, 'cartRemove', ctx?.family || 'cart', 'remove');
      if (!lineId) throw new CapabilityGapError('cartRemove', 'lineId is required');
      return { removed: true };
    },
    async couponApply(ctx, session, { code } = {}) {
      guard('couponApply');
      tag(ctx, 'couponApply', ctx?.family || 'cart', 'apply');
      if (!code) throw new CapabilityGapError('couponApply', 'code is required');
      if (code === 'EXPIRED') throw new ExpectedNegativeError('COUPON_EXPIRED', 'mock expired coupon', { status: 422 });
      return { applied: true, code };
    },
    async checkout(ctx, session, { addressId, shippingMethod } = {}) {
      guard('checkout');
      tag(ctx, 'checkout', ctx?.family || 'checkout', 'place');
      if (!addressId) throw new CapabilityGapError('checkout', 'addressId is required');
      if (!shippingMethod) throw new CapabilityGapError('checkout', 'shippingMethod is required');
      if (session) session.orderId = 'mock-order-1';
      return { orderId: 'mock-order-1', order: { id: 'mock-order-1' } };
    },
    async pay(ctx, session, { orderId } = {}) {
      guard('pay');
      tag(ctx, 'pay', ctx?.family || 'checkout', 'capture');
      return { orderId: orderId || session?.orderId, captured: true, duplicate_attempt: false };
    },
    async orderRead(ctx, session, { orderId } = {}) {
      guard('orderRead');
      tag(ctx, 'orderRead', ctx?.family || 'checkout', 'read');
      if (!orderId) throw new CapabilityGapError('orderRead', 'orderId is required');
      return { order: { id: orderId, status: 'processing' } };
    },
    async adminRead(ctx, session, { resource } = {}) {
      guard('adminRead');
      tag(ctx, 'adminRead', ctx?.family || 'admin', 'read');
      if (!resource) throw new CapabilityGapError('adminRead', 'resource is required');
      return { resource, data: [] };
    },
    async adminMutate(ctx, session, { action, targetId } = {}) {
      guard('adminMutate');
      tag(ctx, 'adminMutate', ctx?.family || 'admin', 'mutate');
      if (!action) throw new CapabilityGapError('adminMutate', 'action is required');
      return { action, targetId, ok: true };
    },
    async invariants(ctx) {
      guard('invariants');
      tag(ctx, 'invariants', 'setup', 'invariants');
      return { negative_stock: 0, oversold_orders: 0, duplicate_captures: 0, coupon_reuse: 0, deadlocks: 0 };
    },
    async refresh(ctx, session) { guard('refresh'); tag(ctx, 'refresh', ctx?.family || 'auth', 'refresh'); return session; },
    async register(ctx, { user } = {}) { guard('register'); tag(ctx, 'register', ctx?.family || 'auth', 'register'); return sessionFor(user || {}); },
    async forgotPassword(ctx, { user } = {}) { guard('forgotPassword'); tag(ctx, 'forgotPassword', ctx?.family || 'auth', 'request'); return { requested: Boolean(user?.email) }; },
  };

  const declared = capabilities || {
    platform,
    operations: Object.fromEntries(CONTRACT_OPERATIONS.map((name) => [
      name,
      gapSet.has(name) ? { status: 'unsupported', reason: 'mock gap' } : { status: 'supported' },
    ])),
  };

  return {
    platform,
    version,
    operations,
    capabilities: declared,
    invoke: async (operation, ctx, ...args) => {
      const capability = capabilityFor({ operations, capabilities: declared }, operation);
      const impl = operations[operation];
      if (gapSet.has(operation) || capability.status === 'unsupported') {
        throw new CapabilityGapError(operation, 'declared unsupported by mock adapter');
      }
      if (typeof impl !== 'function') throw new CapabilityGapError(operation, 'mock adapter does not implement the operation');
      return impl(ctx, ...args);
    },
  };
}

export { CONTRACT_OPERATIONS, normalizeCapability };
