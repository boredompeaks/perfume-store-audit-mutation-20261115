/**
 * Canonical pagination arguments.
 *
 * Every adapter names pagination differently (Saleor `first`, Bagisto `limit`,
 * WooCommerce `per_page`, Medusa an opaque offset cursor, Cartwright a page
 * number), so the harness sends one object containing all of the aliases with
 * the same underlying values. Adapters read the field they understand and
 * ignore the rest; no adapter has to know another platform's convention.
 *
 * One documented default is used everywhere: DEFAULT_PAGE_SIZE (20). It
 * matches the harness ctx default and the admin page size.
 *
 * Cursor/page handling:
 *   - `cursor` is passed through opaquely. It is whatever the adapter returned
 *     as `nextCursor` (a page number, an offset token or a Relay cursor).
 *   - `page` is 1-based. A numeric cursor is a page number, so it wins over an
 *     absent page; an opaque cursor keeps the tracked page.
 *   - `offset` is `(page - 1) * pageSize` for adapters that take an offset.
 *   - A null/absent cursor means the first page.
 */

export const DEFAULT_PAGE_SIZE = 20;
export const MAX_PAGE_SIZE = 100;

function positiveInteger(value) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : null;
}

function pageFromCursor(cursor) {
  if (typeof cursor === 'number') return positiveInteger(cursor);
  if (typeof cursor === 'string' && /^\d+$/.test(cursor.trim())) return positiveInteger(cursor.trim());
  return null;
}

/** Expand one logical pagination request into every adapter-facing alias. */
export function normalizePagination(input = {}) {
  const requestedSize = positiveInteger(
    input.pageSize ?? input.limit ?? input.perPage ?? input.per_page ?? input.first,
  );
  const pageSize = Math.min(requestedSize ?? DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE);
  const cursor = input.cursor ?? null;
  const page = positiveInteger(input.page) ?? pageFromCursor(cursor) ?? 1;
  const offset = Number.isInteger(input.offset) && input.offset >= 0
    ? input.offset
    : (page - 1) * pageSize;
  return {
    cursor,
    page,
    pageSize,
    limit: pageSize,
    perPage: pageSize,
    per_page: pageSize,
    first: pageSize,
    offset,
  };
}

/**
 * Fold an adapter list result back into the per-VU pagination state.
 * `nextCursor` is opaque: it is stored verbatim and sent back next time.
 */
export function absorbPagination(state, result = {}) {
  if (!state || !result || typeof result !== 'object') return state;
  const hasNext = 'nextCursor' in result || 'next_cursor' in result
    || (result.pagination && 'nextCursor' in result.pagination);
  if (hasNext) {
    const next = result.nextCursor ?? result.next_cursor ?? result.pagination?.nextCursor ?? null;
    const previousPage = positiveInteger(state.page) ?? 1;
    state.cursor = next;
    state.page = pageFromCursor(next) ?? (next === null ? 1 : previousPage + 1);
  }
  if (result.totalPages !== undefined) state.totalPages = result.totalPages;
  return state;
}
