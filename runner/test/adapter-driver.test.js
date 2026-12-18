'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const {
  CONTRACT_OPERATIONS,
  createDriverServer,
  listen,
  loadAdapterModule,
  operationOf,
  readDriverConfig,
  validPlatformName,
} = require('../adapter-driver');

function fakeAdapter() {
  return {
    operations: {
      echo: async (ctx, value) => ({
        value,
        family: ctx.family,
        apiUrl: ctx.config.apiUrl,
        baseUrl: ctx.baseUrl,
      }),
      tagged: async (ctx) => {
        ctx.tag({ family: ctx.family, operation: 'tagged', route: 'GET /tagged', step: 'one' });
        return { tags: ctx.requests.length };
      },
      expectedNegative: async () => {
        const error = new Error('bad input');
        error.name = 'ExpectedNegativeError';
        error.code = 'HTTP_400';
        error.status = 400;
        error.expected = true;
        throw error;
      },
      unavailable: async () => {
        const error = new Error('backend unavailable');
        error.code = 'X_FAILED';
        error.status = 503;
        throw error;
      },
      leaky: async () => {
        const error = new Error('login failed');
        error.code = 'AUTH';
        error.status = 401;
        error.details = { password: 'supersecret', token: 'also-secret' };
        throw error;
      },
      big: async () => ({ data: 'x'.repeat(1000) }),
      slow: async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        return 'done';
      },
    },
  };
}

async function startServer(t, options = {}) {
  const adapter = options.adapter || fakeAdapter();
  const server = createDriverServer({
    platform: 'fake',
    baseUrl: 'http://127.0.0.1:8080',
    quiet: true,
    ...options,
    loadAdapter: async () => adapter,
  });
  await listen(server, { host: '127.0.0.1', port: 0 });
  t.after(() => server.closeGracefully({ timeoutMs: 1000 }));
  return server;
}

function request(server, { method = 'POST', path = '/dispatch', body = '', headers = {} } = {}) {
  const { port } = server.address();
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method, path, headers: { 'content-type': 'application/json', ...headers } },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

test('readDriverConfig applies defaults and environment overrides', () => {
  const defaults = readDriverConfig({});
  assert.equal(defaults.host, '127.0.0.1');
  assert.equal(defaults.port, 9090);
  assert.equal(defaults.maxRequestBytes, 1024 * 1024);
  const custom = readDriverConfig({
    ADAPTER_DRIVER_HOST: '0.0.0.0',
    ADAPTER_DRIVER_PORT: '9191',
    ADAPTER_DRIVER_MAX_REQUEST_BYTES: '2048',
    ADAPTER_DRIVER_MAX_RESPONSE_BYTES: '4096',
    BENCH_BASE_URL: 'http://127.0.0.1:8080/',
  });
  assert.equal(custom.host, '0.0.0.0');
  assert.equal(custom.port, 9191);
  assert.equal(custom.maxRequestBytes, 2048);
  assert.equal(custom.maxResponseBytes, 4096);
  assert.equal(custom.baseUrl, 'http://127.0.0.1:8080');
});

test('platform names are restricted to safe path segments', () => {
  assert.equal(validPlatformName('cartwright'), true);
  assert.equal(validPlatformName('../etc'), false);
  assert.equal(validPlatformName('a/b'), false);
  assert.equal(validPlatformName(''), false);
});

