import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { stateFromHandleManifest, parseHandleManifest } from '../src/handles.js';
import { argsForOperation, absorbRecord, createSessionState } from '../src/session.js';
import { argsForOperationPool, productIdForPool } from '../src/operation-args.js';
import { normalizePaymentResult, PAYMENT_STEPS } from '../src/payment.js';
import {
  normalizeAdminResult, ADMIN_LOGICAL_READS, ADMIN_LOGICAL_MUTATIONS, ADMIN_PAGE_SIZE,
} from '../src/admin.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

const manifest = parseHandleManifest({
  version: 1,
  platform: 'mock',
  handles: {
    product: { handle: 'cold-product' },
    hotProduct: { handle: 'hot-product' },
    order: { handle: 'order-1' },
    address: { handle: 'address-1' },
    shippingMethod: { handle: 'shipping-1' },
    coupon: { handle: 'COUPON-1' },
    couponPercent: { handle: 'COUPON-PCT' },
  },
});

test('product pool selects the hot handle from the manifest', () => {
  const state = stateFromHandleManifest(manifest);
  assert.deepEqual(state.productIds, ['cold-product']);
  assert.deepEqual(state.hotProductIds, ['hot-product']);
  assert.equal(productIdForPool(state, 'cold'), 'cold-product');
  assert.equal(productIdForPool(state, 'hot'), 'hot-product');

  assert.equal(argsForOperationPool('productDetail', state, { productPool: 'hot' })[1].productId, 'hot-product');
  assert.equal(argsForOperationPool('cartAdd', state, { productPool: 'hot' })[1].productId, 'hot-product');
  assert.equal(argsForOperationPool('checkout', state, { productPool: 'hot' })[1].productId, 'hot-product');
  assert.equal(argsForOperationPool('cartAdd', state, { productPool: 'cold' })[1].productId, 'cold-product');
});

test('admin arguments use one logical read and one logical mutation', () => {
  const state = stateFromHandleManifest(manifest);
  const read = argsForOperationPool('adminRead', state);
  assert.equal(read[1].resource, ADMIN_LOGICAL_READS[0]);
  assert.equal(read[1].first, ADMIN_PAGE_SIZE);
  const mutate = argsForOperation('adminMutate', state);
  assert.equal(mutate[1].action, ADMIN_LOGICAL_MUTATIONS[0]);
  assert.equal(mutate[1].targetId, 'order-1');
});

test('checkout keeps the created order for pay and orderRead', () => {
  const state = createSessionState({ orderIds: ['seeded'], orderId: 'seeded' });
  absorbRecord(state, { ok: true, operation: 'checkout', result: { orderId: 'created', incrementId: 'BENCH-ORD-2' } });
  assert.equal(state.orderId, 'created');
  assert.equal(argsForOperation('pay', state)[1].orderId, 'created');
});

test('payment normalization exposes the same logical steps on every platform shape', () => {
  assert.deepEqual([...PAYMENT_STEPS], ['intent', 'capture', 'verify']);
  const shapes = {
    cartwright: { orderId: 7, intent: true, captured: true, verified: true, paymentId: 'pay-1' },
    medusa: { orderId: 'order_1', intent: true, captured: true, verified: true, paymentId: 'pay_1' },
    saleor: { orderId: 'T3JkZXI6MQ==', intent: true, transactionId: 'tx-1', captured: true, verified: true, amount: 10 },
    bagisto: { orderId: 9, intent: true, captured: false, verified: true, naReason: 'offline_cash_on_delivery' },
    woocommerce: { orderId: 11, captured: true, alreadyPaid: true, verified: true, status: 'processing' },
  };
  for (const [platform, raw] of Object.entries(shapes)) {
    const normalized = normalizePaymentResult(raw);
    assert.equal(normalized.payment.intent, true, `${platform} intent`);
    assert.equal(normalized.payment.verify, true, `${platform} verify`);
    if (platform === 'bagisto') {
      // Offline COD genuinely has no capture; the N/A is explicit, not silent.
      assert.equal(normalized.payment.capture, false, `${platform} capture`);
      assert.equal(normalized.payment['n/a'], 'offline_cash_on_delivery');
    } else {
      assert.equal(normalized.payment.capture, true, `${platform} capture`);
      assert.equal(normalized.payment['n/a'], null, `${platform} n/a`);
    }
  }
});

