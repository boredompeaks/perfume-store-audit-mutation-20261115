'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const {
  AUTH_RETRY_POLICY,
  DEFAULT_PAGE_SIZE,
  collectHttpStatuses,
  createDriverServer,
  listen,
  sessionForOperation,
} = require('../adapter-driver');

function fairnessAdapter() {
  return {
    operations: {
      login: async () => ({ accessToken: 'a', refreshToken: 'r', kind: 'customer' }),
      inspectSession: async (ctx, session) => ({
        session,
        hasRefresh: Boolean(session && Object.prototype.hasOwnProperty.call(session, 'refreshToken')),
      }),
      refresh: async (ctx, session) => ({ refreshed: Boolean(session && session.refreshToken) }),
      inspectCtxSession: async (ctx) => ({
        hasRefresh: Boolean(ctx.session && Object.prototype.hasOwnProperty.call(ctx.session, 'refreshToken')),
      }),
      taggedFailure: async (ctx) => {
        ctx.tag({ family: ctx.family, operation: 'taggedFailure', route: 'GET /fail', step: 'request' });
        ctx.onResponse({ operation: 'taggedFailure', route: 'GET /fail', step: 'request', status: 503 });
        return { tolerated: true };
      },
      throw503: async () => {
        const error = new Error('upstream unavailable');
        error.code = 'UPSTREAM';
        error.status = 503;
        throw error;
      },
      pageSize: async (ctx) => ctx.pageSize,
    },
  };
}

async function startServer(t) {
  const server = createDriverServer({
    platform: 'fake',
    baseUrl: 'http://127.0.0.1:8080',
    quiet: true,
    loadAdapter: async () => fairnessAdapter(),
  });
  await listen(server, { host: '127.0.0.1', port: 0 });
  t.after(() => server.closeGracefully({ timeoutMs: 1000 }));
  return server;
}

function dispatch(server, body) {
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
    req.end(JSON.stringify({ platform: 'fake', family: 'checkout', vuId: 'vu-1', ...body }));
  });
}

test('collectHttpStatuses keeps request statuses and only adds an unrecorded thrown status', () => {
  assert.deepEqual(collectHttpStatuses([]), []);
  assert.deepEqual(collectHttpStatuses([], { error: { status: 503 } }), [503]);
  assert.deepEqual(collectHttpStatuses([{ status: 503 }, { status: 200 }], { error: { status: 503 } }), [503, 200]);
  assert.deepEqual(collectHttpStatuses([{ status: 200 }], { error: { status: 500 } }), [200, 500]);
  assert.deepEqual(collectHttpStatuses([], { result: { status: 502 } }), [502], 'tolerated 5xx in a result');
  assert.deepEqual(collectHttpStatuses([], { result: { status: 200 } }), [], '2xx results are not 5xx evidence');
});

test('adapter 5xx errors cross the driver boundary as SLO input', async (t) => {
  const server = await startServer(t);
  const response = await dispatch(server, { operation: 'throw503' });
  assert.equal(response.status, 200);
  assert.equal(response.json.error.status, 503);
  assert.deepEqual(response.json.httpStatuses, [503]);
  assert.deepEqual(response.json.retry, AUTH_RETRY_POLICY);
});

test('onResponse status merges into the request record instead of duplicating it', async (t) => {
  const server = await startServer(t);
  const response = await dispatch(server, { operation: 'taggedFailure' });
  assert.equal(response.status, 200);
  assert.equal(response.json.requests.length, 1);
  assert.equal(response.json.requests[0].status, 503);
  assert.deepEqual(response.json.httpStatuses, [503]);
});

test('auth refresh credentials are hidden from workload calls but not from refresh', async (t) => {
  const server = await startServer(t);
  const login = await dispatch(server, { operation: 'login', args: [{ user: { email: 'a@example.invalid' } }] });
  assert.equal(login.json.result.refreshToken, 'r');

  const workload = await dispatch(server, { operation: 'inspectSession', args: [null, {}] });
  assert.equal(workload.json.result.hasRefresh, false, 'workload call cannot trigger a hidden refresh retry');

  const ctxAlias = await dispatch(server, { operation: 'inspectCtxSession', args: [null, {}] });
  assert.equal(ctxAlias.json.result.hasRefresh, false, 'the ctx.session alias is hidden too');

  const refresh = await dispatch(server, { operation: 'refresh', args: [null] });
  assert.equal(refresh.json.result.refreshed, true, 'the explicit refresh operation keeps the real handle');
});

test('the driver applies the documented page size when the payload omits one', async (t) => {
  const server = await startServer(t);
  const fallback = await dispatch(server, { operation: 'pageSize' });
  assert.equal(fallback.json.result, DEFAULT_PAGE_SIZE);

  const requested = await dispatch(server, { operation: 'pageSize', pageSize: 24 });
  assert.equal(requested.json.result, 24);
});

test('sessionForOperation preserves the prototype and does not mutate the handle', () => {
  class Session {
    constructor() {
      this.accessToken = 'a';
      this.refreshToken = 'r';
    }
    kind() { return 'customer'; }
  }
  const session = new Session();
  const view = sessionForOperation('catalogList', session);
  assert.equal(view.refreshToken, undefined);
  assert.equal(view.accessToken, 'a');
  assert.equal(view.kind(), 'customer');
  assert.equal(session.refreshToken, 'r');
  assert.equal(sessionForOperation('refresh', session), session);
});
