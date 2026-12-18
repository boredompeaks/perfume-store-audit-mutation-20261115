/**
 * Seeded programmatic load shape.
 *
 * One open-loop arrival envelope is generated at init from the profile in
 * matrix.yaml plus environment overrides:
 *
 *   warm-up   linear from_rps -> to_rps
 *   ramp      from_rps -> to_rps, in `step` stages (stepwise by default)
 *   soak      constant at the final ramp rate
 *   cool-down linear back to the configured floor
 *
 * On top of the envelope, seeded burst/lull events multiply the arrival rate,
 * and family weights are reshuffled on a fixed interval from the seeded
 * [min_weight, max_weight] range. The dispatcher uses the weight window that
 * covers the current second; arrivals themselves stay open-loop because the
 * k6 executor owns the arrival rate.
 */

import { hashUnit, mulberry32, randRange, configHash } from './rng.js';

function envNumber(env, key, fallback) {
  if (env && env[key] !== undefined && env[key] !== '') {
    const value = Number(env[key]);
    if (Number.isFinite(value)) return value;
  }
  return fallback;
}

function round(value, digits = 3) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** Apply BENCH_* environment overrides to a normalized profile. */
export function resolveProfileEnv(profile, env = {}) {
  const resolved = JSON.parse(JSON.stringify(profile));
  resolved.seed = envNumber(env, 'BENCH_SEED', profile.randomization.seed);
  resolved.warmup.durationSeconds = envNumber(env, 'BENCH_WARMUP_DURATION', profile.warmup.durationSeconds);
  resolved.warmup.fromRps = envNumber(env, 'BENCH_WARMUP_FROM', profile.warmup.fromRps);
  resolved.warmup.toRps = envNumber(env, 'BENCH_WARMUP_TO', profile.warmup.toRps);
  resolved.ramp.durationSeconds = envNumber(env, 'BENCH_RAMP_DURATION', profile.ramp.durationSeconds);
  resolved.ramp.fromRps = envNumber(env, 'BENCH_RAMP_FROM', profile.ramp.fromRps);
  resolved.ramp.toRps = envNumber(env, 'BENCH_RAMP_TO', profile.ramp.toRps);
  resolved.ramp.stepSeconds = envNumber(env, 'BENCH_RAMP_STEP', profile.ramp.stepSeconds);
  resolved.soak.durationSeconds = envNumber(env, 'BENCH_SOAK_DURATION', profile.soak.durationSeconds);
  resolved.cooldown.durationSeconds = envNumber(env, 'BENCH_COOLDOWN_DURATION', profile.cooldown.durationSeconds);
  resolved.rampMode = env.BENCH_RAMP_MODE || 'step';
  resolved.randomization.familyWeights.minWeight = envNumber(
    env, 'BENCH_WEIGHT_MIN', profile.randomization.familyWeights.minWeight,
  );
  resolved.randomization.familyWeights.maxWeight = envNumber(
    env, 'BENCH_WEIGHT_MAX', profile.randomization.familyWeights.maxWeight,
  );
  resolved.randomization.familyWeights.reshuffleSeconds = envNumber(
    env, 'BENCH_RESHUFFLE', profile.randomization.familyWeights.reshuffleSeconds,
  );
  resolved.randomization.burst.probability = envNumber(
    env, 'BENCH_BURST_PROB', profile.randomization.burst.probability,
  );
  resolved.randomization.lull.probability = envNumber(
    env, 'BENCH_LULL_PROB', profile.randomization.lull.probability,
  );
  resolved.randomization.thinkTimeMs.min = envNumber(
    env, 'BENCH_THINK_MIN', profile.randomization.thinkTimeMs.min,
  );
  resolved.randomization.thinkTimeMs.max = envNumber(
    env, 'BENCH_THINK_MAX', profile.randomization.thinkTimeMs.max,
  );
  resolved.preAllocatedVUs = envNumber(env, 'BENCH_PRE_VUS', null);
  resolved.maxVUs = envNumber(env, 'BENCH_MAX_VUS', null);
  // k6 arrival-rate targets are integers per timeUnit. The default unit is
  // one second, which cannot express sub-1 RPS (0.2 rounds to 0). A coarser
  // unit (e.g. 5s) keeps low-rate ramps exact; 1s is the unchanged default.
  resolved.rateTimeUnitSeconds = Math.max(1, Math.round(envNumber(env, 'BENCH_RATE_TIME_UNIT', 1)));
  return resolved;
}

