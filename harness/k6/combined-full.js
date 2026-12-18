/**
 * Combined full-ramp scenario.
 *
 * One open-loop ramping-arrival-rate scenario. The arrival envelope, burst and
 * lull events, family weight windows and think time are generated at init from
 * the seed in matrix.yaml (profile: full_ramp) and recorded in run metadata.
 *
 * Env overrides: PLATFORM, BENCH_PROFILE, BENCH_PHASE, BENCH_SEED,
 * BENCH_BASE_URL, BENCH_RUN_ID, BENCH_DEPLOY_PROFILE, BENCH_ADAPTER_DRIVER_URL,
 * BENCH_SUMMARY_PATH, plus every BENCH_* key documented in harness/README.md.
 */

import { createCombinedRuntime } from './lib/harness.js';

const runtime = createCombinedRuntime({
  phase: __ENV.BENCH_PHASE || 'combined_full',
  profileName: __ENV.BENCH_PROFILE || 'full_ramp',
  matrixText: open('../../matrix.yaml'),
});

export const options = runtime.options;

export function setup() {
  return runtime.setup();
}

export default function (data) {
  runtime.runIteration(data);
}

export function handleSummary(data) {
  return runtime.handleSummary(data);
}
