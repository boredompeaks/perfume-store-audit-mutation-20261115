/**
 * SLO, knee and failure detection (post hoc).
 *
 * SLO from matrix.yaml: p95 <= p95_ms, unexpected error rate < threshold,
 * zero sustained 5xx. A step meets the SLO when all three hold. The knee is
 * the highest offered rate that meets it; failure is the first *sustained*
 * violation (a configurable number of consecutive violating steps). Steps are
 * produced by steps.js from captured k6 samples.
 */

import { round } from './stats.js';

export const DEFAULT_SUSTAINED_STEPS = 2;

function unexpectedRate(step) {
  if (Number.isFinite(step.unexpected_error_rate)) return step.unexpected_error_rate;
  const errors = step.errors || {};
  const unexpected = Number(errors.unexpected_error ?? 0)
    + Number(errors.transport_error ?? 0)
    + Number(errors.auth_error ?? 0)
    + Number(errors.rate_limited ?? 0)
    + Number(errors.timeout ?? 0);
  const total = Number(step.requests ?? step.total ?? 0);
  if (!total) return 0;
  return unexpected / total;
}

function count5xx(step) {
  const statuses = step.status_counts || {};
  return Object.entries(statuses).reduce((sum, [status, count]) => (Number(status) >= 500 ? sum + Number(count) : sum), 0);
}

/** Evaluate one step against an SLO object. */
export function evaluateStep(step, slo) {
  const violations = [];
  const p95 = Number(step.p95_ms ?? 0);
  if (p95 > slo.p95Ms) violations.push({ metric: 'p95_ms', observed: p95, threshold: slo.p95Ms });
  const errorRate = unexpectedRate(step);
  if (errorRate >= slo.unexpectedErrorRate) {
    violations.push({ metric: 'unexpected_error_rate', observed: round(errorRate, 6), threshold: slo.unexpectedErrorRate });
  }
  const fiveXx = Number(step.sustained_5xx ?? count5xx(step));
  if (fiveXx > slo.sustained5xx) {
    violations.push({ metric: 'sustained_5xx', observed: fiveXx, threshold: slo.sustained5xx });
  }
  return {
    meetsSlo: violations.length === 0,
    violations,
    observed: {
      p95_ms: p95,
      unexpected_error_rate: round(errorRate, 6),
      sustained_5xx: fiveXx,
    },
  };
}

/**
 * Annotate every step with slo_ok and knee, and find the failure point.
 * `sustainedSteps` consecutive violations constitute a failure.
 */
export function analyzeSteps(steps, slo, { sustainedSteps = DEFAULT_SUSTAINED_STEPS } = {}) {
  const evaluated = steps.map((step, index) => {
    const result = evaluateStep(step, slo);
    return { ...step, index, ...result, slo_ok: result.meetsSlo, knee: false };
  });

  let failureIndex = -1;
  let streak = 0;
  for (let index = 0; index < evaluated.length; index += 1) {
    if (evaluated[index].meetsSlo) {
      streak = 0;
      continue;
    }
    streak += 1;
    if (streak >= Math.max(1, sustainedSteps)) {
      failureIndex = index - streak + 1;
      break;
    }
  }

  const beforeFailure = failureIndex === -1 ? evaluated : evaluated.slice(0, failureIndex);
  const passing = beforeFailure.filter((step) => step.meetsSlo);
  const knee = passing.length
    ? passing.reduce((best, step) => (Number(step.offered_rps) >= Number(best.offered_rps) ? step : best), passing[0])
    : null;
  if (knee) {
    const target = evaluated.find((step) => step.index === knee.index);
    if (target) target.knee = true;
  }

  return {
    slo,
    sustainedSteps,
    steps: evaluated,
    knee: knee ? {
      index: knee.index,
      offered_rps: knee.offered_rps,
      achieved_rps: knee.achieved_rps,
      p95_ms: knee.p95_ms,
    } : null,
    failure: failureIndex === -1 ? null : {
      index: failureIndex,
      offered_rps: evaluated[failureIndex].offered_rps,
      violations: evaluated[failureIndex].violations,
    },
  };
}

/** Compact at-a-glance result for logs and verdict limitations. */
export function summarizeAnalysis(analysis) {
  return {
    knee_rps: analysis.knee ? analysis.knee.offered_rps : null,
    failure_rps: analysis.failure ? analysis.failure.offered_rps : null,
    steps: analysis.steps.length,
    violations: analysis.steps.filter((step) => !step.meetsSlo).length,
  };
}
