/**
 * Canonical dataset configuration.
 *
 * dataset.yaml is the authoritative document, but it is a Markdown table with
 * prose, so it is read with the tolerant table extractor. The canonical keys
 * below mirror the logical counts every adapter seeds. No platform-specific
 * schema is assumed.
 */

import { parseMarkdownTables, parseLooseYaml } from './yaml.js';

export const CANONICAL_DATASET = Object.freeze({
  categories: 20,
  products: 10000,
  hotProducts: 100,
  variantsPerProduct: 2,
  coldStock: 1000000,
  hotStock: 100000,
  productImages: 1,
  customers: 5000,
  staffIdentities: 128,
  addressesPerCustomer: 2,
  coupons: 5,
  historicalOrders: 5000,
  shippingMethods: 3,
  taxClasses: 2,
});

const ENTITY_KEYS = Object.freeze({
  categories: 'categories',
  products: 'products',
  'variants per product': 'variantsPerProduct',
  'stock per cold variant': 'coldStock',
  'hot sku stock': 'hotStock',
  'product images': 'productImages',
  customers: 'customers',
  'staff/admin identities': 'staffIdentities',
  addresses: 'addressesPerCustomer',
  coupons: 'coupons',
  'historical orders': 'historicalOrders',
  'shipping methods': 'shippingMethods',
  'tax classes/rates': 'taxClasses',
});

function parseCount(text) {
  const match = String(text).match(/-?\d[\d,]*/);
  if (!match) return null;
  const value = Number(match[0].replace(/,/g, ''));
  return Number.isFinite(value) ? value : null;
}

/**
 * Read counts out of the dataset.yaml Markdown table.
 * Returns only the keys that were present.
 */
export function parseDatasetCounts(text) {
  const counts = {};
  for (const cells of parseMarkdownTables(text)) {
    if (cells.length < 2) continue;
    const key = ENTITY_KEYS[String(cells[0]).toLowerCase()];
    if (!key) continue;
    const value = parseCount(cells[1]);
    if (value !== null) counts[key] = value;
  }
  const productsNote = parseMarkdownTables(text)
    .find((cells) => String(cells[0]).toLowerCase() === 'products')?.[2];
  const hot = productsNote && String(productsNote).match(/(\d+)\s+hot products/i);
  if (hot) counts.hotProducts = Number(hot[1]);
  return counts;
}

/** Merge the canonical config with dataset.yaml counts. */
export function loadDatasetConfig(text, overrides = {}) {
  const parsed = parseLooseYaml(text) || {};
  const fromTable = parseDatasetCounts(text);
  const merged = { ...CANONICAL_DATASET, ...fromTable };
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined && value !== null) merged[key] = Number(value);
  }
  const seed = parsed.seed ?? merged.seed ?? null;
  return {
    ...merged,
    seed: seed === null ? null : Number(seed),
    source: 'dataset.yaml',
    warnings: seed === null
      ? ['dataset.yaml does not record a numeric random seed; pass BENCH_DATASET_SEED or rely on the matrix randomization seed']
      : [],
  };
}

/** Product pool for a workload family. */
export function productPool(dataset, kind = 'cold') {
  if (kind === 'hot') {
    return { kind, size: dataset.hotProducts, stockPerVariant: dataset.hotStock };
  }
  return {
    kind: 'cold',
    size: Math.max(0, dataset.products - dataset.hotProducts),
    stockPerVariant: dataset.coldStock,
  };
}
