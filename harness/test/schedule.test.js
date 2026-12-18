import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadMatrix } from '../src/matrix.js';
import {
  buildLoadShape, selectIteration, buildK6Stages, buildRampStages, shapeMetadata, rateAt, weightWindowAt,
} from '../src/schedule.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const matrix = loadMatrix(readFileSync(resolve(REPO, 'matrix.yaml'), 'utf8'));
const profile = matrix.profiles.full_ramp;

function build(overrides = {}, env = {}) {
  return buildLoadShape(profile, { seed: 20261217, matrix, families: Object.keys(matrix.families), env, ...overrides });
}

test('full_ramp shape has warm-up, ramp, soak and cool-down durations', () => {
  const shape = build();
  assert.equal(shape.totalSeconds, 120 + 480 + 180 + 60);
  assert.deepEqual(shape.phaseSeconds, { warmup: 120, ramp: 480, soak: 180, cooldown: 60 });
  assert.ok(shape.maxRps >= 32);
  assert.ok(shape.maxRps <= 32 * 3);
});

test('segments are contiguous, integral and cover the whole run', () => {
  const shape = build();
  assert.equal(shape.segments[0].startSecond, 0);
  assert.equal(shape.segments[shape.segments.length - 1].endSecond, shape.totalSeconds);
  for (let index = 1; index < shape.segments.length; index += 1) {
    assert.equal(shape.segments[index].startSecond, shape.segments[index - 1].endSecond);
  }
  for (const segment of shape.segments) {
    assert.ok(Number.isInteger(segment.rps), `rps ${segment.rps} is not integral (k6 requires int targets)`);
    assert.ok(segment.rps >= 0);
  }
});

test('the same seed reproduces the exact schedule', () => {
  const first = build();
  const second = build();
  assert.equal(JSON.stringify(first.segments), JSON.stringify(second.segments));
  assert.equal(JSON.stringify(first.weightWindows), JSON.stringify(second.weightWindows));
  assert.equal(JSON.stringify(first.events), JSON.stringify(second.events));
  assert.equal(first.scheduleHash, second.scheduleHash);
});

test('a different seed changes the randomized parts', () => {
  const first = build();
  const second = build({}, { BENCH_SEED: '99' });
  assert.notEqual(first.seed, second.seed);
  assert.notEqual(JSON.stringify(first.weightWindows), JSON.stringify(second.weightWindows));
});

test('family weights are normalized and inside the configured range', () => {
  const shape = build();
  const { minWeight, maxWeight } = profile.randomization.familyWeights;
  assert.equal(shape.weightWindows.length, Math.ceil(shape.totalSeconds / 30));
  for (const window of shape.weightWindows) {
    const values = Object.values(window.weights);
    const sum = values.reduce((total, value) => total + value, 0);
    assert.ok(Math.abs(sum - 1) < 0.001, `weights sum ${sum}`);
    for (const [name, raw] of Object.entries(window.raw)) {
      assert.ok(raw >= minWeight - 1e-9 && raw <= maxWeight + 1e-9, `${name} raw ${raw}`);
    }
    assert.equal(Object.keys(window.weights).length, 7);
  }
});

test('bursts and lulls respect multiplier and duration bounds', () => {
  const shape = build();
  assert.ok(shape.events.length > 0, 'expected at least one seeded event');
  for (const event of shape.events) {
    assert.ok(event.durationSeconds >= 5 && event.durationSeconds <= 15);
    if (event.kind === 'burst') assert.ok(event.multiplier >= 1.5 && event.multiplier <= 3);
    if (event.kind === 'lull') assert.ok(event.multiplier >= 0.1 && event.multiplier <= 0.4);
  }
  // Events never overlap.
  for (let index = 1; index < shape.events.length; index += 1) {
    assert.ok(shape.events[index].startSecond >= shape.events[index - 1].endSecond);
  }
});

test('iteration selection is deterministic and stateless', () => {
  const shape = build();
  const args = { second: 400, iteration: 1234 };
  const first = selectIteration(shape, args);
  const second = selectIteration(shape, args);
  assert.deepEqual(first, second);
  assert.ok(Object.keys(shape.familySpecs).includes(first.family));
  assert.ok(first.thinkTimeMs >= 0 && first.thinkTimeMs <= 300);
  const other = selectIteration(shape, { second: 400, iteration: 1235 });
  assert.ok(other.family !== first.family || other.operation !== first.operation || other.thinkTimeMs !== first.thinkTimeMs);
});