test('admin normalization collapses native payloads into one envelope', () => {
  const saleor = normalizeAdminResult('adminRead', {
    resource: 'orders', items: [{ id: 1 }], pageInfo: { hasNextPage: false, endCursor: null }, totalCount: 1,
  }, { resource: 'orders' });
  const medusa = normalizeAdminResult('adminRead', {
    resource: 'orders', data: { orders: [{ id: 2 }], count: 1, limit: 20, offset: 0 },
  }, { resource: 'orders' });
  const bagisto = normalizeAdminResult('adminRead', {
    resource: 'orders', status: 200, data: { records: [{ id: 3 }], meta: { total: 1 } },
  }, { resource: 'orders' });
  const woo = normalizeAdminResult('adminRead', {
    resource: 'orders', status: 200, data: [{ id: 4 }], total: 1, totalPages: 1,
  }, { resource: 'orders' });
  const cartwright = normalizeAdminResult('adminRead', {
    resource: 'orders', status: 200, contentType: 'text/html', body: '<html>orders</html>',
  }, { resource: 'orders' });

  for (const [platform, envelope] of Object.entries({ saleor, medusa, bagisto, woo, cartwright })) {
    assert.equal(envelope.operation, 'adminRead', platform);
    assert.equal(envelope.resource, 'orders', platform);
    assert.ok(Array.isArray(envelope.items), platform);
    assert.equal(typeof envelope.total, 'number', platform);
    assert.equal(typeof envelope.hasNextPage, 'boolean', platform);
  }
  assert.deepEqual(saleor.items, [{ id: 1 }]);
  assert.deepEqual(woo.items, [{ id: 4 }]);
  assert.equal(woo.total, 1);
  assert.equal(cartwright.shape, 'object');

  const mutation = normalizeAdminResult('adminMutate', { action: 'order.cancel', status: 200, ok: true }, {
    action: 'order.cancel', targetId: 'order-1',
  });
  assert.equal(mutation.targetId, 'order-1');
  assert.equal(mutation.ok, true);
});

test('Bagisto places the order in checkout and groups variants under a parent', () => {
  const adapter = readFileSync(resolve(REPO, 'adapters/bagisto/adapter.js'), 'utf8');
  const start = adapter.indexOf('async function checkout(');
  const end = adapter.indexOf('async function latestOrderId(');
  assert.ok(start > 0 && end > start, 'checkout region exists');
  const checkoutSource = adapter.slice(start, end);
  assert.match(checkoutSource, /placeOrder\(/, 'checkout places the order');
  assert.match(checkoutSource, /orderId:/, 'checkout returns an order handle');

  const payStart = adapter.indexOf('async function pay(');
  const payEnd = adapter.indexOf('async function orderRead(');
  const paySource = adapter.slice(payStart, payEnd);
  assert.match(paySource, /p\.orderId/, 'pay reuses the checkout order');
  assert.match(paySource, /naReason: 'offline_cash_on_delivery'/, 'pay declares the honest capture N/A');

  const seeder = readFileSync(resolve(REPO, 'adapters/bagisto/fixtures/BenchDatasetSeeder.php'), 'utf8');
  assert.match(seeder, /'type' => 'configurable'/, 'a configurable parent is seeded');
  assert.match(seeder, /'parent_id' => \$parentIds\[\$parentSku\]/, 'children point at the parent');
});

test('WooCommerce implements the shared admin mutation', () => {
  const adapter = readFileSync(resolve(REPO, 'adapters/woocommerce/adapter.js'), 'utf8');
  assert.match(adapter, /case "order\.cancel":/);
  assert.match(adapter, /status: "cancelled"/);
});