function baseEnvelope(profile) {
  const rates = [];
  const phases = [];
  const push = (rate, phase) => {
    rates.push(Math.max(0, round(rate)));
    phases.push(phase);
  };
  const { warmup, ramp, soak, cooldown } = profile;

  const warmupSeconds = Math.max(0, Math.round(warmup.durationSeconds));
  for (let second = 0; second < warmupSeconds; second += 1) {
    const progress = warmupSeconds === 0 ? 1 : (second + 1) / warmupSeconds;
    push(warmup.fromRps + (warmup.toRps - warmup.fromRps) * progress, 'warmup');
  }

  const rampSeconds = Math.max(0, Math.round(ramp.durationSeconds));
  const step = Math.max(1, Math.round(ramp.stepSeconds));
  const stageCount = Math.max(1, Math.ceil(rampSeconds / step));
  for (let second = 0; second < rampSeconds; second += 1) {
    if (profile.rampMode === 'linear') {
      push(ramp.fromRps + (ramp.toRps - ramp.fromRps) * (second / Math.max(1, rampSeconds)), 'ramp');
    } else {
      const stage = Math.min(stageCount - 1, Math.floor(second / step));
      const target = ramp.fromRps + ((ramp.toRps - ramp.fromRps) * (stage + 1)) / stageCount;
      push(target, 'ramp');
    }
  }

  const soakSeconds = Math.max(0, Math.round(soak.durationSeconds));
  for (let second = 0; second < soakSeconds; second += 1) push(ramp.toRps, 'soak');

  const cooldownSeconds = Math.max(0, Math.round(cooldown.durationSeconds));
  for (let second = 0; second < cooldownSeconds; second += 1) {
    const progress = cooldownSeconds === 0 ? 1 : (second + 1) / cooldownSeconds;
    push(ramp.toRps + (cooldown.toRps - ramp.toRps) * progress, 'cooldown');
  }

  return { rates, phases };
}

function generateEvents(profile, totalSeconds, seed) {
  const rng = mulberry32((seed ^ 0x9e3779b9) >>> 0);
  const events = [];
  let busyUntil = 0;
  const windowSeconds = 30;
  for (let windowStart = 0; windowStart < totalSeconds; windowStart += windowSeconds) {
    for (const kind of ['burst', 'lull']) {
      const spec = profile.randomization[kind];
      if (spec.probability <= 0) continue;
      if (rng() >= spec.probability) continue;
      const duration = Math.round(randRange(rng, spec.duration[0], spec.duration[1]));
      const start = Math.min(totalSeconds - 1, windowStart + Math.floor(rng() * windowSeconds));
      if (start < busyUntil) continue; // never overlap events
      const end = Math.min(totalSeconds, start + Math.max(1, duration));
      const multiplier = round(randRange(rng, spec.multiplier[0], spec.multiplier[1]), 4);
      events.push({ kind, startSecond: start, endSecond: end, multiplier, durationSeconds: end - start });
      busyUntil = end;
    }
  }
  return events.sort((a, b) => a.startSecond - b.startSecond);
}

function applyEvents(rates, events) {
  const shaped = rates.slice();
  for (const event of events) {
    for (let second = event.startSecond; second < event.endSecond && second < shaped.length; second += 1) {
      shaped[second] = round(Math.max(0, shaped[second] * event.multiplier));
    }
  }
  return shaped;
}

function coalesce(rates, phases, quantum = 1) {
  const segments = [];
  const step = quantum > 0 ? quantum : 1;
  for (let second = 0; second < rates.length; second += 1) {
    // k6 arrival-rate targets are integers per timeUnit. `quantum` is
    // 1 / timeUnitSeconds: 1 for the default 1s unit, 0.2 for 5s.
    const rps = Number((Math.max(0, Math.round(rates[second] / step)) * step).toFixed(6));
    const last = segments[segments.length - 1];
    if (last && last.rps === rps && last.phase === phases[second]) {
      last.endSecond = second + 1;
      last.idealRps = Math.max(last.idealRps, rates[second]);
      continue;
    }
    segments.push({
      startSecond: second,
      endSecond: second + 1,
      rps,
      idealRps: round(rates[second]),
      phase: phases[second],
    });
  }
  return segments;
}

