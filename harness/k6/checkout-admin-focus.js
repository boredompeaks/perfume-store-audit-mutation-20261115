/**
 * Checkout/admin focus scenario.
 *
 * Same seeded load-shape engine as combined-full.js, using the focused_ramp
 * profile and the checkout, checkout_hot and admin families from matrix.yaml.
 */

import { createCombinedRuntime } from './lib/harness.js';

const runtime = createCombinedRuntime({
  phase: 'checkout_admin_focus',
  profileName: __ENV.BENCH_PROFILE || 'focused_ramp',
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