test('selection follows the weight window for the second', () => {
  const shape = build();
  const window = weightWindowAt(shape, 400);
  const picks = Array.from({ length: 200 }, (_, iteration) => selectIteration(shape, { second: 400, iteration }));
  for (const pick of picks) assert.equal(pick.windowIndex, window.index);
});

test('environment overrides change durations, rates, seed and think time', () => {
  const shape = build({}, {
    BENCH_SEED: '7',
    BENCH_WARMUP_DURATION: '10',
    BENCH_RAMP_DURATION: '20',
    BENCH_SOAK_DURATION: '5',
    BENCH_COOLDOWN_DURATION: '5',
    BENCH_RAMP_TO: '50',
    BENCH_THINK_MIN: '10',
    BENCH_THINK_MAX: '20',
  });
  assert.equal(shape.seed, 7);
  assert.equal(shape.totalSeconds, 40);
  assert.deepEqual(shape.phaseSeconds, { warmup: 10, ramp: 20, soak: 5, cooldown: 5 });
  assert.deepEqual(shape.thinkTimeMs, { min: 10, max: 20 });
  assert.ok(shape.maxRps >= 50);
});

test('k6 stages cover the schedule and stay integral', () => {
  const shape = build();
  const { startRate, stages, preAllocatedVUs, maxVUs } = buildK6Stages(shape);
  assert.ok(Number.isInteger(startRate));
  assert.ok(startRate >= 1);
  assert.equal(stages.reduce((total, stage) => total + Number.parseInt(stage.duration, 10), 0), shape.totalSeconds);
  for (const stage of stages) {
    assert.ok(Number.isInteger(stage.target));
    assert.match(stage.duration, /^\d+s$/);
  }
  assert.ok(preAllocatedVUs >= 10);
  assert.ok(maxVUs >= preAllocatedVUs);
});

test('rateAt and metadata are bounded', () => {
  const shape = build();
  assert.equal(rateAt(shape, 0), shape.segments[0].rps);
  assert.equal(rateAt(shape, shape.totalSeconds + 100), shape.segments[shape.segments.length - 1].rps);
  const metadata = shapeMetadata(shape, { maxSegments: 2, maxWindows: 1, maxEvents: 1 });
  assert.equal(metadata.segments.length, 2);
  assert.equal(metadata.segmentsTruncated, true);
  assert.equal(metadata.weightWindows.length, 1);
  assert.equal(metadata.events.length, 1);
  assert.equal(metadata.durationSeconds, shape.totalSeconds);
});

test('a coarser rate time unit expresses sub-1 RPS exactly', () => {
  for (const rps of [0.2, 0.4, 0.6, 0.8, 1.0]) {
    const shape = build({}, {
      BENCH_RATE_TIME_UNIT: '5',
      BENCH_WARMUP_DURATION: '0',
      BENCH_RAMP_FROM: String(rps),
      BENCH_RAMP_TO: String(rps),
      BENCH_RAMP_DURATION: '60',
      BENCH_RAMP_STEP: '60',
      BENCH_SOAK_DURATION: '0',
      BENCH_COOLDOWN_DURATION: '0',
      BENCH_BURST_PROB: '0',
      BENCH_LULL_PROB: '0',
    });
    assert.equal(rateAt(shape, 0), rps);
    const { timeUnit, stages, startRate } = buildK6Stages(shape);
    assert.equal(timeUnit, '5s');
    assert.equal(stages.length, 1);
    assert.equal(stages[0].target, Math.round(rps * 5));
    assert.equal(startRate, Math.max(1, Math.round(rps * 5)));
  }
});

test('generic ramp stages', () => {
  const stages = buildRampStages({ fromRps: 1, toRps: 10, durationSeconds: 300, stepSeconds: 60 });
  assert.equal(stages.length, 5);
  assert.equal(stages[stages.length - 1].target, 10);
  const linear = buildRampStages({ fromRps: 1, toRps: 10, durationSeconds: 300, mode: 'linear' });
  assert.equal(linear.length, 2);
});