function generateWeightWindows(profile, totalSeconds, families, seed) {
  const rng = mulberry32((seed ^ 0x85ebca6b) >>> 0);
  const names = families.slice();
  const reshuffle = Math.max(1, Math.round(profile.randomization.familyWeights.reshuffleSeconds));
  const { minWeight, maxWeight } = profile.randomization.familyWeights;
  const windows = [];
  for (let start = 0; start < totalSeconds; start += reshuffle) {
    const raw = {};
    let total = 0;
    for (const name of names) {
      raw[name] = round(randRange(rng, minWeight, maxWeight), 6);
      total += raw[name];
    }
    const weights = {};
    for (const name of names) weights[name] = round(raw[name] / total, 6);
    windows.push({ startSecond: start, endSecond: Math.min(totalSeconds, start + reshuffle), weights, raw });
  }
  return windows;
}

/**
 * Build the complete deterministic load shape.
 * @param {object} profile normalized matrix profile (see matrix.js)
 * @param {{seed?: number, env?: object, families?: string[], matrix?: object}} options
 */
export function buildLoadShape(profile, options = {}) {
  const resolved = resolveProfileEnv(profile, options.env || {});
  const envSeed = options.env?.BENCH_SEED;
  const seed = Number(
    envSeed !== undefined && envSeed !== ''
      ? envSeed
      : (options.seed ?? resolved.seed ?? 20261217),
  );
  const families = (options.families || Object.keys(options.matrix?.families || {})).slice();
  if (!families.length) throw new Error('buildLoadShape requires at least one family');
  const { rates, phases } = baseEnvelope(resolved);
  const totalSeconds = rates.length;
  const events = generateEvents(resolved, totalSeconds, seed);
  const shapedRates = applyEvents(rates, events);
  const segments = coalesce(shapedRates, phases, 1 / (resolved.rateTimeUnitSeconds || 1));
  const weightWindows = generateWeightWindows(resolved, totalSeconds, families, seed);

  const shape = {
    profile: profile.name,
    seed,
    rampMode: resolved.rampMode,
    totalSeconds,
    thinkTimeMs: { ...resolved.randomization.thinkTimeMs },
    preAllocatedVUs: resolved.preAllocatedVUs,
    maxVUs: resolved.maxVUs,
    families,
    familySpecs: Object.fromEntries(
      families.map((name) => [name, {
        operations: options.matrix?.families?.[name]?.operations || [],
        weights: options.matrix?.families?.[name]?.weights || [],
        productPool: options.matrix?.families?.[name]?.productPool || 'cold',
      }]),
    ),
    segments,
    weightWindows,
    events,
    baseRates: rates,
    shapedRates,
    phases,
    config: resolved,
    maxRps: shapedRates.reduce((max, rate) => Math.max(max, rate), 0),
    phaseSeconds: phases.reduce((acc, phase) => {
      acc[phase] = (acc[phase] || 0) + 1;
      return acc;
    }, {}),
  };
  shape.scheduleHash = configHash({
    seed,
    segments,
    weightWindows,
    thinkTimeMs: shape.thinkTimeMs,
    profile: profile.name,
  });
  shape.configHash = configHash(resolved);
  return shape;
}

/** Arrival rate at a second (piecewise constant over coalesced segments). */
export function rateAt(shape, second) {
  const clamped = Math.max(0, Math.min(shape.totalSeconds - 1, Math.floor(second)));
  // Segments are contiguous; binary search keeps long schedules cheap.
  let low = 0;
  let high = shape.segments.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (shape.segments[mid].startSecond <= clamped) low = mid;
    else high = mid - 1;
  }
  return shape.segments[low]?.rps ?? 0;
}

export function weightWindowAt(shape, second) {
  const index = Math.max(0, Math.min(
    shape.weightWindows.length - 1,
    Math.floor(Math.max(0, second) / Math.max(1, shape.config.randomization.familyWeights.reshuffleSeconds)),
  ));
  return { index, ...shape.weightWindows[index] };
}

/**
 * Stateless per-iteration selection. `iteration` is the scenario iteration
 * index (k6: exec.scenario.iterationInTest) so VUs agree without shared state.
 */
export function selectIteration(shape, { second = 0, iteration = 0 } = {}) {
  const window = weightWindowAt(shape, second);
  const names = Object.keys(window.weights);
  const weights = names.map((name) => window.weights[name]);
  const family = weightedPickLocal(names, weights, hashUnit(shape.seed, 'family', window.index, iteration));
  const spec = shape.familySpecs[family] || { operations: [], weights: [], productPool: 'cold' };
  const operation = weightedPickLocal(
    spec.operations,
    spec.weights.length ? spec.weights : spec.operations.map(() => 1),
    hashUnit(shape.seed, 'operation', family, window.index, iteration),
  );
  const thinkTimeMs = shape.thinkTimeMs.min
    + (shape.thinkTimeMs.max - shape.thinkTimeMs.min) * hashUnit(shape.seed, 'think', iteration);
  return {
    family,
    operation,
    productPool: spec.productPool,
    thinkTimeMs: Math.round(thinkTimeMs),
    windowIndex: window.index,
    windowWeights: window.weights,
  };
}

