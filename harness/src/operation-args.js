/**
 * Workload-aware operation arguments.
 *
 * `session.argsForOperation()` owns the per-VU session/state contract. This
 * module layers the product pool and the shared admin page size on top without
 * changing that contract:
 *
 *   - checkout_hot (product_pool: hot) addresses the hot product handle;
 *   - checkout carries the selected product so the adapter can put it in the
 *     cart before placing the order;
 *   - admin reads use one logical resource and one page size everywhere.
 */

import { argsForOperation } from './session.js';
import { ADMIN_PAGE_SIZE } from './admin.js';
import { normalizePagination } from './pagination.js';

/** Pick the product handle that belongs to a workload product pool. */
export function productIdForPool(state = {}, productPool = 'cold') {
  const hot = String(productPool || 'cold').toLowerCase() === 'hot';
  const ids = hot ? state.hotProductIds : state.productIds;
  const fallback = state.productIds;
  const chosen = Array.isArray(ids) && ids.length ? ids : fallback;
  return Array.isArray(chosen) ? chosen[0] : undefined;
}

/** Build adapter arguments with the selected product pool applied. */
export function argsForOperationPool(operation, state = {}, { productPool = 'cold' } = {}) {
  const args = argsForOperation(operation, state);
  const productId = productIdForPool(state, productPool);
  if (['productDetail', 'cartAdd', 'checkout'].includes(operation) && args[1] && typeof args[1] === 'object') {
    args[1] = { ...args[1], productId: productId ?? null };
  }
  if (operation === 'adminRead' && args[1] && typeof args[1] === 'object') {
    args[1] = {
      ...args[1],
      ...normalizePagination({ cursor: args[1].cursor, page: args[1].page, pageSize: ADMIN_PAGE_SIZE }),
    };
  }
  return args;
}
