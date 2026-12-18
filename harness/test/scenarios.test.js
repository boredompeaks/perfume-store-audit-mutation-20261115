import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadMatrix } from '../src/matrix.js';
import { buildLoadShape } from '../src/schedule.js';
import {
  buildCombinedScenario, buildFocusedScenario, buildRampScenario, buildThresholds, buildOptions, familiesForScenarioSet,
} from '../src/scenarios.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const matrix = loadMatrix(readFileSync(resolve(REPO, 'matrix.yaml'), 'utf8'));

test('combined scenario is one open-loop executor with the full envelope', () => {
  const shape = buildLoadShape(matrix.profiles.full_ramp, { seed: 1, matrix, families: Object.keys(matrix.families) });
  const scenario = buildCombinedScenario({ shape, platform: 'mock' });
  assert.equal(scenario.executor, 'ramping-arrival-rate');
  assert.equal(scenario.timeUnit, '1s');
  assert.ok(scenario.stages.length > 0);
  assert.ok(scenario.preAllocatedVUs > 0);
  assert.ok(scenario.maxVUs >= scenario.preAllocatedVUs);
  assert.equal(scenario.tags.phase, 'combined_full');
  assert.equal(scenario.tags.profile, 'full_ramp');
});

test('focused scenario uses the focused profile tags', () => {
  const shape = buildLoadShape(matrix.profiles.focused_ramp, { seed: 1, matrix, families: ['checkout', 'checkout_hot', 'admin'] });
  const scenario = buildFocusedScenario({ shape, platform: 'mock' });
  assert.equal(scenario.tags.phase, 'checkout_admin_focus');
  assert.equal(scenario.tags.profile, 'focused_ramp');
});

test('ramp support builds explicit integer stages', () => {
  const scenario = buildRampScenario({ family: 'cart', fromRps: 1, toRps: 9, durationSeconds: 120, stepSeconds: 30 });
  assert.equal(scenario.executor, 'ramping-arrival-rate');
  assert.equal(scenario.stages.length, 4);
  for (const stage of scenario.stages) assert.ok(Number.isInteger(stage.target));
  assert.equal(scenario.tags.family, 'cart');
});

test('thresholds reference the SLO and every requested family', () => {
  const thresholds = buildThresholds({ slo: matrix.slo, families: ['checkout', 'admin'] });
  assert.deepEqual(thresholds['bench_unexpected_error_rate'], ['rate<0.01']);
  assert.deepEqual(thresholds['bench_http_5xx_rate'], ['rate<=0']);
  assert.deepEqual(thresholds['bench_family_duration_ms{family:checkout}'], ['p(95)<1000']);
  assert.deepEqual(thresholds['bench_family_duration_ms{family:admin}'], ['p(95)<1000']);
  assert.equal(thresholds['bench_family_duration_ms{family:cart}'], undefined);
});

test('options merge scenarios and thresholds', () => {
  const options = buildOptions({
    scenarios: { probe: { executor: 'constant-vus', vus: 1, duration: '1s', tags: { family: 'cart' } } },
    slo: matrix.slo,
    families: familiesForScenarioSet({ probe: { tags: { family: 'cart' } } }),
  });
  assert.ok(options.scenarios.probe);
  assert.ok(options.thresholds['bench_family_duration_ms{family:cart}']);
  assert.ok(options.summaryTrendStats.includes('p(99)'));
});