function weightedPickLocal(items, weights, uniform) {
  if (!items.length) return null;
  const total = weights.reduce((sum, weight) => sum + Math.max(0, Number(weight) || 0), 0);
  if (total <= 0) return items[Math.min(items.length - 1, Math.floor(uniform * items.length))];
  let threshold = uniform * total;
  for (let index = 0; index < items.length; index += 1) {
    threshold -= Math.max(0, Number(weights[index]) || 0);
    if (threshold < 0) return items[index];
  }
  return items[items.length - 1];
}

/** k6 ramping-arrival-rate stage list derived from the coalesced envelope. */
export function buildK6Stages(shape) {
  const timeUnitSeconds = Math.max(1, Math.round(shape.config?.rateTimeUnitSeconds || 1));
  const stages = shape.segments.map((segment) => ({
    target: Math.max(0, Math.round(segment.rps * timeUnitSeconds)),
    duration: `${segment.endSecond - segment.startSecond}s`,
  }));
  const startRate = Math.max(1, Math.round((shape.segments[0]?.rps ?? 1) * timeUnitSeconds));
  const maxRps = Math.max(startRate / timeUnitSeconds, shape.maxRps);
  const averageIterationSeconds = 0.5 + shape.thinkTimeMs.max / 1000;
  const preAllocatedVUs = shape.preAllocatedVUs
    ?? Math.max(10, Math.ceil(maxRps * averageIterationSeconds * 1.5));
  const maxVUs = shape.maxVUs ?? Math.max(preAllocatedVUs, Math.ceil(preAllocatedVUs * 2));
  return { startRate, timeUnit: `${timeUnitSeconds}s`, stages, preAllocatedVUs, maxVUs };
}

/** Generic ramp support for the `ramp` phase (one family, linear or step). */
export function buildRampStages({ fromRps = 1, toRps = 10, durationSeconds = 300, stepSeconds = 60, mode = 'step' } = {}) {
  const stages = [];
  if (mode === 'linear') {
    stages.push({ target: Math.max(0, Math.round(fromRps)), duration: `${Math.max(1, Math.round(durationSeconds / 2))}s` });
    stages.push({ target: Math.max(0, Math.round(toRps)), duration: `${Math.max(1, Math.round(durationSeconds / 2))}s` });
    return stages;
  }
  const steps = Math.max(1, Math.ceil(durationSeconds / stepSeconds));
  for (let index = 0; index < steps; index += 1) {
    const target = fromRps + ((toRps - fromRps) * (index + 1)) / steps;
    const remaining = durationSeconds - index * stepSeconds;
    stages.push({ target: Math.max(0, Math.round(target)), duration: `${Math.round(Math.min(stepSeconds, remaining))}s` });
  }
  return stages;
}

/** Bounded run metadata (safe for verdict.json and k6 summaries). */
export function shapeMetadata(shape, { maxSegments = 2000, maxWindows = 200, maxEvents = 200 } = {}) {
  const eventCounts = shape.events.reduce((acc, event) => {
    acc[event.kind] = (acc[event.kind] || 0) + 1;
    return acc;
  }, {});
  return {
    profile: shape.profile,
    seed: shape.seed,
    rampMode: shape.rampMode,
    durationSeconds: shape.totalSeconds,
    phaseSeconds: shape.phaseSeconds,
    maxRps: round(shape.maxRps),
    segmentCount: shape.segments.length,
    weightWindowCount: shape.weightWindows.length,
    eventCounts,
    thinkTimeMs: shape.thinkTimeMs,
    scheduleHash: shape.scheduleHash,
    configHash: shape.configHash,
    segments: shape.segments.slice(0, maxSegments),
    segmentsTruncated: shape.segments.length > maxSegments,
    weightWindows: shape.weightWindows.slice(0, maxWindows).map((window) => ({
      startSecond: window.startSecond,
      endSecond: window.endSecond,
      weights: window.weights,
    })),
    weightWindowsTruncated: shape.weightWindows.length > maxWindows,
    events: shape.events.slice(0, maxEvents),
    eventsTruncated: shape.events.length > maxEvents,
  };
}
