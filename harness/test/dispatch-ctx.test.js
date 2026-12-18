import test from 'node:test';
import assert from 'node:assert/strict';
import { createDispatcher, capabilityFor, CONTRACT_OPERATIONS, ALL_OPERATIONS } from '../src/dispatch.js';
import { buildCtx, validateCtx, createNullAdapterHandle } from '../src/ctx.js';
import { createMockAdapter } from '../src/mock-adapter.js';

function setup({ failures = {}, gaps = [], capabilities = null } = {}) {
  const adapter = createMockAdapter({ failures, gaps, capabilities });
  const ctx = buildCtx({ adapter, run: { runId: 'test', family: 'cart' } });
  const records = [];
  const dispatcher = createDispatcher({ adapter, ctx, onRecord: (record) => records.push(record) });
  return { adapter, ctx, records, dispatcher };
}

test('successful dispatch returns the adapter result and records tags', async () => {
  const { dispatcher, records, ctx } = setup();
  const result = await dispatcher.dispatchCall({ operation: 'catalogList', family: 'catalog_reads', args: [null, {}] });
  assert.equal(result.ok, true);
  assert.equal(result.outcome, 'ok');
  assert.equal(result.result.items.length, 1);
  assert.equal(records.length, 1);
  assert.ok(ctx.requests.length >= 1);
  assert.equal(ctx.requests[0].family, 'catalog_reads');
  assert.equal(ctx.requests[0].operation, 'catalogList');
});

test('expected negatives are not failures', async () => {
  const { dispatcher } = setup({ failures: { couponApply: 'expected' } });
  const result = await dispatcher.dispatchCall({ operation: 'couponApply', family: 'cart', args: [null, { code: 'X' }] });
  assert.equal(result.ok, false);
  assert.equal(result.outcome, 'expected_negative');
  assert.equal(result.expected, true);
  assert.equal(result.unexpected, false);
});

test('capability gaps are N/A, never failures', async () => {
  const { dispatcher } = setup({ gaps: ['search'] });
  const result = await dispatcher.dispatchCall({ operation: 'search', family: 'catalog_reads', args: [null, { query: 'x' }] });
  assert.equal(result.outcome, 'capability_gap');
  assert.equal(result.capabilityGap, true);
  assert.equal(result.expected, true);
  assert.equal(result.unexpected, false);
});

test('unexpected errors are classified as failures', async () => {
  const { dispatcher } = setup({ failures: { catalogList: 'unexpected' } });
  const result = await dispatcher.dispatchCall({ operation: 'catalogList', family: 'catalog_reads', args: [null, {}] });
  assert.equal(result.outcome, 'unexpected_error');
  assert.equal(result.unexpected, true);
  assert.equal(result.error.status, 500);
});

test('an unmarked client rejection is classified like a marked negative', async () => {
  const { dispatcher } = setup({ failures: { catalogList: 422 } });
  const result = await dispatcher.dispatchCall({ operation: 'catalogList', family: 'catalog_reads', args: [null, {}] });
  assert.equal(result.outcome, 'expected_negative');
  assert.equal(result.expected, true);
  assert.equal(result.unexpected, false);
});

test('declared unsupported operation is not invoked', async () => {
  const capabilities = { operations: { catalogList: { status: 'unsupported', reason: 'no list API' } } };
  const { dispatcher } = setup({ capabilities });
  const result = await dispatcher.dispatchCall({ operation: 'catalogList', family: 'catalog_reads', args: [null, {}] });
  assert.equal(result.outcome, 'capability_gap');
  assert.match(result.error.message, /no list API|not supported/);
});

test('tagging is guaranteed even when the adapter fails before HTTP', async () => {
  const { dispatcher, ctx } = setup({ failures: { search: 'unexpected' } });
  await dispatcher.dispatchCall({ operation: 'search', family: 'catalog_reads', args: [null, { query: 'x' }] });
  const last = ctx.requests[ctx.requests.length - 1];
  assert.equal(last.operation, 'search');
  assert.equal(last.family, 'catalog_reads');
  assert.equal(last.step, 'dispatch');
});

test('capability normalization handles manifest shapes', () => {
  assert.equal(capabilityFor({ capabilities: { operations: { a: { status: 'partial' } } } }, 'a').status, 'partial');
  assert.equal(capabilityFor({ capabilities: { b: { status: 'N/A' } } }, 'b').status, 'n/a');
  assert.equal(capabilityFor({ operations: { c: () => {} } }, 'c').status, 'undeclared');
  assert.equal(capabilityFor({}, 'd').status, 'unsupported');
});

test('ctx defaults, aliases and validation', () => {
  const adapter = createNullAdapterHandle('mock', { ping: async () => 'pong' });
  const ctx = buildCtx({ adapter, run: { runId: 'r', platform: 'mock' } });
  assert.equal(ctx.target.baseUrl, 'http://127.0.0.1:8080');
  assert.equal(ctx.baseUrl, ctx.url);
  assert.equal(ctx.baseURL, ctx.url);
  assert.equal(ctx.dataset.products, 10000);
  assert.equal(typeof ctx.tag, 'function');
  assert.equal(typeof ctx.tags.add, 'function');
  assert.equal(typeof ctx.onRequest, 'function');
  assert.equal(typeof ctx.recordRequest, 'function');
  const validation = validateCtx(ctx);
  assert.deepEqual(validation.errors, []);
  assert.ok(validation.warnings.some((warning) => warning.includes('8080')) === false);
});

test('ctx validation rejects bad targets and secrets in metadata', () => {
  const adapter = createNullAdapterHandle();
  const bad = buildCtx({ adapter, target: { baseUrl: 'not a url' }, run: { runId: 'r' } });
  const validation = validateCtx(bad);
  assert.equal(validation.valid, false);
  assert.ok(validation.errors.some((error) => error.includes('not a valid URL')));

  const secret = buildCtx({ adapter, run: { runId: 'r' }, config: { adminPassword: 'hunter2' } });
  const secretValidation = validateCtx(secret);
  assert.equal(secretValidation.valid, false);
  assert.ok(secretValidation.errors.some((error) => error.includes('secret')));
});

test('contract operation sets are complete and non-overlapping', () => {
  assert.equal(CONTRACT_OPERATIONS.length, 18);
  assert.deepEqual(new Set(ALL_OPERATIONS).size, ALL_OPERATIONS.length);
  for (const operation of CONTRACT_OPERATIONS) assert.ok(ALL_OPERATIONS.includes(operation));
});
