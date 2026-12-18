import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  loadMatrix, validateMatrix, parseDuration, parseRate, weightedPick, pickOperation,
} from '../src/matrix.js';
import { loadDatasetConfig, productPool } from '../src/dataset.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const matrixText = readFileSync(resolve(REPO, 'matrix.yaml'), 'utf8');
const datasetText = readFileSync(resolve(REPO, 'dataset.yaml'), 'utf8');

test('duration and rate parsing', () => {
  assert.equal(parseDuration('2m'), 120);
  assert.equal(parseDuration('30s'), 30);
  assert.equal(parseDuration('1h'), 3600);
  assert.equal(parseDuration('500ms'), 0.5);
  assert.equal(parseDuration(7), 7);
  assert.equal(parseDuration('nonsense'), null);
  assert.equal(parseRate('1 RPS per family'), 1);
  assert.equal(parseRate(12.5), 12.5);
});

test('normalizes the real matrix and validates it', () => {
  const matrix = loadMatrix(matrixText, { dataset: loadDatasetConfig(datasetText) });
  const validation = validateMatrix(matrix);
  assert.deepEqual(validation.errors, []);
  assert.equal(matrix.profiles.full_ramp.warmup.durationSeconds, 120);
  assert.equal(matrix.profiles.full_ramp.ramp.durationSeconds, 480);
  assert.equal(matrix.profiles.full_ramp.soak.durationSeconds, 180);
  assert.equal(matrix.profiles.full_ramp.cooldown.durationSeconds, 60);
  assert.equal(matrix.profiles.full_ramp.ramp.stepSeconds, 30);
  assert.equal(matrix.profiles.focused_ramp.ramp.toRps, 8);
  assert.equal(matrix.slo.p95Ms, 1000);
  assert.equal(matrix.runOrder[0].profile, 'full_ramp');
});

test('checkout_hot inherits checkout operations', () => {
  const matrix = loadMatrix(matrixText);
  assert.deepEqual(matrix.families.checkout_hot.operations, matrix.families.checkout.operations);
  assert.equal(matrix.families.checkout_hot.productPool, 'hot');
  assert.equal(matrix.families.checkout.productPool, 'cold');
});

test('weighted pick is deterministic and respects zero weights', () => {
  assert.equal(weightedPick(['a', 'b'], [1, 0], 0.99), 'a');
  assert.equal(weightedPick(['a', 'b'], [1, 1], 0.1), 'a');
  assert.equal(weightedPick(['a', 'b'], [1, 1], 0.9), 'b');
  assert.equal(weightedPick([], [], 0.5), null);
  const first = pickOperation(loadMatrix(matrixText), 'catalog_reads', 0.8);
  const second = pickOperation(loadMatrix(matrixText), 'catalog_reads', 0.8);
  assert.deepEqual(first, second);
  assert.equal(first.family, 'catalog_reads');
  assert.ok(['catalogList', 'productDetail', 'search'].includes(first.operation));
});

test('validation reports broken mixes and unknown families', () => {
  const matrix = loadMatrix(`
run_order:
  - phase: p
    families: [missing]
families:
  cart:
    operations: [cartAdd, cartRemove]
    mix: [1]
slo: {p95_ms: 10, unexpected_error_rate: 0.1, sustained_5xx: 0}
ramp: {step_seconds: 10}
profiles:
  good:
    warmup: {duration: 1m, from_rps: 1, to_rps: 2}
    ramp: {duration: 2m, from_rps: 2, to_rps: 4, step: 30s}
    soak: {duration: 1m}
    cooldown: {duration: 1m}
    randomization:
      seed: 1
      family_weights: {reshuffle_every: 30s, min_weight: 0.1, max_weight: 0.2}
      burst: {probability: 0.1, multiplier: [1, 2], duration: [1s, 2s]}
      lull: {probability: 0.1, multiplier: [0.5, 1], duration: [1s, 2s]}
      think_time_ms: [0, 10]
`);
  const validation = validateMatrix(matrix);
  assert.ok(validation.errors.some((error) => error.includes('unknown family missing')));
  assert.ok(validation.errors.some((error) => error.includes('mix length')));
});

test('dataset declares the canonical staff identity pool', () => {
  const dataset = loadDatasetConfig(datasetText);
  assert.equal(dataset.staffIdentities, 128);
});

test('product pools follow the dataset', () => {
  const dataset = loadDatasetConfig(datasetText);
  assert.equal(productPool(dataset, 'hot').size, 100);
  assert.equal(productPool(dataset, 'cold').size, 9900);
  assert.equal(productPool(dataset, 'hot').stockPerVariant, 100000);
});
