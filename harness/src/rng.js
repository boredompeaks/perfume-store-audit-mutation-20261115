/**
 * Deterministic, dependency-free randomness.
 *
 * Every random decision in the harness is derived from an explicit seed so a
 * run can be replayed exactly. Hash-based selection is stateless: two VUs that
 * see the same (seed, window, iteration) choose the same family and operation.
 */

export function hashString(input) {
  let hash = 0x811c9dc5;
  const text = String(input);
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/** Stable unit interval value for a tuple of parts. */
export function hashUnit(...parts) {
  return hashString(parts.join('|')) / 0x100000000;
}

/** Small fast PRNG. Returns a function producing floats in [0, 1). */
export function mulberry32(seed) {
  let state = seed >>> 0;
  return function next() {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

export function randRange(rng, min, max) {
  return min + (max - min) * rng();
}

export function randInt(rng, min, max) {
  return Math.floor(randRange(rng, min, max + 1));
}

/** Stable JSON stringify (recursively sorted object keys). */
export function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** Deterministic hex digest of a JSON-serializable value (FNV-1a, 32 bit). */
export function configHash(value) {
  return hashString(stableStringify(value)).toString(16).padStart(8, '0');
}

/** Deterministic shallow key sort for reproducible metadata. */
export function sortedObject(value) {
  return Object.fromEntries(Object.entries(value || {}).sort(([a], [b]) => a.localeCompare(b)));
}
