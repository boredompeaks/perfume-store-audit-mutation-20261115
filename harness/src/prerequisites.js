/**
 * In-VU prerequisites for dependent operations.
 *
 * A dependent operation must address state this VU actually created. Without
 * priming, cartUpdate/cartRemove run against a missing line and pay/orderRead
 * read an order the session does not own (a meaningless 404). The harness
 * dispatches these prerequisite operations for real: nothing is cached,
 * synthesized or marked successful on their behalf.
 *
 * The plan is deliberately shallow (no recursion): checkout itself needs a
 * cart line, so a missing order primes cartAdd and then checkout.
 */

const CART_LINE_OPERATIONS = Object.freeze(['cartUpdate', 'cartRemove']);
// Cart operations mutate the session's cart: without a customer login there
// is no cart to address, so they are as dependent on auth as checkout is.
const CART_OPERATIONS = Object.freeze(['cartAdd', ...CART_LINE_OPERATIONS, 'couponApply']);

function needsLogin(state) {
  return !state.session;
}

/** Operations to run, in order, before `operation` in this VU. */
export function prerequisiteOperations(operation, state = {}) {
  const plan = [];
  if (!state) return plan;
  if (CART_LINE_OPERATIONS.includes(operation)) {
    if (needsLogin(state)) plan.push({ operation: 'login' });
    if (!state.lineId) plan.push({ operation: 'cartAdd' });
    return plan;
  }
  if (CART_OPERATIONS.includes(operation)) {
    if (needsLogin(state)) plan.push({ operation: 'login' });
    return plan;
  }
  if (operation === 'checkout') {
    // Checkout resolves the customer address through an authenticated
    // /store/customers/me (and other platforms need the same identity), so a
    // VU without a session logs in first.
    if (needsLogin(state)) plan.push({ operation: 'login' });
    if (!state.lineId) plan.push({ operation: 'cartAdd' });
    return plan;
  }
  if (operation === 'pay' || operation === 'orderRead') {
    if (!state.orderReady || !state.orderId) {
      if (needsLogin(state)) plan.push({ operation: 'login' });
      if (!state.lineId) plan.push({ operation: 'cartAdd' });
      plan.push({ operation: 'checkout' });
    }
    return plan;
  }
  // A refresh needs a real login in this VU; otherwise it posts an empty token
  // jar and the platform correctly rejects it (an unexpected auth error).
  if (operation === 'refresh' && !state.session) plan.push({ operation: 'login' });
  return plan;
}

/**
 * A failed dependent dispatch means the stored prerequisite may be stale
 * (a removed line, a deleted/foreign order). Drop it so the next iteration
 * primes again instead of repeating the same meaningless failure.
 */
export function noteFailedOperation(state, operation) {
  if (!state) return state;
  if (CART_LINE_OPERATIONS.includes(operation)) state.lineId = null;
  if (operation === 'pay' || operation === 'orderRead') state.orderReady = false;
  return state;
}
