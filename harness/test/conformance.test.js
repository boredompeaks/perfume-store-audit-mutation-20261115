import test from 'node:test';
import assert from 'node:assert/strict';
import { checkAdapter, normalizeAdapterModule, createMockFetch, mockResponse, createMockCtx } from '../src/conformance.js';
import { createMockAdapter } from '../src/mock-adapter.js';

test('mock adapter passes conformance in mock mode', async () => {
  const report = await checkAdapter({ platform: 'mock', exercise: true });
  assert.equal(report.ok, true, JSON.stringify(report.checks.filter((entry) => entry.status === 'fail')));
  assert.equal(report.summary.fail, undefined);
  assert.ok(report.exercised.length >= 5);
  assert.equal(report.tagging.complete, true);
  assert.ok(report.tagging.total > 0);
});

test('missing required operation fails unless declared N/A', async () => {
  const partial = { operations: { init: async () => ({}) } };
  const report = await checkAdapter({ platform: 'x', module: partial, manifest: { platform: 'x', operations: {} } });
  assert.equal(report.ok, false);
  assert.ok(report.checks.some((entry) => entry.id === 'required-operations' && entry.status === 'fail'));

  const declared = await checkAdapter({
    platform: 'x',
    module: partial,
    manifest: {
      platform: 'x',
      operations: Object.fromEntries(
        ['seed', 'reset', 'login', 'logout', 'catalogList', 'productDetail', 'search', 'cartAdd', 'cartUpdate', 'cartRemove', 'couponApply', 'checkout', 'pay', 'orderRead', 'adminRead', 'adminMutate', 'invariants']
          .map((name) => [name, { status: 'unsupported', reason: 'mock' }]),
      ),
    },
  });
  assert.ok(declared.checks.find((entry) => entry.id === 'required-operations').status === 'pass');
});

test('manifest platform mismatch and invalid statuses fail', async () => {
  const report = await checkAdapter({
    platform: 'saleor',
    module: { init: async () => ({}) },
    manifest: { platform: 'medusa', operations: { init: { status: 'maybe' } } },
  });
  assert.ok(report.checks.some((entry) => entry.id === 'capabilities-platform' && entry.status === 'fail'));
  assert.ok(report.checks.some((entry) => entry.id === 'capabilities-status' && entry.status === 'fail'));
});

test('source hygiene flags secret literals and missing tagging hooks', async () => {
  const secret = await checkAdapter({
    platform: 'x',
    module: {},
    source: "const password = 'hunter2'; const key = 'REDACTED';",
  });
  assert.ok(secret.checks.some((entry) => entry.id === 'source-hygiene' && entry.status === 'fail'));
  assert.ok(secret.checks.some((entry) => entry.id === 'tagging-hooks' && entry.status === 'fail'));

  const clean = await checkAdapter({
    platform: 'x',
    module: {},
    source: 'ctx.tag({family:"f",operation:"o",route:"r",step:"s"}); const res = await ctx.fetch(url);',
  });
  assert.ok(clean.checks.some((entry) => entry.id === 'source-hygiene' && entry.status === 'pass'));
  assert.ok(clean.checks.some((entry) => entry.id === 'tagging-hooks' && entry.status === 'pass'));
});

test('direct node transport is reported, not exercised', async () => {
  const report = await checkAdapter({
    platform: 'x',
    module: { init: async () => ({}) },
    source: "import http from 'node:http'; ctx.tag({family:'f',operation:'o',route:'r',step:'s'});",
    exercise: true,
  });
  assert.ok(report.checks.some((entry) => entry.id === 'transport' && entry.status === 'warn'));
  assert.ok(report.checks.some((entry) => entry.id === 'mock-exercise' && entry.status === 'skip'));
});

test('normalization accepts ESM default exports, namespaces and CJS objects', () => {
  const esmDefault = normalizeAdapterModule({ default: { operations: { init() {} }, PLATFORM: 'p' } }, 'x');
  assert.equal(esmDefault.platform, 'p');
  assert.equal(typeof esmDefault.operations.init, 'function');

  const namespace = normalizeAdapterModule({ PLATFORM: 'q', init() {}, catalogList() {} }, 'x');
  assert.equal(namespace.platform, 'q');
  assert.equal(typeof namespace.operations.catalogList, 'function');

  const cjs = normalizeAdapterModule({ platform: 'r', operations: { init() {} }, adapter: {} }, 'x');
  assert.equal(cjs.platform, 'r');
  assert.equal(typeof cjs.operations.init, 'function');
});

test('mock fetch answers REST and GraphQL without a socket', async () => {
  const fetch = createMockFetch();
  const rest = await fetch('http://127.0.0.1:8080/wp-json/', { method: 'GET' });
  const restBody = await rest.json();
  assert.ok(restBody.namespaces.includes('wc/store'));

  const gql = await fetch('http://127.0.0.1:8080/graphql/', {
    method: 'POST',
    body: JSON.stringify({ query: 'query X { products(first: 2) { edges { node { id } } } shop { name } }' }),
  });
  const gqlBody = await gql.json();
  assert.ok(Array.isArray(gqlBody.data.products.edges));
  assert.ok(gqlBody.data.shop);

  const headers = mockResponse({}).headers;
  assert.equal(headers.get('content-type'), 'application/json');
  assert.equal(headers.get('nonce'), 'mock-nonce');
  assert.deepEqual(headers.getSetCookie(), []);
});

test('mock ctx exposes the full adapter bridge', () => {
  const adapter = createMockAdapter();
  const ctx = createMockCtx({ adapter });
  assert.equal(ctx.baseUrl, 'http://127.0.0.1:8080');
  assert.equal(typeof ctx.tag, 'function');
  assert.equal(typeof ctx.http, 'function');
  assert.equal(typeof ctx.fetch, 'function');
  assert.equal(typeof ctx.runFixture, 'function');
  assert.equal(typeof ctx.db.query, 'function');
  assert.equal(typeof ctx.runSql, 'function');
  assert.equal(typeof ctx.sql, 'function');
  assert.equal(typeof ctx.readFile, 'function');
  assert.equal(ctx.publishableKey, 'mock-publishable-key');
});
