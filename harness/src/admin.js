/**
 * Canonical admin surface.
 *
 * The measured admin family uses the same logical operations and targets on
 * every platform:
 *
 *   adminRead    resource 'orders'  (one page)
 *   adminMutate  action 'order.cancel' on an existing order
 *
 * Platforms expose these through different transports (REST, GraphQL, a web
 * datagrid session), so the raw payloads differ. `normalizeAdminResult` keeps
 * the native payload under `raw` and derives a comparable envelope:
 *
 *   { operation, resource|action, targetId, status, items, total,
 *     hasNextPage, nextCursor, ok, shape, raw }
 *
 * Extra platform resources/actions stay adapter-specific; they are not part of
 * the measured comparison.
 */

export const ADMIN_PAGE_SIZE = 20;
export const ADMIN_LOGICAL_READS = Object.freeze(['orders']);
export const ADMIN_LOGICAL_MUTATIONS = Object.freeze(['order.cancel']);

function asArray(value) {
  if (Array.isArray(value)) return value;
  if (value === undefined || value === null) return [];
  return [value];
}

function collectItems(result = {}) {
  if (Array.isArray(result.items)) return result.items;
  if (Array.isArray(result.data)) return result.data;
  if (Array.isArray(result.edges)) return result.edges.map((edge) => edge?.node ?? edge);
  if (Array.isArray(result.data?.data)) return result.data.data;
  if (Array.isArray(result.data?.items)) return result.data.items;
  if (Array.isArray(result.data?.records)) return result.data.records;
  if (Array.isArray(result.records)) return result.records;
  if (Array.isArray(result.body)) return result.body;
  if (Array.isArray(result.body?.results)) return result.body.results;
  if (Array.isArray(result.body?.data)) return result.body.data;
  if (Array.isArray(result.body?.records)) return result.body.records;
  if (Array.isArray(result.order)) return result.order;
  if (result.order && typeof result.order === 'object') return [result.order];
  if (result.data && typeof result.data === 'object' && !Array.isArray(result.data)) {
    // A single-resource read (for example Bagisto/Medusa REST objects).
    if (result.data.id !== undefined || result.data.entity_id !== undefined) return [result.data];
  }
  return [];
}

function collectTotal(result = {}, items = []) {
  const total = result.totalCount
    ?? result.total
    ?? result.count
    ?? result.data?.totalCount
    ?? result.data?.total
    ?? result.data?.meta?.total
    ?? result.meta?.total
    ?? (result.totalPages && result.total);
  return total === undefined || total === null ? items.length : Number(total);
}

function collectPage(result = {}) {
  const pageInfo = result.pageInfo || result.data?.pageInfo || result.data?.meta?.pagination || {};
  const nextCursor = result.nextCursor ?? pageInfo.endCursor ?? result.data?.nextCursor ?? null;
  const hasNextPage = result.hasNextPage ?? pageInfo.hasNextPage ?? Boolean(nextCursor);
  return { hasNextPage: Boolean(hasNextPage), nextCursor };
}

/** Normalize one adminRead/adminMutate result. */
export function normalizeAdminResult(operation, result = {}, { resource = null, action = null, targetId = null } = {}) {
  if (operation === 'adminRead') {
    const items = collectItems(result);
    const page = collectPage(result);
    return {
      operation,
      resource,
      status: result.status ?? result.data?.status ?? 200,
      items,
      total: collectTotal(result, items),
      hasNextPage: page.hasNextPage,
      nextCursor: page.nextCursor,
      ok: result.ok !== false,
      shape: items.length ? 'collection' : 'object',
      raw: result,
    };
  }
  if (operation === 'adminMutate') {
    return {
      operation,
      action,
      targetId: result.targetId ?? targetId ?? null,
      status: result.status ?? result.data?.status ?? 200,
      ok: result.ok !== false && result.error === undefined,
      shape: 'object',
      raw: result,
    };
  }
  return { operation, raw: result };
}
