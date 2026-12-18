/**
 * Workload matrix normalization.
 *
 * matrix.yaml is the single source of truth for families, mixes, SLOs and the
 * seeded load-shape profiles. This module turns the tolerant YAML parse into a
 * validated, immutable-ish plain object. No platform names appear here.
 */

import { parseLooseYaml } from './yaml.js';

export function parseDuration(value) {
  if (typeof value === 'number') return value; // seconds
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  const match = text.match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/);
  if (!match) return null;
  const amount = Number(match[1]);
  const unit = match[2] || 's';
  if (unit === 'ms') return amount / 1000;
  if (unit === 'm') return amount * 60;
  if (unit === 'h') return amount * 3600;
  return amount;
}

export function parseRate(value) {
  if (typeof value === 'number') return value;
  const match = String(value ?? '').match(/(\d+(?:\.\d+)?)/);
  return match ? Number(match[1]) : null;
}

function toPairs(value) {
  return Array.isArray(value) ? value.map((entry) => String(entry).trim()).filter(Boolean) : [];
}

function normalizeRandomization(raw = {}) {
  const weights = raw.family_weights || raw.familyWeights || {};
  const burst = raw.burst || {};
  const lull = raw.lull || {};
  const think = raw.think_time_ms || raw.thinkTimeMs || [0, 0];
  const thinkRange = Array.isArray(think) ? think : [think.min ?? 0, think.max ?? 0];
  return {
    seed: Number(raw.seed ?? 20261217),
    familyWeights: {
      reshuffleSeconds: parseDuration(weights.reshuffle_every ?? weights.reshuffleEvery ?? '30s') ?? 30,
      minWeight: Number(weights.min_weight ?? weights.minWeight ?? 0.02),
      maxWeight: Number(weights.max_weight ?? weights.maxWeight ?? 0.4),
    },
    burst: {
      probability: Number(burst.probability ?? 0),
      multiplier: [
        Number((burst.multiplier || [1, 1])[0]),
        Number((burst.multiplier || [1, 1])[1]),
      ],
      duration: [
        parseDuration((burst.duration || ['0s', '0s'])[0]) ?? 0,
        parseDuration((burst.duration || ['0s', '0s'])[1]) ?? 0,
      ],
    },
    lull: {
      probability: Number(lull.probability ?? 0),
      multiplier: [
        Number((lull.multiplier || [1, 1])[0]),
        Number((lull.multiplier || [1, 1])[1]),
      ],
      duration: [
        parseDuration((lull.duration || ['0s', '0s'])[0]) ?? 0,
        parseDuration((lull.duration || ['0s', '0s'])[1]) ?? 0,
      ],
    },
    thinkTimeMs: { min: Number(thinkRange[0] ?? 0), max: Number(thinkRange[1] ?? 0) },
  };
}

export function normalizeProfile(name, raw = {}) {
  const warmup = raw.warmup || {};
  const ramp = raw.ramp || {};
  const soak = raw.soak || {};
  const cooldown = raw.cooldown || {};
  const fromRps = Number(warmup.from_rps ?? ramp.from_rps ?? 1);
  const midRps = Number(warmup.to_rps ?? ramp.from_rps ?? fromRps);
  const toRps = Number(ramp.to_rps ?? midRps);
  return {
    name,
    warmup: { durationSeconds: parseDuration(warmup.duration) ?? 0, fromRps, toRps: midRps },
    ramp: {
      durationSeconds: parseDuration(ramp.duration) ?? 0,
      fromRps: Number(ramp.from_rps ?? midRps),
      toRps,
      stepSeconds: parseDuration(ramp.step) ?? 30,
    },
    soak: { durationSeconds: parseDuration(soak.duration) ?? 0, rps: toRps },
    cooldown: {
      durationSeconds: parseDuration(cooldown.duration) ?? 0,
      fromRps: toRps,
      toRps: Number(cooldown.to_rps ?? 0),
    },
    randomization: normalizeRandomization(raw.randomization),
  };
}

export function normalizeFamilies(raw = {}) {
  const families = {};
  for (const [name, spec = {}] of Object.entries(raw)) {
    const baseName = spec.same_as || spec.sameAs || name;
    const base = raw[baseName] || {};
    const operations = toPairs(spec.operations ?? base.operations);
    const mix = (spec.mix ?? base.mix ?? []).map(Number);
    families[name] = {
      name,
      operations,
      mix,
      weights: mix.length === operations.length ? mix : operations.map(() => 1),
      productPool: spec.product_pool || spec.productPool || base.product_pool || 'cold',
      sameAs: spec.same_as || spec.sameAs || null,
    };
  }
  return families;
}

export function normalizeRunOrder(raw = []) {
  return (Array.isArray(raw) ? raw : []).map((entry, index) => ({
    index,
    phase: entry.phase || `phase_${index}`,
    families: toPairs(entry.families),
    profile: entry.profile || null,
    note: entry.note || null,
  }));
}

