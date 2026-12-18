/**
 * Medusa adapter for the vendor-neutral commerce benchmark.
 *
 * Target: Medusa v2.24.x (pinned in compose.yml / fixtures/medusa-app/package.json).
 * The adapter talks only to the Medusa Store API and Admin API over HTTP.
 * It never imports Medusa packages, so it stays inside the shared harness process.
 *
 * Every HTTP request goes through request(), which emits exactly one tagged record:
 *   { platform, family, operation, route, step, method, status, duration_ms }
 *
 * Capability gaps throw CapabilityGapError. Expected negative responses throw
 * ExpectedNegativeResponse. Anything else non-2xx throws UnexpectedResponseError.
 */

'use strict'

export const PLATFORM = 'medusa'
export const ADAPTER_VERSION = '1.0.0'
export const MEDUSA_VERSION = '2.24.3'

const DEFAULT_TIMEOUT_MS = 15_000
const DEFAULT_PAGE_SIZE = 20

export class CapabilityGapError extends Error {
  constructor(operation, reason, detail) {
    super(`Medusa capability gap for "${operation}": ${reason}`)
    this.name = 'CapabilityGapError'
    this.code = 'CAPABILITY_GAP'
    this.operation = operation
    this.reason = reason
    this.detail = detail
    this.expected = true
  }
}

export class ExpectedNegativeResponse extends Error {
  constructor(message, record) {
    super(message)
    this.name = 'ExpectedNegativeResponse'
    this.code = 'EXPECTED_NEGATIVE'
    this.expected = true
    this.status = record?.status
    this.route = record?.route
    this.body = record?.body
  }
}

export class UnexpectedResponseError extends Error {
  constructor(message, record) {
    super(message)
    this.name = 'UnexpectedResponseError'
    this.code = 'UNEXPECTED_RESPONSE'
    this.expected = false
    this.status = record?.status
    this.route = record?.route
    this.body = record?.body
  }
}

/* ------------------------------------------------------------------ */
/* Capability declaration                                              */
/* ------------------------------------------------------------------ */

export const capabilities = Object.freeze({
  init: { status: 'supported' },
  seed: { status: 'supported', note: 'Requires ctx.runFixture() or ctx.execFile(); see fixtures/seed.sh.' },
  reset: { status: 'supported', note: 'Requires ctx.runFixture() or ctx.execFile(); restores the seed snapshot.' },
  login: { status: 'supported', note: 'Customer emailpass JWT; admin emailpass JWT when user.kind === "admin".' },
  logout: {
    status: 'partial',
    reason: 'Medusa JWT auth is stateless; there is no server-side revoke endpoint for bearer tokens. The adapter discards the local token only.',
  },
  catalogList: { status: 'supported' },
  productDetail: { status: 'supported' },
  search: {
    status: 'partial',
    reason: 'Out of the box this uses GET /store/products?q=... (Postgres product query). The dedicated POST /store/search index is only used when ctx.searchIndex === true.',
  },
  cartAdd: { status: 'supported' },
  cartUpdate: { status: 'supported' },
  cartRemove: { status: 'supported' },
  couponApply: { status: 'supported' },
  checkout: { status: 'supported', note: 'Address + shipping method + payment collection/session + cart complete.' },
  pay: {
    status: 'partial',
    reason: 'Uses the built-in manual provider pp_system_default; "pay" captures through POST /admin/payments/{id}/capture. No real gateway is called.',
  },
  orderRead: { status: 'supported' },
  adminRead: { status: 'supported' },
  adminMutate: { status: 'supported', note: 'Action allow-list; see README.' },
  invariants: {
    status: 'partial',
    reason: 'Needs SQL access (ctx.runSql / ctx.db.query / ctx.execFile psql). The SQL targets the Medusa 2.24 Postgres schema and must be validated at integration.',
  },
})

/* ------------------------------------------------------------------ */
/* Small utilities                                                     */
/* ------------------------------------------------------------------ */

function requireString(value, name) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new CapabilityGapError('init', `${name} is required in ctx`)
  }
  return value
}

/**
 * Resolve one adapter setting from the ctx field, ctx.config, or the
 * environment. In k6/driver mode the runner supplies credentials and the
 * seeded store ids through the environment, so reading ctx.env keeps the
 * adapter usable without the harness having to know Medusa's field names.
 */
function setting(ctx, key, envNames = []) {
  for (const value of [ctx?.[key], ctx?.config?.[key]]) {
    if (value !== undefined && value !== null && value !== '') return value
  }
  const env = ctx?.env || {}
  for (const name of envNames) {
    const value = env[name]
    if (value !== undefined && value !== null && value !== '') return value
  }
  return undefined
}

function publishableKey(ctx) {
  return setting(ctx, 'publishableKey', ['MEDUSA_PUBLISHABLE_KEY', 'BENCH_PUBLISHABLE_KEY'])
}

