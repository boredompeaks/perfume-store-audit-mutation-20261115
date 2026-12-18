'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { createDriverServer, listen } = require('../adapter-driver');

function sessionAdapter() {
  return {
    operations: {
      init: async (ctx) => {
        ctx.tag({ family: 'lifecycle', operation: 'init', route: '/health', step: 'probe' });
        return { family: ctx.family };
      },
      login: async (ctx, credentials) => ({ token: `tok-${credentials.user.email}`, kind: 'customer' }),
      cartAdd: async (ctx, session) => {
        ctx.state.count = (ctx.state.count || 0) + 1;
        return { session: session?.token ?? null, count: ctx.state.count, lineId: 'line-1' };
      },
      checkout: async (ctx, session) => ({ session: session?.token ?? null, orderId: 'ord-1' }),
      pay: async (ctx, session, params) => ({ session: session?.token ?? null, orderId: params.orderId }),
      adminRead: async (ctx, session) => ({ session: session?.token ?? null }),
    },
  };
}

async function startServer(t) {
  const server = createDriverServer({
    platform: 'fake',
    baseUrl: 'http://127.0.0.1:8080',
    quiet: true,
    loadAdapter: async () => sessionAdapter(),
  });
  await listen(server, { host: '127.0.0.1', port: 0 });
  t.after(() => server.closeGracefully({ timeoutMs: 1000 }));
  return server;
}

function request(server, body) {
  const { port } = server.address();
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method: 'POST', path: '/dispatch', headers: { 'content-type': 'application/json' } },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode, text, json: text ? JSON.parse(text) : null });
        });
      },
    );
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

function dispatch(server, vuId, operation, args = []) {
  return request(server, { platform: 'fake', operation, vuId, sessionId: vuId, family: 'checkout', args });
}

test('a login handle and state are reused per VU and isolated between VUs', async (t) => {
  const server = await startServer(t);
  const login = await dispatch(server, 'vu-1', 'login', [{ user: { email: 'a@example.invalid' } }]);
  assert.equal(login.json.result.token, 'tok-a@example.invalid');

  const first = await dispatch(server, 'vu-1', 'cartAdd', [null, {}]);
  assert.equal(first.json.result.session, 'tok-a@example.invalid');
  assert.equal(first.json.result.count, 1);

  const second = await dispatch(server, 'vu-1', 'cartAdd', [null, {}]);
  assert.equal(second.json.result.session, 'tok-a@example.invalid', 'session survives the next dispatch');
  assert.equal(second.json.result.count, 2, 'ctx.state survives the next dispatch');

  const other = await dispatch(server, 'vu-2', 'cartAdd', [null, {}]);
  assert.equal(other.json.result.session, null, 'another VU never sees vu-1 session');
  assert.equal(other.json.result.count, 1, 'another VU never sees vu-1 state');
});

test('the session is reused by checkout, pay and admin, and ids are backfilled', async (t) => {
  const server = await startServer(t);
  await dispatch(server, 'vu-3', 'login', [{ user: { email: 'b@example.invalid' } }]);

  const checkout = await dispatch(server, 'vu-3', 'checkout', [null, {}]);
  assert.equal(checkout.json.result.session, 'tok-b@example.invalid');
  assert.equal(checkout.json.result.orderId, 'ord-1');

  const pay = await dispatch(server, 'vu-3', 'pay', [null, {}]);
  assert.equal(pay.json.result.session, 'tok-b@example.invalid');
  assert.equal(pay.json.result.orderId, 'ord-1', 'checkout order id is reused by pay');

  const admin = await dispatch(server, 'vu-3', 'adminRead', [null, { resource: 'orders' }]);
  assert.equal(admin.json.result.session, 'tok-b@example.invalid');

  const staleCopy = await dispatch(server, 'vu-3', 'pay', [{ token: 'stale-copy' }, {}]);
  assert.equal(staleCopy.json.result.session, 'tok-b@example.invalid', 'the stored VU handle wins over a degraded copy');
});

test('init probes are normalized to the setup family', async (t) => {
  const server = await startServer(t);
  const response = await dispatch(server, 'vu-4', 'init', []);
  assert.equal(response.status, 200);
  assert.equal(response.json.result.family, 'setup');
  assert.equal(response.json.requests[0].family, 'setup', 'adapter lifecycle tag is normalized');
  assert.equal(response.json.requests[0].operation, 'init');
});
