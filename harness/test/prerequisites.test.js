import test from 'node:test';
import assert from 'node:assert/strict';

import { prerequisiteOperations, noteFailedOperation } from '../src/prerequisites.js';
import {
  absorbRecord, argsForOperation, createSessionState, createVuStateStore,
  customerIdentityForVu, staffIdentityForVu,
} from '../src/session.js';

const ops = (operation, state) => prerequisiteOperations(operation, state).map((step) => step.operation);

test('cart dependent operations prime a login and a line when this VU has none', () => {
  assert.deepEqual(ops('cartUpdate', {}), ['login', 'cartAdd']);
  assert.deepEqual(ops('cartRemove', {}), ['login', 'cartAdd']);
  assert.deepEqual(ops('cartUpdate', { lineId: 9 }), ['login'], 'a line without a session still needs the owner');
  assert.deepEqual(ops('cartRemove', { lineId: 9 }), ['login']);
  assert.deepEqual(ops('cartUpdate', { lineId: 9, session: { token: 't' } }), []);
  assert.deepEqual(ops('cartRemove', { lineId: 9, session: { token: 't' } }), []);
  assert.deepEqual(ops('cartAdd', {}), ['login'], 'cartAdd mutates the session cart');
  assert.deepEqual(ops('cartAdd', { session: { token: 't' } }), []);
  assert.deepEqual(ops('couponApply', {}), ['login']);
  assert.deepEqual(ops('couponApply', { session: { token: 't' } }), []);
  assert.deepEqual(ops('checkout', {}), ['login', 'cartAdd'], 'checkout needs an identity and a line');
  assert.deepEqual(ops('checkout', { lineId: 9 }), ['login']);
  assert.deepEqual(ops('checkout', { lineId: 9, session: { token: 't' } }), []);
});

test('pay and orderRead prime a line and a checkout when no VU order exists', () => {
  for (const operation of ['pay', 'orderRead']) {
    assert.deepEqual(ops(operation, { orderId: 'seeded' }), ['login', 'cartAdd', 'checkout'],
      'a seeded handle is not an in-VU order');
    assert.deepEqual(ops(operation, { lineId: 9 }), ['login', 'checkout']);
    assert.deepEqual(ops(operation, { lineId: 9, session: { token: 't' } }), ['checkout']);
    assert.deepEqual(ops(operation, { orderId: 'owned', orderReady: true }), []);
    assert.deepEqual(ops(operation, { orderReady: true }), ['login', 'cartAdd', 'checkout'],
      'readiness without an order handle still primes');
  }
});

test('refresh primes a login when the VU has no session', () => {
  assert.deepEqual(ops('refresh', {}), ['login']);
  assert.deepEqual(ops('refresh', { session: { access: 'token' } }), []);
});

test('cart and order handles stay current after real results', () => {
  const state = createSessionState();
  absorbRecord(state, { ok: true, operation: 'cartAdd', result: { id: 10, items: [{ id: 99 }] } });
  assert.equal(state.lineId, 99, 'the cart response carries the live line id');

  absorbRecord(state, { ok: true, operation: 'cartRemove', result: { id: 10, items: [] } });
  assert.equal(state.lineId, null, 'a removed line is no longer addressable');

  state.cartId = 10;
  absorbRecord(state, { ok: true, operation: 'checkout', result: { id: 7, orderNumber: '1' } });
  assert.equal(state.orderId, 7);
  assert.equal(state.orderReady, true);
  assert.equal(state.lineId, null, 'placing an order consumes the cart line');
  assert.equal(state.cartId, null, 'a completed cart is not reused');

  absorbRecord(state, { ok: true, operation: 'orderRead', result: { id: 7 } });
  assert.equal(state.orderReady, true);
});

test('a register result without a credential never becomes the session', () => {
  const state = createSessionState();
  absorbRecord(state, { ok: true, operation: 'register', result: { registered: true, user: { id: 1 } } });
  assert.equal(state.session, null, 'registration does not sign the VU in');
  absorbRecord(state, { ok: true, operation: 'login', result: { access: 'token-1' } });
  assert.deepEqual(state.session, { access: 'token-1' });
});

