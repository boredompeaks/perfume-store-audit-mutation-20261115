import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import { createMockCtx, mockResponse } from '../src/conformance.js';

const require = createRequire(import.meta.url);
const bagisto = require('../../adapters/bagisto/adapter.js');
const INVARIANTS_SQL = readFileSync(new URL('../../adapters/bagisto/invariants.sql', import.meta.url), 'utf8');

test('Bagisto executes the audited invariants.sql instead of an inline copy', async () => {
  const executed = [];
  const values = {
    negative_stock: 2,
    oversold_orders: 1,
    duplicate_captures: 4,
    coupon_reuse: 5,
    deadlocks: 6,
    duplicate_cart_lines: 3,
  };
  const ctx = createMockCtx({
    platform: 'bagisto',
    adapter: bagisto,
    fetchImpl: async () => mockResponse({}),
    family: 'setup',
  });
  ctx.invariantsSql = INVARIANTS_SQL;
  ctx.db = {
    query: async (sql) => {
      executed.push(sql);
      const match = /SELECT\s+'([a-z_]+)'\s+AS\s+metric/i.exec(sql);
      if (!match) return [];
      return [{ metric: match[1], value: values[match[1]] }];
    },
  };

  const counters = await bagisto.adapter.invariants(ctx);

  assert.deepEqual(counters, {
    negative_stock: 2,
    oversold_orders: 1,
    duplicate_captures: 4,
    coupon_reuse: 5,
    deadlocks: 6,
  });
  assert.equal(executed.length, 6, 'every statement in invariants.sql ran');
  assert.match(executed[0], /SELECT 'negative_stock'/, 'a semicolon in a leading comment did not split a statement');
  const executableSql = executed
    .map((sql) => sql.split(/\r?\n/).filter((line) => !line.trim().startsWith('--')).join('\n'))
    .join('\n');
  assert.ok(!/SHOW\s+GLOBAL\s+STATUS|\bc\.times_used\b/i.test(executableSql), 'stale inline SQL is not executed');
  assert.equal(bagisto.INVARIANT_SQL, undefined, 'the inline duplicate was removed');
});

test('Bagisto can load invariants.sql through ctx.readFile', async () => {
  const ctx = createMockCtx({
    platform: 'bagisto',
    adapter: bagisto,
    fetchImpl: async () => mockResponse({}),
    family: 'setup',
  });
  delete ctx.invariantsSql;
  ctx.invariantsSqlPath = 'adapters/bagisto/invariants.sql';
  ctx.readFile = async (file) => {
    assert.equal(file, 'adapters/bagisto/invariants.sql');
    return INVARIANTS_SQL;
  };
  const executed = [];
  ctx.db = {
    query: async (sql) => {
      executed.push(sql);
      const match = /SELECT\s+'([a-z_]+)'\s+AS\s+metric/i.exec(sql);
      return match ? [{ metric: match[1], value: 0 }] : [];
    },
  };

  const counters = await bagisto.adapter.invariants(ctx);

  assert.equal(executed.length, 6);
  assert.equal(counters.deadlocks, 0);
});

test('Bagisto bounds every HTTP request with a timeout (fairness P1-11)', async () => {
  const ctx = createMockCtx({
    platform: 'bagisto',
    adapter: bagisto,
    family: 'catalog_reads',
    fetchImpl: (url, init = {}) => new Promise((resolve, reject) => {
      const signal = init.signal;
      const fail = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      if (!signal) return;
      if (signal.aborted) fail();
      else signal.addEventListener('abort', fail);
    }),
  });
  ctx.requestTimeoutMs = 20;

  await assert.rejects(
    () => bagisto.adapter.init(ctx),
    (error) => {
      assert.equal(error.code, 'TRANSPORT');
      assert.match(error.message, /request timed out after 20ms/);
      return true;
    },
  );
});
