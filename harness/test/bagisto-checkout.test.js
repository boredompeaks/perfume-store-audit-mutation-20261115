import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

import { createMockCtx, mockResponse } from '../src/conformance.js';

const require = createRequire(import.meta.url);
const bagisto = require('../../adapters/bagisto/adapter.js');

function bagistoFetch() {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const path = new URL(url).pathname;
    const method = String(init.method || 'GET').toUpperCase();
    calls.push({ method, path });
    if (path === '/api/customer/addresses') {
      return mockResponse({
        data: [{
          id: 1, first_name: 'Bench', last_name: 'Customer', email: 'bench@example.invalid',
          address: ['1 Bench Street'], city: 'Mumbai', state: 'MH', country: 'IN', postcode: '400001',
        }],
      });
    }
    if (path === '/api/checkout/onepage/addresses') return mockResponse({ data: {} });
    if (path === '/api/checkout/onepage/shipping-methods') return mockResponse({ data: {} });
    if (path === '/api/checkout/onepage/payment-methods') return mockResponse({ cart: { items: [] } });
    if (path === '/api/checkout/onepage/orders') return mockResponse({ redirect_url: '/checkout/order-received/1' });
    if (path === '/customer/account/orders') {
      return mockResponse({ records: [{ id: 42, increment_id: 'BENCH-ORD-42', status: 'processing', grand_total: 1010 }] });
    }
    return mockResponse({ message: 'ok' });
  };
  return { fetch, calls };
}

test('Bagisto checkout places the order and pay verifies it', async () => {
  const { fetch, calls } = bagistoFetch();
  const ctx = createMockCtx({ platform: 'bagisto', adapter: bagisto, fetchImpl: fetch, family: 'checkout' });
  const session = { kind: 'customer', cookies: new bagisto.CookieJar(), customer: { email: 'bench@example.invalid' } };

  const placed = await bagisto.adapter.checkout(ctx, session, { addressId: 1, shippingMethod: 'flatrate_flatrate' });
  assert.equal(placed.placed, true);
  assert.equal(placed.orderId, 42);
  assert.equal(placed.incrementId, 'BENCH-ORD-42');
  assert.ok(calls.some((call) => call.method === 'POST' && call.path === '/api/checkout/onepage/orders'), 'checkout placed the order');

  const before = calls.length;
  const paid = await bagisto.adapter.pay(ctx, session, { orderId: 42 });
  assert.equal(paid.orderId, 42);
  assert.equal(paid.captured, false, 'offline COD has no capture');
  assert.equal(paid.verified, true);
  assert.equal(paid.naReason, 'offline_cash_on_delivery');
  assert.ok(!calls.slice(before).some((call) => call.path === '/api/checkout/onepage/orders'), 'pay did not place a second order');
});