test('failed dependent operations drop the stale prerequisite', () => {
  const state = { lineId: 9, orderReady: true, orderId: 7 };
  noteFailedOperation(state, 'cartUpdate');
  assert.equal(state.lineId, null);
  noteFailedOperation(state, 'orderRead');
  assert.equal(state.orderReady, false);
  assert.equal(state.orderId, 7, 'the handle itself is never overwritten by a failure');
});

test('staff identities are deterministic, unique per VU and never reused', () => {
  const pool = Array.from({ length: 128 }, (_, index) => ({
    username: `bench-staff-${String(index + 1).padStart(4, '0')}`,
    totpSecret: `SECRET-${index + 1}`,
  }));
  const base = { staffPool: pool };
  const store = createVuStateStore();
  const seen = new Set();
  for (let vu = 1; vu <= 128; vu += 1) {
    const state = store.get(String(vu), base);
    assert.deepEqual(state.staffIdentity, pool[vu - 1]);
    seen.add(state.staffIdentity.username);
  }
  assert.equal(seen.size, 128, 'no identity is shared between VUs');
  assert.deepEqual(store.get('7', base).staffIdentity, pool[6], 'same VU always resolves the same identity');
  assert.equal(store.get('129', base).staffIdentity, null, 'pool exhaustion never reuses an identity');
  assert.equal(staffIdentityForVu(pool, 0), null);
  assert.equal(staffIdentityForVu(pool, 'not-a-vu'), null);

  const args = argsForOperation('adminRead', store.get('5', base));
  assert.equal(args[1].staff.username, 'bench-staff-0005');
  assert.equal(argsForOperation('adminMutate', store.get('5', base))[1].staff.username, 'bench-staff-0005');
});

test('customer identities are deterministic, unique per VU and separate from staff', () => {
  const customerPool = Array.from({ length: 128 }, (_, index) => ({
    email: `bench-customer-${String(index).padStart(5, '0')}@example.invalid`,
    id: `customer-${index}`,
  }));
  const staffPool = Array.from({ length: 128 }, (_, index) => ({
    username: `bench-staff-${String(index + 1).padStart(4, '0')}`,
    totpSecret: `SECRET-${index + 1}`,
  }));
  const base = { customerPool, staffPool };
  const store = createVuStateStore();
  const seen = new Set();
  for (let vu = 1; vu <= 128; vu += 1) {
    const state = store.get(String(vu), base);
    assert.deepEqual(state.customerIdentity, customerPool[vu - 1]);
    seen.add(state.customerIdentity.email);
    // The admin identity is a different pool: a customer login never consumes it.
    assert.deepEqual(state.staffIdentity, staffPool[vu - 1]);
    assert.notEqual(state.customerIdentity.email, state.staffIdentity.username);
  }
  assert.equal(seen.size, 128, 'no customer identity is shared between VUs');
  assert.deepEqual(store.get('7', base).customerIdentity, customerPool[6], 'same VU always resolves the same customer');
  assert.equal(store.get('129', base).customerIdentity, null, 'pool exhaustion never reuses an identity');
  assert.equal(customerIdentityForVu(customerPool, 0), null);

  const args = argsForOperation('login', store.get('5', base));
  assert.equal(args[0].user.email, 'bench-customer-00004@example.invalid');
  assert.equal(args[0].email, 'bench-customer-00004@example.invalid');

  const register = argsForOperation('register', store.get('5', base))[0];
  assert.match(register.user.email, /^bench\+.+@example\.invalid$/, 'register creates a new account');
  assert.notEqual(register.user.email, customerPool[4].email, 'register never reuses the VU identity');

  const exhausted = argsForOperation('login', store.get('129', base))[0];
  assert.equal(exhausted.email, undefined, 'an exhausted pool never falls back to a shared identity');
  assert.equal(exhausted.user.email, undefined);
});