/** Normalize a parsed matrix document. */
export function normalizeMatrix(raw, options = {}) {
  const profiles = {};
  for (const [name, spec] of Object.entries(raw.profiles || {})) profiles[name] = normalizeProfile(name, spec);
  const slo = raw.slo || {};
  const ramp = raw.ramp || {};
  return {
    runOrder: normalizeRunOrder(raw.run_order ?? raw.runOrder),
    profiles,
    families: normalizeFamilies(raw.families),
    slo: {
      p95Ms: Number(slo.p95_ms ?? slo.p95Ms ?? 1000),
      unexpectedErrorRate: Number(slo.unexpected_error_rate ?? slo.unexpectedErrorRate ?? 0.01),
      sustained5xx: Number(slo.sustained_5xx ?? slo.sustained5xx ?? 0),
    },
    ramp: {
      stepSeconds: parseDuration(ramp.step_seconds ?? ramp.stepSeconds) ?? 60,
      repeats: Number(ramp.repeats ?? 3),
      randomizeOrder: Boolean(ramp.randomize_order ?? ramp.randomizeOrder),
    },
    profilesEnabled: toPairs(raw.profiles_enabled ?? raw.profilesEnabled ?? ['oob', 'tuned']),
    raw,
    datasetConfig: options.dataset || null,
  };
}

/** Parse and normalize matrix.yaml text. */
export function loadMatrix(text, options = {}) {
  return normalizeMatrix(parseLooseYaml(text) || {}, options);
}

export function familyOperations(matrix, familyName) {
  const family = matrix.families[familyName];
  if (!family) return [];
  return family.operations;
}

/** Weighted pick; `uniform` must be in [0, 1). */
export function weightedPick(items, weights, uniform) {
  if (!items.length) return null;
  const total = weights.reduce((sum, weight) => sum + (Number(weight) > 0 ? Number(weight) : 0), 0);
  if (total <= 0) return items[Math.min(items.length - 1, Math.floor(uniform * items.length))];
  let threshold = uniform * total;
  for (let index = 0; index < items.length; index += 1) {
    const weight = Number(weights[index]) > 0 ? Number(weights[index]) : 0;
    threshold -= weight;
    if (threshold < 0) return items[index];
  }
  return items[items.length - 1];
}

/** Structural validation. Returns {errors, warnings}. */
export function validateMatrix(matrix) {
  const errors = [];
  const warnings = [];
  for (const [name, family] of Object.entries(matrix.families)) {
    if (!family.operations.length) errors.push(`family ${name} has no operations`);
    if (family.mix.length && family.mix.length !== family.operations.length) {
      errors.push(`family ${name} mix length ${family.mix.length} != operations ${family.operations.length}`);
    }
    if (family.mix.some((weight) => !Number.isFinite(weight) || weight < 0)) {
      errors.push(`family ${name} has a negative or non-numeric mix weight`);
    }
    const sum = family.mix.reduce((total, weight) => total + weight, 0);
    if (family.mix.length && Math.abs(sum - 100) > 0.01 && Math.abs(sum - 1) > 0.001) {
      warnings.push(`family ${name} mix sums to ${sum}, expected 100 or 1`);
    }
  }
  for (const entry of matrix.runOrder) {
    for (const family of entry.families) {
      if (!matrix.families[family]) errors.push(`run_order ${entry.phase} references unknown family ${family}`);
    }
    if (entry.profile && !matrix.profiles[entry.profile]) {
      errors.push(`run_order ${entry.phase} references unknown profile ${entry.profile}`);
    }
  }
  for (const [name, profile] of Object.entries(matrix.profiles)) {
    const { warmup, ramp, soak, cooldown, randomization } = profile;
    if (warmup.durationSeconds < 0 || ramp.durationSeconds <= 0 || soak.durationSeconds < 0 || cooldown.durationSeconds < 0) {
      errors.push(`profile ${name} has a negative duration`);
    }
    if (ramp.stepSeconds <= 0) errors.push(`profile ${name} ramp step must be positive`);
    if (ramp.fromRps < 0 || ramp.toRps <= 0) errors.push(`profile ${name} ramp rates must be positive`);
    const weights = randomization.familyWeights;
    if (weights.minWeight < 0 || weights.maxWeight <= 0 || weights.minWeight > weights.maxWeight) {
      errors.push(`profile ${name} family weight range is invalid`);
    }
    if (weights.reshuffleSeconds <= 0) errors.push(`profile ${name} reshuffle interval must be positive`);
    for (const kind of ['burst', 'lull']) {
      const spec = randomization[kind];
      if (spec.probability < 0 || spec.probability > 1) errors.push(`profile ${name} ${kind} probability must be in [0,1]`);
      if (spec.multiplier[0] <= 0 || spec.multiplier[1] < spec.multiplier[0]) errors.push(`profile ${name} ${kind} multiplier range is invalid`);
      if (spec.duration[0] < 0 || spec.duration[1] < spec.duration[0]) errors.push(`profile ${name} ${kind} duration range is invalid`);
    }
    if (randomization.thinkTimeMs.min < 0 || randomization.thinkTimeMs.max < randomization.thinkTimeMs.min) {
      errors.push(`profile ${name} think time range is invalid`);
    }
  }
  if (!matrix.profilesEnabled.length) warnings.push('no deployment profiles enabled');
  return { errors, warnings };
}

/** Deterministic weighted mix used by the dispatcher. */
export function pickOperation(matrix, familyName, uniform) {
  const family = matrix.families[familyName];
  if (!family) return { family: familyName, operation: null };
  return {
    family: familyName,
    operation: weightedPick(family.operations, family.weights, uniform),
    productPool: family.productPool,
  };
}
