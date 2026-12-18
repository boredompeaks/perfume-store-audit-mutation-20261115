import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyError, classifyHttpStatus, countsAgainstSlo, OUTCOMES } from '../src/classify.js';
import { ExpectedNegativeError, CapabilityGapError, HarnessError } from '../src/errors.js';
import {
  normalizeTags, validateTags, encodeTags, decodeTags, createTagSink, taggingReport, REQUIRED_TAGS,
} from '../src/tags.js';

test('success and expected negatives', () => {
  assert.equal(classifyError(null).outcome, OUTCOMES.OK);
  assert.equal(classifyError(new ExpectedNegativeError('BAD_COUPON', 'expired')).outcome, OUTCOMES.EXPECTED_NEGATIVE);
  const marked = new Error('rejected');
  marked.expected = true;
  marked.status = 422;
  assert.equal(classifyError(marked).outcome, OUTCOMES.EXPECTED_NEGATIVE);
  const named = new Error('nope');
  named.name = 'ExpectedNegativeResponse';
  assert.equal(classifyError(named).outcome, OUTCOMES.EXPECTED_NEGATIVE);
});

test('capability gaps are never failures', () => {
  const classified = classifyError(new CapabilityGapError('search', 'not supported'));
  assert.equal(classified.outcome, OUTCOMES.CAPABILITY_GAP);
  assert.equal(classified.expected, true);
  assert.equal(countsAgainstSlo(classified.outcome), false);
});

test('unexpected statuses and transport errors', () => {
  const server = new HarnessError('HTTP_500', 'boom', { status: 500 });
  assert.equal(classifyError(server).outcome, OUTCOMES.UNEXPECTED_ERROR);
  assert.equal(countsAgainstSlo(OUTCOMES.UNEXPECTED_ERROR), true);

  const auth = new Error('unauthorized');
  auth.status = 401;
  assert.equal(classifyError(auth).outcome, OUTCOMES.AUTH_ERROR);

  const throttled = new Error('slow down');
  throttled.status = 429;
  assert.equal(classifyError(throttled).outcome, OUTCOMES.RATE_LIMITED);

  const transport = new Error('socket');
  transport.name = 'TransportError';
  assert.equal(classifyError(transport).outcome, OUTCOMES.TRANSPORT_ERROR);

  const timeout = new Error('timeout');
  timeout.name = 'TimeoutError';
  assert.equal(classifyError(timeout).outcome, OUTCOMES.TIMEOUT);

  // Equivalent client rejections classify the same whether or not the
  // adapter marked them expected: plain 422 (Bagisto) == marked 422.
  const unmarked = new Error('validation');
  unmarked.status = 422;
  assert.equal(classifyError(unmarked).outcome, OUTCOMES.EXPECTED_NEGATIVE);
  const marked422 = new Error('validation');
  marked422.status = 422;
  marked422.expected = true;
  assert.equal(classifyError(marked422).outcome, classifyError(unmarked).outcome);
});

test('HTTP status classification', () => {
  assert.equal(classifyHttpStatus(200), OUTCOMES.OK);
  assert.equal(classifyHttpStatus(404, { negative: [404] }), OUTCOMES.EXPECTED_NEGATIVE);
  assert.equal(classifyHttpStatus(404), OUTCOMES.UNEXPECTED_ERROR);
  assert.equal(classifyHttpStatus(401), OUTCOMES.AUTH_ERROR);
  assert.equal(classifyHttpStatus(429), OUTCOMES.RATE_LIMITED);
  assert.equal(classifyHttpStatus(503), OUTCOMES.UNEXPECTED_ERROR);
});

test('tag normalization and validation', () => {
  const tags = normalizeTags({ platform: 'p', family: 'f', operation: 'o', route: 'r', step: 2, extra: null });
  assert.equal(tags.step, '2');
  assert.equal(tags.extra, undefined);
  assert.deepEqual(validateTags(tags), { valid: true, missing: [], tags });
  const missing = validateTags({ platform: 'p' });
  assert.equal(missing.valid, false);
  assert.deepEqual(missing.missing, REQUIRED_TAGS.slice(1));
});

test('tag header round-trips unicode', () => {
  const tags = { platform: 'saleor', family: 'catalog_reads', operation: 'search', route: 'graphql:products', step: '日本語 🚀' };
  const encoded = encodeTags(tags);
  assert.match(encoded, /^[A-Za-z0-9_-]+$/);
  assert.deepEqual(decodeTags(encoded), tags);
});

test('one sink fans out to all four adapter hook shapes', () => {
  const seen = { tag: 0, add: 0, onRequest: 0, recordRequest: 0 };
  const sink = createTagSink({
    platform: 'p',
    onTag: (tags) => {
      if (tags.via === 'tag') seen.tag += 1;
      if (tags.via === 'add') seen.add += 1;
      if (tags.via === 'onRequest') seen.onRequest += 1;
      if (tags.via === 'recordRequest') seen.recordRequest += 1;
    },
  });
  const base = { family: 'f', operation: 'o', route: 'r', step: 's' };
  sink.hooks.tag({ ...base, via: 'tag' });
  sink.hooks.tags.add({ ...base, via: 'add' });
  sink.hooks.onRequest({ ...base, via: 'onRequest' });
  sink.hooks.recordRequest({ ...base, via: 'recordRequest' });
  assert.deepEqual(seen, { tag: 1, add: 1, onRequest: 1, recordRequest: 1 });
  assert.equal(sink.records.length, 4);
  assert.equal(taggingReport(sink.records).complete, true);
  assert.equal(taggingReport([{ platform: 'p' }]).complete, false);
});
