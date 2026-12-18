import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const saleor = require('../../adapters/saleor/adapter.js');

/** Minimal Saleor GraphQL endpoint whose responses are scripted per request. */
async function startGraphql(t, responses) {
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      seen.push(Buffer.concat(chunks).toString('utf8'));
      const next = responses[Math.min(seen.length - 1, responses.length - 1)];
      res.writeHead(next.status, { 'content-type': 'application/json', connection: 'close' });
      res.end(JSON.stringify(next.body));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const { port } = server.address();
  return { url: `http://127.0.0.1:${port}/graphql/`, seen };
}

function ctxFor(url) {
  const tags = [];
  return {
    env: {
      SALEOR_API_URL: url,
      SALEOR_CUSTOMER_PASSWORD: 'bench-Pw-9A!',
    },
    config: { apiUrl: url },
    family: 'auth',
    tag: (record) => tags.push(record),
    tags: { add: (record) => tags.push(record) },
    logger: { debug() {}, info() {}, warn() {}, error() {}, log() {} },
    tagsSeen: tags,
  };
}

const tokenResponse = {
  status: 200,
  body: {
    data: {
      tokenCreate: {
        token: 'access-token',
        refreshToken: 'refresh-token',
        user: { id: 'user-1', email: 'bench-customer-00000@example.invalid', isStaff: false },
        errors: [],
      },
    },
  },
};

test('a transient tokenCreate failure is retried and does not fail the login', async (t) => {
  const { url, seen } = await startGraphql(t, [
    { status: 503, body: { errors: [{ message: 'upstream unavailable' }] } },
    tokenResponse,
  ]);
  const ctx = ctxFor(url);
  const session = await saleor.operations.login(ctx, {
    user: { email: 'bench-customer-00000@example.invalid' },
  });
  assert.equal(session.accessToken, 'access-token');
  assert.equal(session.refreshToken, 'refresh-token');
  assert.equal(seen.length, 2, 'one retry after the transient 503');
});

test('rejected credentials are not retried', async (t) => {
  const { url, seen } = await startGraphql(t, [{
    status: 200,
    body: {
      data: {
        tokenCreate: {
          token: null,
          errors: [{ code: 'INVALID_CREDENTIALS', message: 'Invalid email or password.', field: 'email' }],
        },
      },
    },
  }]);
  const ctx = ctxFor(url);
  await assert.rejects(
    () => saleor.operations.login(ctx, { user: { email: 'bench-customer-00000@example.invalid' } }),
    (error) => error.name === 'AuthError' && error.code === 'INVALID_CREDENTIALS',
  );
  assert.equal(seen.length, 1, 'a real auth rejection is a single attempt');
});
