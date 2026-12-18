import test from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE, normalizePagination, absorbPagination } from '../src/pagination.js';
import {
  argsForOperation, absorbRecord, createSessionState,
} from '../src/session.js';
import { argsForOperationPool } from '../src/operation-args.js';
import { classifyError, isExpectedNegativeStatus, OUTCOMES } from '../src/classify.js';

test('pagination has one documented default and every adapter alias', () => {
  const page = normalizePagination();
  assert.equal(DEFAULT_PAGE_SIZE, 20);
  assert.equal(page.pageSize, DEFAULT_PAGE_SIZE);
  assert.equal(page.page, 1);
  assert.equal(page.cursor, null);
  assert.equal(page.offset, 0);
  for (const alias of ['limit', 'perPage', 'per_page', 'first']) {
    assert.equal(page[alias], DEFAULT_PAGE_SIZE, alias);
  }

  const named = normalizePagination({ first: 24 });
  assert.equal(named.pageSize, 24);
  assert.equal(named.limit, 24);
  assert.equal(named.perPage, 24);
  assert.equal(named.per_page, 24);
  assert.equal(named.first, 24);

  assert.equal(normalizePagination({ pageSize: MAX_PAGE_SIZE + 1 }).pageSize, MAX_PAGE_SIZE);
});

test('numeric cursors are page numbers; opaque cursors keep the tracked page', () => {
  const numeric = normalizePagination({ cursor: '3' });
  assert.equal(numeric.page, 3);
  assert.equal(numeric.offset, 2 * DEFAULT_PAGE_SIZE);

  const opaque = normalizePagination({ cursor: 'eyJvZmZzZXQiOjIwfQ==', page: 2 });
  assert.equal(opaque.page, 2);
  assert.equal(opaque.cursor, 'eyJvZmZzZXQiOjIwfQ==');
  assert.equal(opaque.offset, DEFAULT_PAGE_SIZE);

  const state = { page: 1, cursor: null };
  absorbPagination(state, { nextCursor: 'eyJvZmZzZXQiOjIwfQ==' });
  assert.equal(state.cursor, 'eyJvZmZzZXQiOjIwfQ==');
  assert.equal(state.page, 2);
  absorbPagination(state, { items: [] });
  assert.equal(state.cursor, 'eyJvZmZzZXQiOjIwfQ==', 'a result without pagination fields does not reset the cursor');
  absorbPagination(state, { nextCursor: null });
  assert.equal(state.cursor, null);
  assert.equal(state.page, 1);
});

test('list operation arguments carry the shared pagination and advance the cursor', () => {
  const state = createSessionState({ customerEmail: 'c@example.invalid' });
  const first = argsForOperation('catalogList', state)[1];
  assert.equal(first.page, 1);
  assert.equal(first.pageSize, DEFAULT_PAGE_SIZE);
  assert.equal(first.first, DEFAULT_PAGE_SIZE);
  assert.equal(first.limit, DEFAULT_PAGE_SIZE);

  absorbRecord(state, { ok: true, operation: 'catalogList', result: { nextCursor: 2 } });
  const second = argsForOperation('catalogList', state)[1];
  assert.equal(second.cursor, 2);
  assert.equal(second.page, 2);
  assert.equal(second.offset, DEFAULT_PAGE_SIZE);
});

test('admin reads use the same pagination aliases at the admin page size', () => {
  const state = createSessionState({});
  const admin = argsForOperationPool('adminRead', state)[1];
  assert.equal(admin.resource, 'orders');
  assert.equal(admin.first, 20);
  assert.equal(admin.limit, 20);
  assert.equal(admin.per_page, 20);
  assert.equal(admin.page, 1);
});

test('auth arguments satisfy nested and flat adapter signatures', () => {
  const state = createSessionState({
    customerEmail: 'bench@example.invalid',
    customerUsername: 'bench-user',
    customerLogin: 'bench-login',
    customerPassword: 'bench-secret',
  });

  const login = argsForOperation('login', state)[0];
  assert.deepEqual(login.user, {
    email: 'bench@example.invalid',
    username: 'bench-user',
    login: 'bench-login',
    password: 'bench-secret',
  });
  assert.equal(login.email, 'bench@example.invalid');
  assert.equal(login.username, 'bench-user');
  assert.equal(login.login, 'bench-login');
  assert.equal(login.password, 'bench-secret');

  const register = argsForOperation('register', state)[0];
  assert.match(register.user.email, /^bench\+.+@example\.invalid$/);
  assert.ok(register.user.password);
  assert.equal(register.email, register.user.email);
  assert.equal(register.password, register.user.password);

  const forgot = argsForOperation('forgotPassword', state)[0];
  assert.equal(forgot.user.email, 'bench@example.invalid');
  assert.equal(forgot.email, 'bench@example.invalid');
  assert.equal(forgot.user.password, undefined, 'a reset request never carries a password');
  assert.equal(forgot.password, undefined);
});

test('equivalent client rejections classify the same on every adapter shape', () => {
  const plain422 = new Error('cart rejected');
  plain422.status = 422;
  const marked422 = new Error('cart rejected');
  marked422.name = 'ExpectedNegativeError';
  marked422.status = 422;
  const saleor404 = new Error('not found');
  saleor404.status = 404;

  for (const [error, outcome] of [
    [plain422, OUTCOMES.EXPECTED_NEGATIVE],
    [marked422, OUTCOMES.EXPECTED_NEGATIVE],
    [saleor404, OUTCOMES.EXPECTED_NEGATIVE],
  ]) {
    assert.equal(classifyError(error).outcome, outcome);
    assert.equal(classifyError(error).expected, true);
  }
  assert.equal(isExpectedNegativeStatus(422), true);
  assert.equal(isExpectedNegativeStatus(404), true);
  assert.equal(isExpectedNegativeStatus(401), false);
  assert.equal(isExpectedNegativeStatus(403), false);
  assert.equal(isExpectedNegativeStatus(429), false);

  const auth = new Error('unauthorized');
  auth.status = 401;
  assert.equal(classifyError(auth).outcome, OUTCOMES.AUTH_ERROR);
  const throttled = new Error('slow down');
  throttled.status = 429;
  assert.equal(classifyError(throttled).outcome, OUTCOMES.RATE_LIMITED);
  const server = new Error('boom');
  server.status = 503;
  assert.equal(classifyError(server).outcome, OUTCOMES.UNEXPECTED_ERROR);
});
