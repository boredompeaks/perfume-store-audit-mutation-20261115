import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseLooseYaml, parseMarkdownTables } from '../src/yaml.js';
import { loadDatasetConfig, parseDatasetCounts } from '../src/dataset.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const matrixText = readFileSync(resolve(REPO, 'matrix.yaml'), 'utf8');
const datasetText = readFileSync(resolve(REPO, 'dataset.yaml'), 'utf8');

test('parses nested mappings, sequences and flow values', () => {
  const value = parseLooseYaml(`
preamble prose: that is not yaml
root:
  child:
    list: [a, b, 3]
    flow: {from: 1, to: 2, unit: m}
  items:
    - name: one
      weight: 0.5
    - name: two
      nested:
        deep: true
  empty:
`);
  assert.equal(value.root.child.list[2], 3);
  assert.deepEqual(value.root.child.flow, { from: 1, to: 2, unit: 'm' });
  assert.equal(value.root.items[0].name, 'one');
  assert.equal(value.root.items[0].weight, 0.5);
  assert.equal(value.root.items[1].nested.deep, true);
  assert.equal(value.root.empty, null);
});

test('parses the real matrix.yaml despite its prose preamble', () => {
  const matrix = parseLooseYaml(matrixText);
  assert.equal(matrix.run_order.length, 3);
  assert.equal(matrix.run_order[0].phase, 'combined_full');
  assert.deepEqual(matrix.run_order[0].families, ['catalog_reads', 'auth', 'cart', 'checkout', 'checkout_hot', 'admin', 'fuzz']);
  assert.equal(Object.keys(matrix.families).length, 7);
  assert.equal(matrix.profiles.full_ramp.ramp.to_rps, 32);
  assert.equal(matrix.profiles.full_ramp.ramp.step, '30s');
  assert.equal(matrix.profiles.full_ramp.randomization.burst.multiplier[1], 3.0);
  assert.deepEqual(matrix.profiles_enabled, ['oob', 'tuned']);
});

test('extracts the dataset Markdown table and counts', () => {
  const rows = parseMarkdownTables(datasetText);
  assert.ok(rows.length >= 12);
  const counts = parseDatasetCounts(datasetText);
  assert.equal(counts.products, 10000);
  assert.equal(counts.hotProducts, 100);
  assert.equal(counts.customers, 5000);
  assert.equal(counts.addressesPerCustomer, 2);
  assert.equal(counts.coupons, 5);
});

test('loadDatasetConfig merges table counts and records the missing seed warning', () => {
  const dataset = loadDatasetConfig(datasetText);
  assert.equal(dataset.products, 10000);
  assert.equal(dataset.hotStock, 100000);
  assert.equal(dataset.seed, null);
  assert.equal(dataset.warnings.length, 1);
  const seeded = loadDatasetConfig(datasetText, { seed: 42 });
  assert.equal(seeded.seed, 42);
  assert.equal(seeded.warnings.length, 0);
});

test('tolerates a document that stops being YAML after a valid mapping', () => {
  const value = parseLooseYaml('a: 1\n\n## heading\n\n- prose bullet\n- another\n');
  assert.deepEqual(value, { a: 1 });
});
