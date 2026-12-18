import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CANONICAL_HANDLE_KEYS, CANONICAL_HANDLE_DEFAULTS, HANDLE_MANIFEST_VERSION,
  handleOf, parseHandleManifest, defaultHandleManifest, validateHandleManifest,
  resolveHandle, stateFromHandleManifest,
} from '../src/handles.js';
import { argsForOperation, absorbRecord, createSessionState } from '../src/session.js';

const manifest = {
  version: HANDLE_MANIFEST_VERSION,
  platform: 'medusa',
  handles: {
    product: { handle: 'prod_01', slug: 'bench-product-0' },
    hotProduct: { handle: 'prod_01' },
    order: { handle: 'order_01', number: 'BENCH-ORD-1' },
    address: { handle: 'addr_01' },
    shippingMethod: { handle: 'ship_01' },
    coupon: { handle: 'BENCH-SINGLE' },
    couponPercent: { handle: 'BENCH-PCT' },
  },
};

test('canonical vocabulary is shared and stable', () => {
  assert.deepEqual([...CANONICAL_HANDLE_KEYS], [
    'product', 'hotProduct', 'order', 'address', 'shippingMethod', 'coupon', 'couponPercent',
  ]);
  for (const key of CANONICAL_HANDLE_KEYS) assert.equal(typeof CANONICAL_HANDLE_DEFAULTS[key], 'string');
});

test('manifest entries accept objects, strings and legacy flat maps', () => {
  assert.equal(handleOf({ handle: 'h' }), 'h');
  assert.equal(handleOf({ id: 7 }), '7');
  assert.equal(handleOf({ sku: 'BENCH-P00000-S' }), 'BENCH-P00000-S');
  assert.equal(handleOf('literal'), 'literal');
  assert.equal(handleOf({}), null);
  const flat = parseHandleManifest({ product: 'p-1', order: 'o-1' });
  assert.equal(resolveHandle(flat, 'product'), 'p-1');
  assert.equal(resolveHandle(flat, 'order'), 'o-1');
});

test('staff identity pool survives the manifest and maps onto state', () => {
  const parsed = parseHandleManifest({
    version: HANDLE_MANIFEST_VERSION,
    platform: 'cartwright',
    handles: manifest.handles,
    staffPool: [
      { username: 'bench-staff-0001', totpSecret: 'JBSWY3DPEHPK3PXP' },
      { username: 'bench-staff-0002', totpSecret: 'KRSXG5CTMVRXEZLU' },
    ],
  });
  assert.equal(parsed.staffPool.length, 2);
  assert.equal(validateHandleManifest(parsed, { platform: 'cartwright' }).valid, true);

  const state = stateFromHandleManifest(parsed);
  assert.deepEqual(state.staffPool[0], { username: 'bench-staff-0001', totpSecret: 'JBSWY3DPEHPK3PXP' });
  assert.deepEqual(state.staffPool[1], { username: 'bench-staff-0002', totpSecret: 'KRSXG5CTMVRXEZLU' });

  const duplicate = validateHandleManifest(parseHandleManifest({
    handles: manifest.handles,
    staffPool: [
      { username: 'bench-staff-0001', totpSecret: 'SAME' },
      { username: 'bench-staff-0001', totpSecret: 'SAME' },
    ],
  }));
  assert.equal(duplicate.valid, false);
  assert.ok(duplicate.errors.some((error) => error.includes('duplicate staff username')));
  assert.ok(duplicate.errors.some((error) => error.includes('duplicate staff TOTP secret')));
});

test('customer identity pool survives the manifest and validates uniqueness', () => {
  const parsed = parseHandleManifest({
    version: HANDLE_MANIFEST_VERSION,
    platform: 'saleor',
    handles: manifest.handles,
    customerPool: [
      { email: 'bench-customer-00000@example.invalid', id: 'c-0' },
      { email: 'bench-customer-00001@example.invalid', id: 'c-1' },
    ],
    staffPool: [{ username: 'bench-staff-0001', totpSecret: 'JBSWY3DPEHPK3PXP' }],
  });
  assert.equal(parsed.customerPool.length, 2);
  assert.deepEqual(parsed.customerPool[0], { email: 'bench-customer-00000@example.invalid', id: 'c-0' });
  assert.equal(validateHandleManifest(parsed, { platform: 'saleor' }).valid, true);

  const state = stateFromHandleManifest(parsed);
  assert.deepEqual(state.customerPool[1], { email: 'bench-customer-00001@example.invalid', id: 'c-1' });

  const duplicate = validateHandleManifest(parseHandleManifest({
    handles: manifest.handles,
    customerPool: [
      { email: 'same@example.invalid' },
      { email: 'same@example.invalid' },
    ],
  }));
  assert.equal(duplicate.valid, false);
  assert.ok(duplicate.errors.some((error) => error.includes('duplicate customer identity')));

  const overlapsStaff = validateHandleManifest(parseHandleManifest({
    handles: manifest.handles,
    staffPool: [{ username: 'bench-staff-0001', totpSecret: 'A' }],
    customerPool: [{ username: 'bench-staff-0001' }],
  }));
  assert.equal(overlapsStaff.valid, false);
  assert.ok(overlapsStaff.errors.some((error) => error.includes('reuses a staff identity')));
});

