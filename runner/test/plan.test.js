'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildPlan, mulberry32, hashString, shuffle } = require('../plan');
const bench = require('../lib/bench');

function matrixData() {
  return bench.loadYamlTolerant(path.join(bench.REPO_ROOT, 'matrix.yaml')).data;
}

function plan(overrides = {}) {
  return buildPlan({
    matrix: path.join(bench.REPO_ROOT, 'matrix.yaml'),
    seed: 20260101,
    repeats: null,
    warmup: 60,
    cooldown: 60,
    phases: [],
    platforms: [],
    profiles: [],
    ...overrides,
  });
}

test('run_order is expanded in matrix.yaml order with checkout_admin_focus second', () => {
  const runnable = matrixData().run_order.filter((entry) => Array.isArray(entry.families));
  const result = plan();
  assert.equal(result.phases[0].phase, runnable[0].phase);
  assert.equal(result.phases[1].phase, 'checkout_admin_focus');
});

test('matrix.yaml needs no prose repair now that its prose is commented', () => {
  const result = plan();
  assert.equal(result.matrix.repaired_prose, false);
});

test('leading prose repair is reported, not hidden', () => {
  const file = path.join(os.tmpdir(), `matrix-prose-${process.pid}.yaml`);
  fs.writeFileSync(file, 'two prose lines\nbefore the first key\nrun_order:\n  - phase: x\n    families: [a]\n');
  try {
    const loaded = bench.loadYamlTolerant(file);
    assert.equal(loaded.repaired, true);
    assert.equal(loaded.data.run_order[0].phase, 'x');
  } finally {
    fs.rmSync(file, { force: true });
  }
});

test('plan covers five platforms x enabled profiles x repetitions for every runnable phase', () => {
  const result = plan();
  const matrix = matrixData();
  const phases = matrix.run_order.filter((entry) => Array.isArray(entry.families)).map((entry) => entry.phase);
  const repeats = Number(matrix.ramp?.repeats ?? 3);
  const profiles = Array.isArray(matrix.profiles_enabled) ? matrix.profiles_enabled : ['oob', 'tuned'];
  const perPhase = bench.PLATFORMS.length * profiles.length * repeats;
  assert.equal(result.counts.total, perPhase * phases.length);
  for (const phase of phases.slice(0, 2)) {
    assert.equal(result.counts.by_phase[phase], perPhase, phase);
  }
  for (const platform of bench.PLATFORMS) {
    assert.equal(result.counts.by_platform[platform], profiles.length * repeats * phases.length, platform);
  }
});

test('each platform step is ready when its adapter exists, otherwise blocked as N/A', () => {
  const result = plan();
  const stepsPerPlatform = result.counts.total / bench.PLATFORMS.length;
  for (const platform of bench.PLATFORMS) {
    const steps = result.steps.filter((step) => step.platform === platform);
    const present = bench.adapterPresent(platform);
    assert.equal(steps.length, stepsPerPlatform);
    assert.ok(steps.every((step) => step.status === (present ? 'ready' : 'blocked')), platform);
    if (!present) assert.ok(steps.every((step) => /N\/A/.test(step.blocker)), platform);
  }
});

test('tbd phase is not expanded into steps', () => {
  const result = plan();
  assert.ok(!result.steps.some((step) => step.phase === 'tbd'));
});

test('plan is deterministic for a seed and changes with another seed', () => {
  const a = plan({ seed: 7 });
  const b = plan({ seed: 7 });
  const c = plan({ seed: 8 });
  assert.deepEqual(a.steps.map((s) => s.id), b.steps.map((s) => s.id));
  assert.notDeepEqual(a.steps.map((s) => s.id), c.steps.map((s) => s.id));
});

test('randomized repetition order contains each repetition exactly once', () => {
  const random = mulberry32(hashString('x'));
  const order = shuffle([1, 2, 3], random);
  assert.deepEqual([...order].sort(), [1, 2, 3]);
});