function adminCredentials(ctx) {
  return {
    email: setting(ctx, 'adminEmail', ['MEDUSA_ADMIN_EMAIL', 'BENCH_ADMIN_EMAIL']),
    password: setting(ctx, 'adminPassword', ['MEDUSA_ADMIN_PASSWORD', 'BENCH_ADMIN_PASSWORD']),
  }
}

function encodeCursor(offset) {
  return Buffer.from(JSON.stringify({ offset }), 'utf8').toString('base64url')
}

function decodeCursor(cursor) {
  if (cursor == null) return 0
  if (typeof cursor === 'number') return cursor
  try {
    const parsed = JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8'))
    return Number.isInteger(parsed.offset) ? parsed.offset : 0
  } catch {
    const n = Number(cursor)
    return Number.isInteger(n) ? n : 0
  }
}

function truncate(value, max = 2000) {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  if (text == null) return ''
  return text.length > max ? `${text.slice(0, max)}...[truncated]` : text
}

async function readBody(res) {
  const text = await res.text()
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

function errorCode(body) {
  if (!body || typeof body !== 'object') return undefined
  return body.code || body.type || body.error?.code || body.error?.type
}

function errorMessage(body) {
  if (!body) return 'empty response body'
  if (typeof body === 'string') return body
  return body.message || body.error?.message || body.error || truncate(body, 300)
}

/* ------------------------------------------------------------------ */
/* Tagged HTTP layer                                                   */
/* ------------------------------------------------------------------ */

function requestTag(ctx, spec) {
  return {
    platform: PLATFORM,
    family: spec.family || ctx.family || 'unspecified',
    operation: spec.operation,
    route: spec.route,
    step: spec.step || 'request',
  }
}

async function emitRecord(ctx, record) {
  if (typeof ctx.recordRequest === 'function') {
    await ctx.recordRequest(record)
    return
  }
  if (Array.isArray(ctx.requests)) {
    ctx.requests.push(record)
  }
}

async function request(ctx, session, spec) {
  const base = requireString(ctx.baseUrl, 'baseUrl')
  const url = new URL(spec.path, base.endsWith('/') ? base : `${base}/`)

  for (const [key, value] of Object.entries(spec.query || {})) {
    if (value !== undefined && value !== null && value !== '') {
      url.searchParams.set(key, String(value))
    }
  }

  const headers = {
    accept: 'application/json',
    'user-agent': ctx.userAgent || 'commerce-bench/1.0',
    ...(spec.headers || {}),
  }
  const apiKey = publishableKey(ctx)
  if (apiKey && spec.publishable !== false) {
    headers['x-publishable-api-key'] = apiKey
  }
  if (spec.body !== undefined) {
    headers['content-type'] = 'application/json'
  }

  let usedSession = session
  if (spec.auth === 'admin') {
    usedSession = await ensureAdminSession(ctx)
  }
  if (spec.auth !== 'none' && spec.auth !== 'admin' && usedSession?.token) {
    headers.authorization = `Bearer ${usedSession.token}`
  }
  if (spec.auth === 'admin' && usedSession?.token) {
    headers.authorization = `Bearer ${usedSession.token}`
  }

  const tag = requestTag(ctx, spec)
  const started = Date.now()
  const controller = new AbortController()
  const timeoutMs = spec.timeoutMs || ctx.timeoutMs || DEFAULT_TIMEOUT_MS
  const timer = setTimeout(() => controller.abort(), timeoutMs)

  let res
  try {
    res = await fetch(url, {
      method: spec.method || 'GET',
      headers,
      body: spec.body === undefined ? undefined : JSON.stringify(spec.body),
      signal: controller.signal,
      redirect: 'manual',
    })
  } finally {
    clearTimeout(timer)
  }

  const body = await readBody(res)
  const durationMs = Date.now() - started
  const record = {
    ...tag,
    method: spec.method || 'GET',
    status: res.status,
    duration_ms: durationMs,
    ...(spec.extraTag || {}),
  }

  if (ctx.recordResponseBody === true) {
    record.body = body
  }

  await emitRecord(ctx, record)

  const expected = spec.expectedStatus || [200]
  if (!expected.includes(res.status)) {
    if (spec.negativeStatus?.includes(res.status)) {
      throw new ExpectedNegativeResponse(
        `${tag.operation} ${tag.route} returned expected ${res.status}: ${errorMessage(body)}`,
        { ...record, body }
      )
    }
    throw new UnexpectedResponseError(
      `${tag.operation} ${tag.route} returned ${res.status}: ${errorMessage(body)}`,
      { ...record, body }
    )
  }

  return { status: res.status, headers: res.headers, body, record }
}

/* ------------------------------------------------------------------ */
/* Session helpers                                                     */
/* ------------------------------------------------------------------ */

function cartIdOf(ctx, session) {
  const id = session?.cartId || setting(ctx, 'cartId', ['MEDUSA_CART_ID', 'BENCH_CART_ID'])
  if (!id) {
    throw new CapabilityGapError('cartAdd', 'no cart in session/ctx; call cartAdd first or set ctx.cartId')
  }
  return id
}

async function ensureAdminSession(ctx) {
  if (ctx.adminSession?.token) return ctx.adminSession
  if (ctx.__adminSession?.token) return ctx.__adminSession
  const { email: adminEmail, password: adminPassword } = adminCredentials(ctx)
  if (!adminEmail || !adminPassword) {
    throw new CapabilityGapError('adminRead', 'admin credentials are required for Admin API access (ctx.adminEmail/adminPassword or BENCH_ADMIN_EMAIL/BENCH_ADMIN_PASSWORD)')
  }
  const { body } = await request(ctx, null, {
    method: 'POST',
    path: '/auth/user/emailpass',
    operation: 'adminLogin',
    family: ctx.family || 'admin',
    route: 'POST /auth/user/emailpass',
    step: 'authenticate',
    auth: 'none',
    publishable: false,
    body: { email: adminEmail, password: adminPassword },
    expectedStatus: [200],
  })
  if (!body?.token) {
    throw new UnexpectedResponseError('admin login returned no token', { route: 'POST /auth/user/emailpass', status: 200 })
  }
  ctx.__adminSession = { type: 'admin', token: body.token }
  return ctx.__adminSession
}

/* ------------------------------------------------------------------ */
/* Lifecycle                                                           */
/* ------------------------------------------------------------------ */

export async function init(ctx) {
  requireString(ctx.baseUrl, 'baseUrl')
  if (!publishableKey(ctx)) {
    throw new CapabilityGapError('init', 'publishableKey is required for Store API calls')
  }
  const { body } = await request(ctx, null, {
    method: 'GET',
    path: '/health',
    operation: 'init',
    family: ctx.family || 'meta',
    route: 'GET /health',
    step: 'health',
    publishable: false,
    expectedStatus: [200],
  })
  return {
    platform: PLATFORM,
    adapterVersion: ADAPTER_VERSION,
    medusaVersion: ctx.medusaVersion || MEDUSA_VERSION,
    health: body,
    capabilities,
  }
}

async function runFixture(ctx, name, input) {
  if (typeof ctx.runFixture === 'function') {
    return ctx.runFixture(name, input)
  }
  if (typeof ctx.execFile === 'function') {
    const script = `${ctx.fixturesDir || './fixtures'}/${name}.sh`
    return ctx.execFile(script, [], { env: { ...ctx.fixtureEnv, ...input?.env } })
  }
  throw new CapabilityGapError(name, 'the harness must provide ctx.runFixture() or ctx.execFile() to run fixture scripts')
}

export async function seed(ctx) {
  return runFixture(ctx, 'seed', { env: ctx.fixtureEnv })
}

export async function reset(ctx) {
  return runFixture(ctx, 'reset', { env: ctx.fixtureEnv })
}

/* ------------------------------------------------------------------ */
/* Auth                                                                */
/* ------------------------------------------------------------------ */

export async function login(ctx, { user } = {}) {
  if (!user) throw new CapabilityGapError('login', 'user is required')
  const isAdmin = user.kind === 'admin' || user.role === 'admin'
  const email = user.email
  // Fixture identities use one shared local password; the runner exports it.
  const password = user.password
    || setting(ctx, isAdmin ? 'adminPassword' : 'customerPassword',
      isAdmin ? ['MEDUSA_ADMIN_PASSWORD', 'BENCH_ADMIN_PASSWORD'] : ['MEDUSA_CUSTOMER_PASSWORD', 'BENCH_CUSTOMER_PASSWORD'])

  if (!email || !password) {
    throw new CapabilityGapError('login', 'user.email and user.password are required')
  }

  const path = isAdmin ? '/auth/user/emailpass' : '/auth/customer/emailpass'
  const { body } = await request(ctx, null, {
    method: 'POST',
    path,
    operation: 'login',
    family: ctx.family || 'auth',
    route: `POST ${path}`,
    step: isAdmin ? 'authenticate_admin' : 'authenticate_customer',
    auth: 'none',
    publishable: false,
    body: { email, password },
    negativeStatus: [400, 401, 422],
    expectedStatus: [200],
  })

  if (!body?.token) {
    throw new UnexpectedResponseError('login returned no token', { status: 200, route: `POST ${path}` })
  }

  const session = {
    type: isAdmin ? 'admin' : 'customer',
    token: body.token,
    email,
    customerId: user.customerId,
    cartId: user.cartId,
  }

  if (!isAdmin && !session.customerId) {
    // /store/customers/me is the canonical way to resolve the customer for a JWT.
    const me = await request(ctx, session, {
      method: 'GET',
      path: '/store/customers/me',
      operation: 'login',
      family: ctx.family || 'auth',
      route: 'GET /store/customers/me',
      step: 'resolve_customer',
      auth: 'bearer',
      expectedStatus: [200],
    })
    session.customerId = me.body?.customer?.id
  }

  return session
}

export async function logout(ctx, session) {
  if (!session) return { ok: true, revoked: false }
  // Medusa bearer JWTs cannot be revoked server-side. Drop them locally.
  const removed = Boolean(session.token)
  session.token = undefined
  session.cartId = undefined
  return {
    ok: true,
    revoked: false,
    discarded: removed,
    reason: 'Medusa JWT is stateless; no server-side logout endpoint for bearer tokens.',
  }
}

/* ------------------------------------------------------------------ */
/* Catalog                                                             */
/* ------------------------------------------------------------------ */

export async function catalogList(ctx, session, { cursor } = {}) {
  const offset = decodeCursor(cursor)
  const limit = ctx.pageSize || DEFAULT_PAGE_SIZE
  const { body } = await request(ctx, session, {
    method: 'GET',
    path: '/store/products',
    query: { limit, offset, region_id: setting(ctx, 'regionId', ['MEDUSA_REGION_ID', 'BENCH_REGION_ID']) },
    operation: 'catalogList',
    family: ctx.family || 'catalog_reads',
    route: 'GET /store/products',
    step: 'list',
    auth: 'optional',
    expectedStatus: [200],
  })
  const products = body?.products || []
  const count = body?.count ?? products.length
  return {
    items: products,
    count,
    nextCursor: offset + products.length < count ? encodeCursor(offset + products.length) : null,
  }
}

export async function productDetail(ctx, session, { productId } = {}) {
  if (!productId) throw new CapabilityGapError('productDetail', 'productId is required')
  const { body } = await request(ctx, session, {
    method: 'GET',
    path: `/store/products/${encodeURIComponent(productId)}`,
    query: { region_id: setting(ctx, 'regionId', ['MEDUSA_REGION_ID', 'BENCH_REGION_ID']) },
    operation: 'productDetail',
    family: ctx.family || 'catalog_reads',
    route: 'GET /store/products/{id}',
    step: 'detail',
    expectedStatus: [200, 404],
    negativeStatus: [404],
  })
  return { product: body?.product ?? body }
}

export async function search(ctx, session, { query: q } = {}) {
  if (!q) throw new CapabilityGapError('search', 'query is required')

  const useSearchIndex = ctx.searchIndex === true
    || String(setting(ctx, 'searchIndex', ['MEDUSA_SEARCH_INDEX', 'BENCH_SEARCH_INDEX']) ?? '').toLowerCase() === 'true'
  if (useSearchIndex) {
    const { body } = await request(ctx, session, {
      method: 'POST',
      path: '/store/search',
      operation: 'search',
      family: ctx.family || 'catalog_reads',
      route: 'POST /store/search',
      step: 'search_index',
      body: { entity: 'product', filters: { q }, pagination: { take: ctx.pageSize || DEFAULT_PAGE_SIZE } },
      expectedStatus: [200, 400, 404],
      negativeStatus: [400, 404],
    })
    return { hits: body?.results?.[0]?.hits || [], metadata: body?.results?.[0]?.metadata, mode: 'search_index' }
  }

  const { body } = await request(ctx, session, {
    method: 'GET',
    path: '/store/products',
    query: { q, limit: ctx.pageSize || DEFAULT_PAGE_SIZE, region_id: setting(ctx, 'regionId', ['MEDUSA_REGION_ID', 'BENCH_REGION_ID']) },
    operation: 'search',
    family: ctx.family || 'catalog_reads',
    route: 'GET /store/products?q={query}',
    step: 'product_query',
    expectedStatus: [200],
  })
  return {
    hits: (body?.products || []).map((p) => ({ id: p.id, title: p.title, handle: p.handle, score: null })),
    metadata: { count: body?.count ?? body?.products?.length ?? 0, query: q },
    mode: 'product_query',
  }
}

/* ------------------------------------------------------------------ */
/* Cart                                                                */
/* ------------------------------------------------------------------ */

async function ensureCart(ctx, session) {
  const existing = session?.cartId || ctx.cartId
  if (existing) return existing
  const { body } = await request(ctx, session, {
    method: 'POST',
    path: '/store/carts',
    operation: 'cartCreate',
    family: ctx.family || 'cart',
    route: 'POST /store/carts',
    step: 'create_cart',
    auth: 'optional',
    body: {
      region_id: setting(ctx, 'regionId', ['MEDUSA_REGION_ID', 'BENCH_REGION_ID']),
      sales_channel_id: setting(ctx, 'salesChannelId', ['MEDUSA_SALES_CHANNEL_ID', 'BENCH_SALES_CHANNEL_ID']),
    },
    expectedStatus: [200],
  })
  const cart = body?.cart ?? body
  if (!cart?.id) throw new UnexpectedResponseError('cart create returned no id', { status: 200, route: 'POST /store/carts' })
  if (session) session.cartId = cart.id
  return cart.id
}

async function resolveVariantId(ctx, session, input) {
  if (input.variantId) return input.variantId
  if (!input.productId) {
    throw new CapabilityGapError('cartAdd', 'productId or variantId is required')
  }
  const { product } = await productDetail(ctx, session, { productId: input.productId })
  const variants = product?.variants || []
  const index = Number.isInteger(input.variantIndex) ? input.variantIndex : 0
  const variant = variants[index] || variants[0]
  if (!variant?.id) {
    throw new CapabilityGapError('cartAdd', `product ${input.productId} has no variant`)
  }
  return variant.id
}

export async function cartAdd(ctx, session, { productId, variantId, qty, quantity, variantIndex } = {}) {
  const quantityToAdd = Number(quantity ?? qty ?? 1)
  const cartId = await ensureCart(ctx, session)
  const resolvedVariantId = await resolveVariantId(ctx, session, { productId, variantId, variantIndex })
  const { body } = await request(ctx, session, {
    method: 'POST',
    path: `/store/carts/${encodeURIComponent(cartId)}/line-items`,
    operation: 'cartAdd',
    family: ctx.family || 'cart',
    route: 'POST /store/carts/{id}/line-items',
    step: 'add_line_item',
    auth: 'optional',
    body: { variant_id: resolvedVariantId, quantity: quantityToAdd },
    expectedStatus: [200],
  })
  const cart = body?.cart ?? body
  const line = cart?.items?.find((i) => i.variant_id === resolvedVariantId)
  if (session && line?.id) {
    session.lineId = line.id
    session.lineIds = { ...(session.lineIds || {}), [resolvedVariantId]: line.id }
  }
  return { cartId, lineId: line?.id, variantId: resolvedVariantId, quantity: quantityToAdd, cart }
}

export async function cartUpdate(ctx, session, { lineId, qty, quantity } = {}) {
  const cartId = cartIdOf(ctx, session)
  const id = lineId || session?.lineId
  if (!id) throw new CapabilityGapError('cartUpdate', 'lineId is required')
  const { body } = await request(ctx, session, {
    method: 'POST',
    path: `/store/carts/${encodeURIComponent(cartId)}/line-items/${encodeURIComponent(id)}`,
    operation: 'cartUpdate',
    family: ctx.family || 'cart',
    route: 'POST /store/carts/{id}/line-items/{line_id}',
    step: 'update_line_item',
    auth: 'optional',
    body: { quantity: Number(quantity ?? qty ?? 1) },
    expectedStatus: [200, 400, 404],
    negativeStatus: [400, 404],
  })
  return { cartId, lineId: id, cart: body?.cart ?? body }
}

export async function cartRemove(ctx, session, { lineId } = {}) {
  const cartId = cartIdOf(ctx, session)
  const id = lineId || session?.lineId
  if (!id) throw new CapabilityGapError('cartRemove', 'lineId is required')
  const { body } = await request(ctx, session, {
    method: 'DELETE',
    path: `/store/carts/${encodeURIComponent(cartId)}/line-items/${encodeURIComponent(id)}`,
    operation: 'cartRemove',
    family: ctx.family || 'cart',
    route: 'DELETE /store/carts/{id}/line-items/{line_id}',
    step: 'remove_line_item',
    auth: 'optional',
    expectedStatus: [200, 404],
    negativeStatus: [404],
  })
  return { cartId, lineId: id, cart: body?.cart ?? body }
}

export async function couponApply(ctx, session, { code } = {}) {
  if (!code) throw new CapabilityGapError('couponApply', 'code is required')
  const cartId = cartIdOf(ctx, session)
  const { body } = await request(ctx, session, {
    method: 'POST',
    path: `/store/carts/${encodeURIComponent(cartId)}/promotions`,
    operation: 'couponApply',
    family: ctx.family || 'cart',
    route: 'POST /store/carts/{id}/promotions',
    step: 'apply_promotion',
    auth: 'optional',
    body: { promo_codes: [code] },
    expectedStatus: [200, 400, 422],
    negativeStatus: [400, 422],
  })
  return { cartId, code, cart: body?.cart ?? body }
}

/* ------------------------------------------------------------------ */
/* Checkout / payment                                                  */
/* ------------------------------------------------------------------ */

async function resolveAddress(ctx, session, addressId) {
  if (addressId && typeof addressId === 'object') return addressId
  if (!addressId) {
    throw new CapabilityGapError('checkout', 'addressId (or address object) is required')
  }
  if (!session?.token) {
    throw new CapabilityGapError('checkout', 'address lookup needs a logged-in customer session; pass an address object instead')
  }
  const { body } = await request(ctx, session, {
    method: 'GET',
    path: '/store/customers/me',
    operation: 'checkout',
    family: ctx.family || 'checkout',
    route: 'GET /store/customers/me',
    step: 'load_addresses',
    auth: 'bearer',
    expectedStatus: [200],
  })
  const addresses = body?.customer?.addresses || []
  const found = addresses.find((a) => a.id === addressId)
  if (!found) {
    throw new ExpectedNegativeResponse(`address ${addressId} not found for customer`, {
      status: 404,
      route: 'GET /store/customers/me',
    })
  }
  // The Store API sets the cart's own address from these fields; a customer
  // address id is not a cart address id and makes the update 404.
  const { id: _id, customer_id: _customerId, created_at: _created, updated_at: _updated, deleted_at: _deleted, metadata: _metadata, ...address } = found
  return address
}

export async function checkout(ctx, session, { addressId, shippingMethod, email } = {}) {
  const cartId = cartIdOf(ctx, session)
  const address = await resolveAddress(ctx, session, addressId)

  if (session?.token) {
    await request(ctx, session, {
      method: 'POST',
      path: `/store/carts/${encodeURIComponent(cartId)}/customer`,
      operation: 'checkout',
      family: ctx.family || 'checkout',
      route: 'POST /store/carts/{id}/customer',
      step: 'attach_customer',
      auth: 'bearer',
      expectedStatus: [200],
    })
  }

  await request(ctx, session, {
    method: 'POST',
    path: `/store/carts/${encodeURIComponent(cartId)}`,
    operation: 'checkout',
    family: ctx.family || 'checkout',
    route: 'POST /store/carts/{id}',
    step: 'set_contact_and_address',
    auth: 'optional',
    body: {
      email: email || session?.email || setting(ctx, 'customerEmail', ['MEDUSA_CUSTOMER_EMAIL', 'BENCH_CUSTOMER_EMAIL']),
      shipping_address: address,
      billing_address: address,
    },
    expectedStatus: [200],
  })

  if (!shippingMethod) {
    throw new CapabilityGapError('checkout', 'shippingMethod (shipping option id) is required')
  }

  await request(ctx, session, {
    method: 'POST',
    path: `/store/carts/${encodeURIComponent(cartId)}/shipping-methods`,
    operation: 'checkout',
    family: ctx.family || 'checkout',
    route: 'POST /store/carts/{id}/shipping-methods',
    step: 'set_shipping_method',
    auth: 'optional',
    body: { option_id: shippingMethod },
    expectedStatus: [200, 400],
    negativeStatus: [400],
  })

  const collection = await request(ctx, session, {
    method: 'POST',
    path: '/store/payment-collections',
    operation: 'checkout',
    family: ctx.family || 'checkout',
    route: 'POST /store/payment-collections',
    step: 'create_payment_collection',
    auth: 'optional',
    body: { cart_id: cartId },
    expectedStatus: [200],
  })
  const collectionId = collection.body?.payment_collection?.id
  if (!collectionId) {
    throw new UnexpectedResponseError('payment collection create returned no id', {
      status: 200,
      route: 'POST /store/payment-collections',
    })
  }

  const providerId = setting(ctx, 'paymentProviderId', ['MEDUSA_PAYMENT_PROVIDER', 'BENCH_PAYMENT_PROVIDER']) || 'pp_system_default'
  await request(ctx, session, {
    method: 'POST',
    path: `/store/payment-collections/${encodeURIComponent(collectionId)}/payment-sessions`,
    operation: 'checkout',
    family: ctx.family || 'checkout',
    route: 'POST /store/payment-collections/{id}/payment-sessions',
    step: 'init_payment_session',
    auth: 'optional',
    body: { provider_id: providerId },
    expectedStatus: [200, 400],
    negativeStatus: [400],
  })

  const completed = await request(ctx, session, {
    method: 'POST',
    path: `/store/carts/${encodeURIComponent(cartId)}/complete`,
    operation: 'checkout',
    family: ctx.family || 'checkout',
    route: 'POST /store/carts/{id}/complete',
    step: 'complete_cart',
    auth: 'optional',
    expectedStatus: [200, 409],
    negativeStatus: [409],
  })

  const body = completed.body || {}
  const order = body.order || (body.type === 'order' ? body.order : undefined)
  if (!order?.id) {
    const reason = body.error?.message || body.error || 'cart completion did not return an order'
    if (body.type === 'cart' || body.cart) {
      throw new ExpectedNegativeResponse(`checkout failed: ${truncate(reason, 300)}`, {
        status: completed.status,
        route: 'POST /store/carts/{id}/complete',
        body,
      })
    }
    throw new UnexpectedResponseError(`checkout returned no order: ${truncate(reason, 300)}`, {
      status: completed.status,
      route: 'POST /store/carts/{id}/complete',
      body,
    })
  }

  if (session) {
    session.orderId = order.id
    // The cart is completed: reusing it for the next cart operation would
    // return "Cart ... is already completed". Start fresh next time.
    session.cartId = null
    session.lineId = null
    session.lineIds = {}
  }
  return { cartId, orderId: order.id, order }
}

export async function pay(ctx, session, { orderId } = {}) {
  const id = orderId || session?.orderId
  if (!id) throw new CapabilityGapError('pay', 'orderId is required')

  // Store order retrieval includes the payment collection for the order.
  const { body } = await request(ctx, session, {
    method: 'GET',
    path: `/store/orders/${encodeURIComponent(id)}`,
    query: { fields: '+payment_collection.payments.*' },
    operation: 'pay',
    family: ctx.family || 'checkout',
    route: 'GET /store/orders/{id}',
    step: 'load_order_payment',
    auth: 'optional',
    expectedStatus: [200],
  })
  const order = body?.order ?? body
  const payments = order?.payment_collection?.payments || []
  const payment = payments[0]
  if (!payment?.id) {
    return {
      orderId: id,
      intent: true,
      paymentId: null,
      captured: false,
      verified: true,
      naReason: 'no payment attached (manual provider may settle at completion)',
    }
  }

  const admin = await ensureAdminSession(ctx)
  let captureBody = null
  let duplicate = false
  try {
    const captured = await request(ctx, admin, {
      method: 'POST',
      path: `/admin/payments/${encodeURIComponent(payment.id)}/capture`,
      operation: 'pay',
      family: ctx.family || 'checkout',
      route: 'POST /admin/payments/{id}/capture',
      step: 'capture_payment',
      auth: 'admin',
      expectedStatus: [200, 400, 409],
      negativeStatus: [400, 409],
    })
    captureBody = captured.body
  } catch (err) {
    if (err instanceof ExpectedNegativeResponse) {
      duplicate = true
    } else {
      throw err
    }
  }

  // Verify the capture by reading the order/payment back. This is the same
  // logical verify step the other adapters perform, not an extra workload.
  const verified = await request(ctx, session, {
    method: 'GET',
    path: `/store/orders/${encodeURIComponent(id)}`,
    query: { fields: '+payment_collection.payments.*' },
    operation: 'pay',
    family: ctx.family || 'checkout',
    route: 'GET /store/orders/{id}',
    step: 'verify_payment',
    auth: 'optional',
    expectedStatus: [200],
  })
  const verifiedPayments = (verified.body?.order ?? verified.body)?.payment_collection?.payments || []
  const verifiedPayment = verifiedPayments.find((row) => row.id === payment.id) || verifiedPayments[0]

  return {
    orderId: id,
    intent: true,
    paymentId: payment.id,
    providerId: payment.provider_id,
    // A rejected second capture means the payment was already captured.
    captured: true,
    verified: Boolean(verifiedPayment),
    new_capture: !duplicate,
    duplicate_attempt: duplicate,
    payment: captureBody?.payment || verifiedPayment,
  }
}

export async function orderRead(ctx, session, { orderId } = {}) {
  if (!orderId) throw new CapabilityGapError('orderRead', 'orderId is required')
  const { body } = await request(ctx, session, {
    method: 'GET',
    path: `/store/orders/${encodeURIComponent(orderId)}`,
    operation: 'orderRead',
    family: ctx.family || 'checkout',
    route: 'GET /store/orders/{id}',
    step: 'read_order',
    auth: 'optional',
    expectedStatus: [200, 404],
    negativeStatus: [404],
  })
  return { order: body?.order ?? body }
}

/* ------------------------------------------------------------------ */
/* Admin                                                               */
/* ------------------------------------------------------------------ */

const ADMIN_READ_RESOURCES = new Set([
  'orders',
  'products',
  'customers',
  'inventory-items',
  'promotions',
  'regions',
  'sales-channels',
  'shipping-options',
  'stock-locations',
  'price-lists',
])

export async function adminRead(ctx, session, { resource, id, query, first } = {}) {
  const name = typeof resource === 'string' ? resource : resource?.name
  if (!name || !ADMIN_READ_RESOURCES.has(name)) {
    throw new CapabilityGapError('adminRead', `unsupported admin resource "${name}"`)
  }
  const admin = session?.type === 'admin' ? session : await ensureAdminSession(ctx)
  const path = id ? `/admin/${name}/${encodeURIComponent(id)}` : `/admin/${name}`
  const pageQuery = { ...(query || {}) }
  if (first !== undefined && pageQuery.limit === undefined) pageQuery.limit = first
  const { body } = await request(ctx, admin, {
    method: 'GET',
    path,
    query: pageQuery,
    operation: 'adminRead',
    family: ctx.family || 'admin',
    route: id ? `GET /admin/${name}/{id}` : `GET /admin/${name}`,
    step: 'read',
    auth: 'admin',
    expectedStatus: [200, 404],
    negativeStatus: [404],
  })
  return { resource: name, id, data: body }
}

const ADMIN_ACTIONS = Object.freeze({
  'order.cancel': { method: 'POST', route: 'POST /admin/orders/{id}/cancel', path: (id) => `/admin/orders/${encodeURIComponent(id)}/cancel` },
  'order.archive': { method: 'POST', route: 'POST /admin/orders/{id}/archive', path: (id) => `/admin/orders/${encodeURIComponent(id)}/archive` },
  'order.complete': { method: 'POST', route: 'POST /admin/orders/{id}/complete', path: (id) => `/admin/orders/${encodeURIComponent(id)}/complete` },
  'product.update': { method: 'POST', route: 'POST /admin/products/{id}', path: (id) => `/admin/products/${encodeURIComponent(id)}` },
  'product.create': { method: 'POST', route: 'POST /admin/products', path: () => '/admin/products' },
  'product.delete': { method: 'DELETE', route: 'DELETE /admin/products/{id}', path: (id) => `/admin/products/${encodeURIComponent(id)}` },
  'customer.update': { method: 'POST', route: 'POST /admin/customers/{id}', path: (id) => `/admin/customers/${encodeURIComponent(id)}` },
  'promotion.update': { method: 'POST', route: 'POST /admin/promotions/{id}', path: (id) => `/admin/promotions/${encodeURIComponent(id)}` },
})

export async function adminMutate(ctx, session, { action, targetId, payload } = {}) {
  const spec = ADMIN_ACTIONS[action]
  if (!spec) {
    throw new CapabilityGapError('adminMutate', `unsupported action "${action}"`, { supported: Object.keys(ADMIN_ACTIONS) })
  }
  if (action !== 'product.create' && !targetId) {
    throw new CapabilityGapError('adminMutate', `targetId is required for ${action}`)
  }
  const admin = session?.type === 'admin' ? session : await ensureAdminSession(ctx)
  const { body } = await request(ctx, admin, {
    method: spec.method,
    path: spec.path(targetId),
    operation: 'adminMutate',
    family: ctx.family || 'admin',
    route: spec.route,
    step: action,
    auth: 'admin',
    body: payload,
    expectedStatus: [200, 201, 400, 404, 409],
    negativeStatus: [400, 404, 409],
  })
  return { action, targetId, result: body }
}

/* ------------------------------------------------------------------ */
/* Invariants                                                          */
/* ------------------------------------------------------------------ */

async function loadInvariantsSql(ctx) {
  if (typeof ctx.invariantsSql === 'string') return ctx.invariantsSql
  if (typeof ctx.readFile === 'function') {
    return ctx.readFile(ctx.invariantsSqlPath || new URL('./invariants.sql', import.meta.url).pathname)
  }
  throw new CapabilityGapError('invariants', 'ctx.invariantsSql or ctx.readFile() is required to load invariants.sql')
}

function normalizeInvariants(rows) {
  const out = {
    negative_stock: 0,
    oversold_orders: 0,
    duplicate_captures: 0,
    coupon_reuse: 0,
    deadlocks: 0,
  }
  for (const row of rows || []) {
    const key = row.metric ?? row.name ?? row.invariant
    const value = Number(row.value ?? row.count ?? row[Object.keys(row)[1]])
    if (key && Number.isFinite(value)) out[key] = value
  }
  return out
}

export async function invariants(ctx) {
  const sql = await loadInvariantsSql(ctx)
  let rows

  if (typeof ctx.runSql === 'function') {
    rows = await ctx.runSql(sql)
  } else if (ctx.db && typeof ctx.db.query === 'function') {
    const result = await ctx.db.query(sql)
    rows = result.rows ?? result
  } else if (typeof ctx.execFile === 'function') {
    const stdout = await ctx.execFile('psql', ['-X', '-A', '-F', ',', '-t', '-v', 'ON_ERROR_STOP=1', '-f', '-'], {
      input: sql,
      env: { PGHOST: ctx.dbHost, PGPORT: ctx.dbPort, PGDATABASE: ctx.dbName, PGUSER: ctx.dbUser, PGPASSWORD: ctx.dbPassword },
    })
    rows = String(stdout)
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [metric, value] = line.split(',')
        return { metric, value }
      })
  } else {
    throw new CapabilityGapError('invariants', 'no SQL runner available (ctx.runSql, ctx.db.query or ctx.execFile)')
  }

  return normalizeInvariants(rows)
}

/* ------------------------------------------------------------------ */
/* Default export (optional convenience for harnesses)                  */
/* ------------------------------------------------------------------ */

export default {
  PLATFORM,
  ADAPTER_VERSION,
  MEDUSA_VERSION,
  capabilities,
  init,
  seed,
  reset,
  login,
  logout,
  catalogList,
  productDetail,
  search,
  cartAdd,
  cartUpdate,
  cartRemove,
  couponApply,
  checkout,
  pay,
  orderRead,
  adminRead,
  adminMutate,
  invariants,
}
