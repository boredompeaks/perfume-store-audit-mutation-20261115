/**
 * Canonical payment semantics.
 *
 * Every platform executes the same logical payment steps for `pay`:
 *
 *   intent   create/resolve the payment intent or payment session
 *   capture  authorize+capture, or the platform's synchronous equivalent
 *   verify   read the payment/transaction back and confirm the outcome
 *
 * A platform that genuinely has no capture step (for example an offline
 * cash-on-delivery provider) reports `n/a` with a precise reason instead of
 * pretending the work happened. Adapters may return platform-specific fields;
 * `normalizePaymentResult` keeps them and adds the canonical `payment` block.
 */

export const PAYMENT_STEPS = Object.freeze(['intent', 'capture', 'verify']);

function firstDefined(...values) {
  return values.find((value) => value !== undefined && value !== null);
}

/** Coerce one adapter's `pay` result into the shared logical shape. */
export function normalizePaymentResult(result = {}) {
  if (!result || typeof result !== 'object') {
    return { payment: { intent: false, capture: false, verify: false, 'n/a': 'empty result' } };
  }
  const orderId = firstDefined(result.orderId, result.order_id, result.order?.id) ?? null;
  const naReason = firstDefined(result.naReason, result['n/a'], result.captured === false ? result.reason : undefined) ?? null;
  const captured = result.captured === true
    || result.replayed === true
    || result.alreadyPaid === true
    || result.alreadyProcessed === true
    || Boolean(result.paymentId && result.payment?.captured)
    || Boolean(result.transactionId && result.amount !== undefined);
  const verified = result.verified === true
    || result.replayed === true
    || result.alreadyPaid === true
    || result.alreadyProcessed === true
    || captured;
  const intent = result.intent === true
    || captured
    || Boolean(result.paymentId)
    || Boolean(result.transactionId)
    || Boolean(result.redirectUrl)
    || Boolean(result.gatewayOrderId);
  return {
    ...result,
    orderId,
    payment: {
      intent,
      capture: captured,
      verify: verified,
      'n/a': captured ? null : naReason,
      provider: result.provider ?? result.providerId ?? result.provider_id ?? null,
    },
  };
}
