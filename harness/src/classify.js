/**
 * Expected-negative vs unexpected-error classification.
 *
 * Adapters come from different codebases and use different error classes, so
 * classification is duck-typed from public markers only:
 *   expected: true                      -> expected negative
 *   name/code matching ExpectedNegative  -> expected negative
 *   code CAPABILITY_GAP / message N/A:  -> capability gap (never a failure)
 *   status 401/403 or AuthError          -> auth error (unexpected by default)
 *   status 429                          -> rate limited
 *   5xx / transport / timeout           -> unexpected error
 *   any other unmarked 4xx              -> unexpected error
 *
 * Equivalent negatives must classify the same way on every adapter, whether
 * the adapter throws a dedicated ExpectedNegative class (Cartwright, Medusa,
 * WooCommerce), marks a GraphQL error (Saleor) or throws a plain PlatformError
 * with an HTTP status (Bagisto). The canonical rule is therefore status-based:
 * a 4xx that is not auth (401/403), rate limiting (429) or a timeout (408) is a
 * client rejection -> expected negative. Auth/rate/timeout keep their own
 * outcomes and 5xx stays an unexpected error.
 */

export const OUTCOMES = Object.freeze({
  OK: 'ok',
  EXPECTED_NEGATIVE: 'expected_negative',
  CAPABILITY_GAP: 'capability_gap',
  UNEXPECTED_ERROR: 'unexpected_error',
  TRANSPORT_ERROR: 'transport_error',
  AUTH_ERROR: 'auth_error',
  RATE_LIMITED: 'rate_limited',
  TIMEOUT: 'timeout',
});

const UNEXPECTED = new Set([
  OUTCOMES.UNEXPECTED_ERROR,
  OUTCOMES.TRANSPORT_ERROR,
  OUTCOMES.AUTH_ERROR,
  OUTCOMES.RATE_LIMITED,
  OUTCOMES.TIMEOUT,
]);

export function isUnexpected(outcome) {
  return UNEXPECTED.has(outcome);
}

export function isFailure(outcome) {
  return isUnexpected(outcome);
}

export function isCapabilityGap(outcome) {
  return outcome === OUTCOMES.CAPABILITY_GAP;
}

function statusOf(error) {
  const status = error?.status ?? error?.statusCode ?? error?.details?.status ?? error?.response?.status;
  const number = Number(status);
  return Number.isFinite(number) ? number : null;
}

function codeOf(error) {
  return error?.code ?? error?.details?.code ?? error?.graphQLErrors?.[0]?.extensions?.code ?? null;
}

function nameOf(error) {
  return String(error?.name || error?.constructor?.name || '');
}

/**
 * HTTP statuses that are equivalent to a provoked negative regardless of how
 * the adapter surfaced them. Auth, throttling and timeouts are deliberately
 * excluded: they have dedicated outcomes and count as failures.
 */
export function isExpectedNegativeStatus(status) {
  const number = Number(status);
  if (!Number.isFinite(number)) return false;
  if (number < 400 || number >= 500) return false;
  return ![401, 403, 408, 429].includes(number);
}

export function classifyHttpStatus(status, { expected = [], negative = [] } = {}) {
  const number = Number(status);
  if (negative.includes(number)) return OUTCOMES.EXPECTED_NEGATIVE;
  if (expected.includes(number)) return OUTCOMES.OK;
  if (number === 429) return OUTCOMES.RATE_LIMITED;
  if (number === 401 || number === 403) return OUTCOMES.AUTH_ERROR;
  if (number === 408 || number === 504) return OUTCOMES.TIMEOUT;
  if (number >= 500) return OUTCOMES.UNEXPECTED_ERROR;
  if (number >= 400) return OUTCOMES.UNEXPECTED_ERROR;
  return OUTCOMES.OK;
}

/** Classify a thrown error (or null for success). */
export function classifyError(error, context = {}) {
  if (!error) {
    return { outcome: OUTCOMES.OK, expected: true, code: null, status: context.status ?? null, message: '' };
  }
  const code = codeOf(error);
  const status = statusOf(error);
  const name = nameOf(error);
  const message = String(error.message ?? error).slice(0, 500);
  const base = { code, status, message, name };

  if (code === 'CAPABILITY_GAP' || /CapabilityGap/i.test(name) || /^N\/A:/.test(message)) {
    return { ...base, outcome: OUTCOMES.CAPABILITY_GAP, expected: true };
  }
  if (error.expected === true || /ExpectedNegative/i.test(name) || /EXPECTED_NEGATIVE/i.test(String(code))) {
    return { ...base, outcome: OUTCOMES.EXPECTED_NEGATIVE, expected: true };
  }
  if (/Timeout|AbortError/i.test(name) || /TIMEOUT/i.test(String(code)) || status === 408 || status === 504) {
    return { ...base, outcome: OUTCOMES.TIMEOUT, expected: false, retryable: true };
  }
  if (/Transport|Network|Connection/i.test(name) || /TRANSPORT|NETWORK|ECONN/i.test(String(code))) {
    return { ...base, outcome: OUTCOMES.TRANSPORT_ERROR, expected: false, retryable: true };
  }
  if (status === 429) return { ...base, outcome: OUTCOMES.RATE_LIMITED, expected: false, retryable: true };
  if (status === 401 || status === 403 || /Auth/i.test(name) || /UNAUTHENTICATED|FORBIDDEN/i.test(String(code))) {
    return { ...base, outcome: OUTCOMES.AUTH_ERROR, expected: false };
  }
  if (status !== null && status >= 500) {
    return { ...base, outcome: OUTCOMES.UNEXPECTED_ERROR, expected: false, retryable: true };
  }
  if (isExpectedNegativeStatus(status)) {
    return { ...base, outcome: OUTCOMES.EXPECTED_NEGATIVE, expected: true };
  }
  if (status !== null && status >= 400) {
    return { ...base, outcome: OUTCOMES.UNEXPECTED_ERROR, expected: false };
  }
  return { ...base, outcome: OUTCOMES.UNEXPECTED_ERROR, expected: false };
}

/** Whether an outcome counts against the SLO unexpected-error budget. */
export function countsAgainstSlo(outcome) {
  return isUnexpected(outcome);
}

/** Merge an adapter error with harness context for reporting. */
export function describeOutcome(error, context = {}) {
  const classified = classifyError(error, context);
  return {
    ...classified,
    family: context.family ?? null,
    operation: context.operation ?? null,
    route: context.route ?? null,
    step: context.step ?? null,
  };
}