test('dispatch returns the adapter result and a Nginx-backed ctx', async (t) => {
  const server = await startServer(t);
  const response = await request(server, {
    body: { platform: 'fake', operation: 'echo', args: [{ hello: 'world' }], family: 'catalog_reads', phase: 'combined_full', iteration: 3 },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(response.json.result.value, { hello: 'world' });
  assert.equal(response.json.result.family, 'catalog_reads');
  assert.equal(response.json.result.apiUrl, 'http://127.0.0.1:8080');
  assert.equal(response.json.result.baseUrl, 'http://127.0.0.1:8080');
  assert.equal(typeof response.json.durationMs, 'number');
});

test('agent tagging is collected and returned bounded', async (t) => {
  const server = await startServer(t);
  const response = await request(server, { body: { operation: 'tagged', family: 'cart' } });
  assert.equal(response.status, 200);
  assert.equal(response.json.result.tags, 1);
  assert.equal(response.json.requests[0].family, 'cart');
  assert.equal(response.json.requests[0].operation, 'tagged');
});

test('expected-negative markers survive the driver boundary', async (t) => {
  const server = await startServer(t);
  const response = await request(server, { body: { operation: 'expectedNegative' } });
  assert.equal(response.status, 200);
  assert.equal(response.json.error.name, 'ExpectedNegativeError');
  assert.equal(response.json.error.code, 'HTTP_400');
  assert.equal(response.json.error.status, 400);
  assert.equal(response.json.error.expected, true);
});

test('adapter status is propagated without becoming an HTTP error', async (t) => {
  const server = await startServer(t);
  const response = await request(server, { body: { operation: 'unavailable' } });
  assert.equal(response.status, 200);
  assert.equal(response.json.error.status, 503);
  assert.equal(response.json.error.code, 'X_FAILED');
});

test('unknown operation is a capability gap, not a driver failure', async (t) => {
  const server = await startServer(t);
  const response = await request(server, { body: { operation: 'notAnOperation' } });
  assert.equal(response.status, 200);
  assert.equal(response.json.error.name, 'CapabilityGapError');
  assert.equal(response.json.error.code, 'CAPABILITY_GAP');
});

test('error details are never serialized (no secret leakage)', async (t) => {
  const server = await startServer(t);
  const response = await request(server, { body: { operation: 'leaky' } });
  assert.equal(response.status, 200);
  assert.equal(response.json.error.status, 401);
  assert.ok(!response.text.includes('supersecret'));
  assert.ok(!response.text.includes('also-secret'));
});

test('protocol errors use 4xx and keep a JSON error body', async (t) => {
  const server = await startServer(t);
  const invalid = await request(server, { body: '{not json' });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.json.error.code, 'INVALID_JSON');

  const wrongMethod = await request(server, { method: 'GET' });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.json.error.code, 'METHOD_NOT_ALLOWED');

  const missing = await request(server, { path: '/nope' });
  assert.equal(missing.status, 404);
  assert.equal(missing.json.error.code, 'NOT_FOUND');

  const badArgs = await request(server, { body: { operation: 'echo', args: 'not-an-array' } });
  assert.equal(badArgs.status, 400);
  assert.equal(badArgs.json.error.code, 'BAD_ARGS');
});

test('request bodies are bounded', async (t) => {
  const server = await startServer(t, { maxRequestBytes: 16 });
  const response = await request(server, { body: JSON.stringify({ operation: 'echo', padding: 'x'.repeat(100) }) });
  assert.equal(response.status, 413);
  assert.equal(response.json.error.code, 'REQUEST_TOO_LARGE');
});

test('response payloads are bounded', async (t) => {
  const server = await startServer(t, { maxResponseBytes: 32 });
  const response = await request(server, { body: { operation: 'big' } });
  assert.equal(response.status, 500);
  assert.equal(response.json.error.code, 'RESPONSE_TOO_LARGE');
});

test('health endpoint reports readiness without configuration', async (t) => {
  const server = await startServer(t);
  const response = await request(server, { method: 'GET', path: '/healthz' });
  assert.equal(response.status, 200);
  assert.equal(response.json.ok, true);
  assert.equal(response.json.platform, 'fake');
});

test('graceful shutdown drains and resolves', async (t) => {
  const server = createDriverServer({
    platform: 'fake',
    quiet: true,
    loadAdapter: async () => fakeAdapter(),
  });
  await listen(server, { host: '127.0.0.1', port: 0 });
  assert.equal(server.listening, true);
  await server.closeGracefully({ timeoutMs: 1000 });
  assert.equal(server.listening, false);
});

test('the Cartwright adapter loads and implements every contract operation', async () => {
  const adapter = await loadAdapterModule('cartwright');
  for (const operation of CONTRACT_OPERATIONS) {
    assert.equal(typeof operationOf(adapter, operation), 'function', operation);
  }
  assert.equal(typeof operationOf(adapter, 'refresh'), 'function');
  assert.equal(typeof operationOf(adapter, 'register'), 'function');
  assert.equal(typeof operationOf(adapter, 'forgotPassword'), 'function');
  assert.equal(operationOf(adapter, 'notAnOperation'), null);
});
