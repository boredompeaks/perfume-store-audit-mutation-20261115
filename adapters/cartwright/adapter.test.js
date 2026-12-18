'use strict';

/**
 * Focused unit tests for the Cartwright adapter's per-dispatch state.
 *
 * They run against a tiny local HTTP server (no Cartwright stack, no load) to
 * observe what the adapter actually sends:
 *   - product/variant resolution is never served from a process-wide cache;
 *   - sessions live in the dispatch ctx, not in a module singleton;
 *   - a staff/admin dispatch cannot overwrite a customer cart session.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const adapter = require('./adapter');

const PRODUCT_PATH = '/api/v1/store/products/bench-product-00001/';

function sendJson(res, status, body, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

function defaultHandler(req, res) {
  const url = new URL(req.url, 'http://cartwright.test');
  if (req.method === 'GET' && url.pathname === '/api/v1/store/cart/') {
    sendJson(res, 200, { id: 10, items: [] }, {
      'set-cookie': ['csrftoken=csrf-test; Path=/', 'sessionid=session-test; Path=/'],
    });
    return;
  }
  if (req.method === 'GET' && url.pathname === PRODUCT_PATH) {
    sendJson(res, 200, {
      id: 7,
      slug: 'bench-product-00001',
      name: 'Bench Product',
      variants: [
        { id: 70, name: 'Small', sku: 'BENCH-S', is_active: true },
        { id: 71, name: 'Large', sku: 'BENCH-L', is_active: true },
      ],
    });
    return;
  }
  if (req.method === 'GET' && url.pathname === '/api/v1/store/products/') {
    sendJson(res, 200, { count: 1, total_pages: 1, current_page: 1, results: [{ id: 7, slug: 'bench-product-00001' }] });
    return;
  }
  if (req.method === 'POST' && url.pathname === '/api/v1/store/cart/') {
    sendJson(res, 200, { id: 10, items: [{ id: 99, quantity: 1, product: { id: 7 } }] });
    return;
  }
  if (req.method === 'POST' && url.pathname === '/api/v1/account/login/') {
    sendJson(res, 200, { access: 'staff-token', user: { id: 2 } });
    return;
  }
  if (req.method === 'GET' && url.pathname === '/api/v1/admin/dashboard/') {
    sendJson(res, 200, { ok: true, page: 'dashboard' });
    return;
  }
  sendJson(res, 404, { detail: 'not found' });
}

async function withServer(fn) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      requests.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      defaultHandler(req, res);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    return await fn(`http://127.0.0.1:${port}`, requests);
  } finally {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

function makeCtx(apiUrl) {
  const requests = [];
  return {
    env: {},
    config: {
      apiUrl,
      customerUsername: 'bench-customer-00001',
      customerPassword: 'customer-test-password',
      staffUsername: 'bench-staff',
      staffPassword: 'staff-test-password',
      staffTotpSecret: '',
      guestEmail: 'bench-guest@example.invalid',
    },
    state: {},
    family: 'test',
    tag: (record) => requests.push(record),
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    requests,
  };
}

function count(requests, predicate) {
  return requests.filter(predicate).length;
}

test('product resolution is not cached across or within dispatches', async () => {
  await withServer(async (apiUrl, requests) => {
    const ctx = makeCtx(apiUrl);
    await adapter.productDetail(ctx, null, { productId: '1' });
    await adapter.productDetail(ctx, null, { productId: '1' });
    const other = makeCtx(apiUrl);
    await adapter.productDetail(other, null, { productId: '1' });

    assert.equal(count(requests, (entry) => entry.method === 'GET' && entry.url === PRODUCT_PATH), 3);
  });
});

test('cartAdd resolves the product and variant over HTTP on every dispatch', async () => {
  await withServer(async (apiUrl, requests) => {
    for (let index = 0; index < 2; index += 1) {
      await adapter.cartAdd(makeCtx(apiUrl), null, { productId: '1', qty: 1 });
    }

    assert.equal(count(requests, (entry) => entry.method === 'GET' && entry.url === PRODUCT_PATH), 2);
    const posts = requests.filter((entry) => entry.method === 'POST' && entry.url === '/api/v1/store/cart/');
    assert.equal(posts.length, 2);
    for (const post of posts) {
      assert.deepEqual(JSON.parse(post.body), { product_id: 7, quantity: 1, variant_id: 70 });
    }
  });
});

test('sessions are per dispatch, not module singletons', async () => {
  await withServer(async (apiUrl) => {
    const first = makeCtx(apiUrl);
    const second = makeCtx(apiUrl);
    await adapter.catalogList(first, null, {});
    await adapter.catalogList(second, null, {});

    assert.ok(first.state.sessions.guest);
    assert.ok(second.state.sessions.guest);
    assert.notEqual(first.state.sessions.guest, second.state.sessions.guest);
    assert.notEqual(first.state.sessions.guest.id, second.state.sessions.guest.id);
  });
});

test('admin uses a separate staff session and leaves the customer session intact', async () => {
  await withServer(async (apiUrl, requests) => {
    const ctx = makeCtx(apiUrl);
    const customer = {
      kind: 'customer',
      access: 'customer-token',
      cartId: 42,
      cartItemId: 43,
      cookies: { sessionid: 'customer-session' },
    };

    const result = await adapter.adminRead(ctx, customer, { resource: 'dashboard' });
    assert.equal(result.status, 200);

    assert.equal(customer.kind, 'customer');
    assert.equal(customer.access, 'customer-token');
    assert.equal(customer.cartId, 42);
    assert.equal(customer.cartItemId, 43);
    assert.deepEqual(customer.cookies, { sessionid: 'customer-session' });

    const staff = ctx.state.sessions.staff;
    assert.ok(staff);
    assert.notEqual(staff, customer);
    assert.equal(staff.kind, 'staff');
    assert.equal(staff.access, 'staff-token');
    assert.equal(ctx.state.sessions.guest, undefined);

    const adminGet = requests.find((entry) => entry.method === 'GET' && entry.url === '/api/v1/admin/dashboard/');
    assert.equal(adminGet.headers.authorization, 'Bearer staff-token');
  });
});

test('admin dispatches use the supplied per-VU staff identity', async () => {
  await withServer(async (apiUrl, requests) => {
    await adapter.adminRead(makeCtx(apiUrl), null, {
      resource: 'dashboard',
      staff: { username: 'bench-staff-0007', totpSecret: 'JBSWY3DPEHPK3PXP' },
    });
    const login = requests.find((entry) => entry.method === 'POST' && entry.url === '/api/v1/account/login/');
    assert.ok(login);
    const body = JSON.parse(login.body);
    assert.equal(body.username, 'bench-staff-0007');
    assert.match(body.totp, /^\d{6}$/);
  });
});

test('staff login is reused within a dispatch but not across dispatches', async () => {
  await withServer(async (apiUrl, requests) => {
    const ctx = makeCtx(apiUrl);
    await adapter.adminRead(ctx, null, { resource: 'dashboard' });
    await adapter.adminRead(ctx, null, { resource: 'dashboard' });
    const logins = (list) => count(list, (entry) => entry.method === 'POST' && entry.url === '/api/v1/account/login/');
    assert.equal(logins(requests), 1);

    await adapter.adminRead(makeCtx(apiUrl), null, { resource: 'dashboard' });
    assert.equal(logins(requests), 2);
  });
});