test('manifest validation checks platform, required keys and coupon distinctness', () => {
  assert.equal(validateHandleManifest(parseHandleManifest(manifest), { platform: 'medusa' }).valid, true);

  const wrongPlatform = validateHandleManifest(parseHandleManifest(manifest), { platform: 'saleor' });
  assert.equal(wrongPlatform.valid, false);
  assert.match(wrongPlatform.errors.join(' '), /platform/);

  const missing = validateHandleManifest({ handles: { product: { handle: 'p' } } });
  assert.equal(missing.valid, false);
  assert.ok(missing.errors.some((error) => error.includes('order')));

  const sameCoupon = validateHandleManifest({
    handles: { ...manifest.handles, couponPercent: { handle: 'BENCH-SINGLE' } },
  });
  assert.equal(sameCoupon.valid, true);
  assert.ok(sameCoupon.warnings.some((warning) => warning.includes('same code')));

  assert.throws(() => parseHandleManifest('{not json'), /not valid JSON/);
});

test('a manifest per platform validates with the documented naming', () => {
  const samples = {
    cartwright: { product: 'bench-product-00001', order: '17', address: '3', shippingMethod: 'bench-standard', coupon: 'BENCH-ONCE', couponPercent: 'BENCH-PCT10' },
    saleor: { product: 'UHJvZHVjdDox', order: 'T3JkZXI6MQ==', address: 'QWRkcmVzczox', shippingMethod: 'U2hpcHBpbmdNZXRob2Q6MQ==', coupon: 'BENCH-SINGLE-USE', couponPercent: 'BENCH-PERCENT-10' },
    medusa: { product: 'prod_01', order: 'order_01', address: 'addr_01', shippingMethod: 'so_01', coupon: 'BENCH-SINGLE', couponPercent: 'BENCH-PCT' },
    bagisto: { product: 'BENCH-P00000-S', order: 'BENCH-ORD-000001', address: '1', shippingMethod: 'flatrate_flatrate', coupon: 'BENCH-SINGLE', couponPercent: 'BENCH-PCT10' },
    woocommerce: { product: '101', order: '501', address: 'customer-2', shippingMethod: 'flat_rate', coupon: 'bench-single', couponPercent: 'bench-percent' },
  };
  for (const [platform, handles] of Object.entries(samples)) {
    const parsed = parseHandleManifest({
      version: 1,
      platform,
      handles: Object.fromEntries(Object.entries(handles).map(([key, value]) => [key, { handle: value }])),
    });
    const result = validateHandleManifest(parsed, { platform });
    assert.equal(result.valid, true, `${platform}: ${result.errors.join('; ')}`);
  }
});

test('default manifest carries the canonical logical handles for mock mode', () => {
  const parsed = defaultHandleManifest('mock');
  assert.equal(parsed.platform, 'mock');
  assert.equal(validateHandleManifest(parsed).valid, true);
  assert.equal(resolveHandle(parsed, 'product'), CANONICAL_HANDLE_DEFAULTS.product);
});

test('manifest maps onto per-VU state without leaking canonical keys', () => {
  const state = stateFromHandleManifest(parseHandleManifest(manifest), { customerEmail: 'c@example.invalid' });
  assert.deepEqual(state.productIds, ['prod_01']);
  assert.deepEqual(state.hotProductIds, ['prod_01']);
  assert.equal(state.orderId, 'order_01');
  assert.deepEqual(state.orderIds, ['order_01']);
  assert.equal(state.addressId, 'addr_01');
  assert.equal(state.shippingMethodId, 'ship_01');
  assert.equal(state.couponCode, 'BENCH-SINGLE');
  assert.equal(state.couponPercentCode, 'BENCH-PCT');
  assert.equal(state.customerEmail, 'c@example.invalid');

  const args = {
    productDetail: argsForOperation('productDetail', state),
    cartUpdate: argsForOperation('cartUpdate', state),
    coupon: argsForOperation('couponApply', state),
    checkout: argsForOperation('checkout', state),
    pay: argsForOperation('pay', state),
    orderRead: argsForOperation('orderRead', state),
  };
  assert.equal(args.productDetail[1].productId, 'prod_01');
  assert.equal(args.cartUpdate[1].lineId, null, 'no invented line id before cartAdd');
  assert.equal(args.coupon[1].code, 'BENCH-SINGLE');
  assert.equal(args.checkout[1].addressId, 'addr_01');
  assert.equal(args.checkout[1].shippingMethod, 'ship_01');
  assert.equal(args.pay[1].orderId, 'order_01');
  assert.equal(args.orderRead[1].orderId, 'order_01');
});

test('checkout result becomes the order handle for pay and orderRead', () => {
  const state = createSessionState({ orderIds: ['seeded-order'], orderId: 'seeded-order' });
  absorbRecord(state, { ok: true, operation: 'checkout', result: { id: 'created-order', orderNumber: '1' } });
  assert.equal(argsForOperation('pay', state)[1].orderId, 'created-order');
  assert.equal(argsForOperation('orderRead', state)[1].orderId, 'created-order');

  absorbRecord(state, { ok: true, operation: 'checkout', result: { orderId: 'woo-order', orderKey: 'wc-key' } });
  assert.equal(argsForOperation('pay', state)[1].orderKey, 'wc-key');
});

test('a failed checkout never replaces the order handle', () => {
  const state = createSessionState({ orderIds: ['seeded-order'] });
  absorbRecord(state, { ok: false, operation: 'checkout', result: { id: 'half-created' } });
  assert.equal(argsForOperation('orderRead', state)[1].orderId, 'seeded-order');
});
