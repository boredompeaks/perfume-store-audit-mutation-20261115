import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const K6_DIR = resolve(REPO, 'harness/k6');

function parseK6Duration(text) {
  let seconds = 0;
  const pattern = /(\d+(?:\.\d+)?)(ms|s|m|h)/g;
  let match;
  while ((match = pattern.exec(String(text))) !== null) {
    const amount = Number(match[1]);
    const unit = match[2];
    if (unit === 'ms') seconds += amount / 1000;
    else if (unit === 's') seconds += amount;
    else if (unit === 'm') seconds += amount * 60;
    else if (unit === 'h') seconds += amount * 3600;
  }
  return seconds;
}

function inspect(file) {
  const result = spawnSync('k6', ['inspect', '--execution-requirements', resolve(K6_DIR, file)], {
    cwd: REPO,
    encoding: 'utf8',
    timeout: 120000,
  });
  if (result.error?.code === 'ENOENT') return { skip: true };
  assert.equal(result.status, 0, `k6 inspect ${file} failed:\n${result.stderr}`);
  return { report: JSON.parse(result.stdout) };
}

test('combined-full.js passes k6 inspect with one open-loop scenario', (t) => {
  const { skip, report } = inspect('combined-full.js');
  if (skip) return t.skip('k6 not installed');
  assert.deepEqual(Object.keys(report.scenarios), ['combined_full']);
  const scenario = report.scenarios.combined_full;
  assert.equal(scenario.executor, 'ramping-arrival-rate');
  assert.ok(Number.isInteger(scenario.startRate));
  assert.ok(scenario.startRate >= 1);
  assert.ok(scenario.stages.length > 10);
  const totalSeconds = scenario.stages.reduce((total, stage) => total + parseK6Duration(stage.duration), 0);
  assert.equal(totalSeconds, 840, 'warm-up 2m + ramp 8m + soak 3m + cool-down 1m');
  for (const stage of scenario.stages) assert.ok(Number.isInteger(stage.target), `target ${stage.target} is not an integer`);
  assert.equal(scenario.timeUnit, '1s');
  assert.ok(scenario.preAllocatedVUs > 0);
  assert.ok(scenario.maxVUs >= scenario.preAllocatedVUs);
  assert.ok(report.thresholds['bench_unexpected_error_rate']);
  assert.ok(report.thresholds['bench_http_5xx_rate']);
  assert.ok(report.thresholds['bench_family_duration_ms{family:checkout_hot}']);
});

test('checkout-admin-focus.js passes k6 inspect with the focused families', (t) => {
  const { skip, report } = inspect('checkout-admin-focus.js');
  if (skip) return t.skip('k6 not installed');
  assert.deepEqual(Object.keys(report.scenarios), ['checkout_admin_focus']);
  const scenario = report.scenarios.checkout_admin_focus;
  assert.equal(scenario.executor, 'ramping-arrival-rate');
  const totalSeconds = scenario.stages.reduce((total, stage) => total + parseK6Duration(stage.duration), 0);
  assert.equal(totalSeconds, 600, 'warm-up 1m + ramp 5m + soak 3m + cool-down 1m');
  for (const family of ['checkout', 'checkout_hot', 'admin']) {
    assert.ok(report.thresholds[`bench_family_duration_ms{family:${family}}`], `missing threshold ${family}`);
  }
});

test('ramp.js passes k6 inspect', (t) => {
  const { skip, report } = inspect('ramp.js');
  if (skip) return t.skip('k6 not installed');
  assert.deepEqual(Object.keys(report.scenarios), ['ramp']);
  assert.equal(report.scenarios.ramp.executor, 'ramping-arrival-rate');
  assert.ok(report.scenarios.ramp.stages.length >= 1);
});
