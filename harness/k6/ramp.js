/**
 * Generic ramp support for one family.
 *
 * Env: BENCH_FAMILY, BENCH_RAMP_FROM, BENCH_RAMP_TO, BENCH_RAMP_DURATION,
 * BENCH_RAMP_STEP, BENCH_RAMP_MODE (step|linear), PLATFORM, BENCH_BASE_URL.
 */

import { createRampRuntime } from './lib/harness.js';

const runtime = createRampRuntime({ matrixText: open('../../matrix.yaml') });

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
