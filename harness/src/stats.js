/** Small deterministic statistics helpers shared by metrics and the collector. */

export function sortNumeric(values) {
  return values.filter((value) => Number.isFinite(value)).slice().sort((a, b) => a - b);
}

/** Linear-interpolation quantile on already-sorted values. */
export function quantileSorted(sorted, q) {
  if (!sorted.length) return 0;
  const clamped = Math.max(0, Math.min(1, q));
  const position = clamped * (sorted.length - 1);
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sorted[lower];
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
}

export function quantile(values, q) {
  return quantileSorted(sortNumeric(values), q);
}

export function summarize(values) {
  const sorted = sortNumeric(values);
  const total = sorted.reduce((sum, value) => sum + value, 0);
  return {
    count: sorted.length,
    min: sorted[0] ?? 0,
    max: sorted[sorted.length - 1] ?? 0,
    avg: sorted.length ? total / sorted.length : 0,
    p50: quantileSorted(sorted, 0.5),
    p95: quantileSorted(sorted, 0.95),
    p99: quantileSorted(sorted, 0.99),
  };
}

export function round(value, digits = 3) {
  const factor = 10 ** digits;
  return Math.round((Number(value) || 0) * factor) / factor;
}
