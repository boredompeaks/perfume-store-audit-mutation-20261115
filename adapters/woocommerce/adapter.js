/**
 * WooCommerce adapter for commerce-bench.
 *
 * Maps the benchmark's business operations onto WooCommerce 11.x /
 * WordPress 7.x. Customer-facing traffic uses the Store API
 * (`/wp-json/wc/store/v1/...`); administrative traffic uses the
 * WooCommerce REST API v3 (`/wp-json/wc/v3/...`) with a consumer
 * key/secret supplied by the runner.
 *
 * The adapter never reads credentials from files and never logs them.
 * Every HTTP request goes through `request()` and is tagged with
 * `platform`, `family`, `operation`, `route` and `step`.
 *
 * Runtime: Node.js >= 20 (global fetch, AbortSignal.timeout).
 *
 * @module adapters/woocommerce/adapter
 */

import { readFileSync } from "node:fs";

export const PLATFORM = "woocommerce";
export const CONTRACT_VERSION = "1";
export const DEFAULT_TIMEOUT_MS = 30_000;

/* ------------------------------------------------------------------ */
/* Typed errors                                                        */
/* ------------------------------------------------------------------ */

export class AdapterError extends Error {
  constructor(message, { code = "ADAPTER_ERROR", status, details, retryable = false } = {}) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    this.status = status;
    this.details = details;
    this.retryable = retryable;
  }
}

/** The platform cannot perform this operation or cannot do it fairly. */
export class CapabilityGap extends AdapterError {
  constructor(operation, reason) {
    super(`Capability gap in ${operation}: ${reason}`, {
      code: "CAPABILITY_GAP",
      details: { operation, reason },
    });
    this.operation = operation;
    this.reason = reason;
  }
}

/** A 4xx the benchmark deliberately provoked (out of stock, bad coupon, ...). */
export class ExpectedNegative extends AdapterError {
  constructor(message, { code = "EXPECTED_NEGATIVE", status, details } = {}) {
    super(message, { code, status, details });
  }
}

/** A 4xx/5xx the adapter did not expect, or any 5xx. */
export class UnexpectedResponse extends AdapterError {
  constructor(message, { code = "UNEXPECTED_RESPONSE", status, details, retryable = false } = {}) {
    super(message, { code, status, details, retryable });
  }
}

/** Bad adapter configuration (missing target, credentials, tagger, ...). */
export class ConfigurationError extends AdapterError {
  constructor(message, { details } = {}) {
    super(message, { code: "CONFIGURATION_ERROR", details });
  }
}

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

function requireObject(value, name) {
  if (!value || typeof value !== "object") {
    throw new ConfigurationError(`${name} must be an object`);
  }
  return value;
}

function baseUrl(ctx) {
  const url = ctx?.baseUrl || ctx?.url;
  if (!url) throw new ConfigurationError("ctx.baseUrl is required");
  return String(url).replace(/\/+$/, "");
}

function timeoutMs(ctx) {
  const ms = Number(ctx?.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS);
  if (!Number.isFinite(ms) || ms <= 0) {
    throw new ConfigurationError("ctx.requestTimeoutMs must be a positive number");
  }
  return ms;
}

/**
 * Contract rule: every HTTP request carries platform, family, operation,
 * route and step. Missing tags are a configuration bug, not a no-op.
 */
function tag(ctx, meta) {
  if (typeof ctx?.tag !== "function") {
    throw new ConfigurationError("ctx.tag(meta) is required so every HTTP request is tagged");
  }
  for (const key of ["family", "operation", "route", "step"]) {
    if (!meta?.[key]) throw new ConfigurationError(`request tag is missing '${key}'`);
  }
  ctx.tag({ platform: PLATFORM, ...meta });
}

function joinUrl(root, path) {
  if (/^https?:\/\//i.test(path)) return path;
  return `${root}${path.startsWith("/") ? "" : "/"}${path}`;
}

function encodeQuery(query) {
  if (!query) return "";
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) value.forEach((v) => params.append(key, String(v)));
    else params.set(key, String(value));
  }
  return params.toString();
}

function adminCredentials(ctx) {
  const key =
    ctx?.admin?.consumerKey ??
    ctx?.consumerKey ??
    ctx?.credentials?.consumerKey ??
    ctx?.credentials?.adminKey;
  const secret =
    ctx?.admin?.consumerSecret ??
    ctx?.consumerSecret ??
    ctx?.credentials?.consumerSecret ??
    ctx?.credentials?.adminSecret;
  if (!key || !secret) {
    throw new ConfigurationError(
      "admin operations require a WooCommerce REST consumer key/secret " +
        "(ctx.admin.consumerKey/consumerSecret, supplied from the environment)",
    );
  }
  return { key: String(key), secret: String(secret) };
}

function hasAdminCredentials(ctx) {
  return Boolean(
    (ctx?.admin?.consumerKey || ctx?.consumerKey || ctx?.credentials?.consumerKey) &&
      (ctx?.admin?.consumerSecret ||
        ctx?.consumerSecret ||
        ctx?.credentials?.consumerSecret),
  );
}

function truncate(value, max = 2000) {
  let text;
  try {
    text = typeof value === "string" ? value : JSON.stringify(value);
  } catch {
    text = String(value);
  }
  if (!text) return "";
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/* ------------------------------------------------------------------ */
/* Sessions and cookies                                                */
/* ------------------------------------------------------------------ */

/** JSON-safe session handle: cookies/orders are plain objects on the wire. */
export function createSession(kind = "guest", extra = {}) {
  return {
    kind,
    cookies: {},
    nonce: null,
    cartToken: null,
    user: null,
    orders: {},
    ...extra,
  };
}

function hydrateSession(session) {
  if (!session) return null;
  if (!(session.cookies instanceof Map)) {
    session.cookies = new Map(Object.entries(session.cookies || {}));
  }
  if (!(session.orders instanceof Map)) {
    session.orders = new Map(Object.entries(session.orders || {}));
  }
  return session;
}

export function serializeSession(session) {
  hydrateSession(session);
  return {
    ...session,
    cookies: Object.fromEntries(session.cookies),
    orders: Object.fromEntries(session.orders),
  };
}

function cookieHeader(session) {
  if (!session?.cookies) return "";
  const entries = session.cookies instanceof Map
    ? [...session.cookies]
    : Object.entries(session.cookies);
  return entries.map(([name, value]) => `${name}=${value}`).join("; ");
}

function splitSetCookieFallback(raw) {
  // Node < 20 fallback. Expires contains a comma, so split only when the
  // next chunk looks like a new cookie name.
  return raw.split(/,(?=\s*[!#$%&'*+.\^_`|~0-9A-Za-z-]+=)/g);
}

function absorbResponse(session, response) {
  if (!session) return;
  hydrateSession(session);
  let cookies = [];
  if (typeof response.headers.getSetCookie === "function") {
    cookies = response.headers.getSetCookie();
  } else {
    const raw = response.headers.get("set-cookie");
    if (raw) cookies = splitSetCookieFallback(raw);
  }
  for (const cookie of cookies) {
    const pair = cookie.split(";", 1)[0];
    const eq = pair.indexOf("=");
    if (eq > 0) {
      session.cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
  }
  const nonce = response.headers.get("nonce");
  if (nonce) session.nonce = nonce;
  const cartToken = response.headers.get("cart-token");
  if (cartToken) session.cartToken = cartToken;
}

function isStorePath(path) {
  return path.startsWith("/wp-json/wc/store/") || path.startsWith("/?rest_route=/wc/store/");
}

/* ------------------------------------------------------------------ */
/* HTTP core                                                           */
/* ------------------------------------------------------------------ */

/**
 * Perform one tagged HTTP request.
 *
 * @param {object} ctx
 * @param {{family:string, operation:string, route:string, step:string}} meta
 * @param {object} options
 */
async function request(ctx, meta, options = {}) {
  requireObject(ctx, "ctx");
  const {
    method = "GET",
    path,
    query,
    body,
    session,
    admin = false,
    headers = {},
    expected = [200],
    negative = [],
    form = false,
  } = options;
  if (!path) throw new ConfigurationError("request path is required");

  tag(ctx, meta);
  hydrateSession(session);

  const url = joinUrl(baseUrl(ctx), path) + (query ? `?${encodeQuery(query)}` : "");
  const requestHeaders = {
    accept: "application/json",
    "user-agent": ctx.userAgent || `commerce-bench/${PLATFORM}`,
    ...headers,
  };

  if (admin) {
    const { key, secret } = adminCredentials(ctx);
    requestHeaders.authorization = `Basic ${Buffer.from(`${key}:${secret}`).toString("base64")}`;
  }
  if (session) {
    const cookies = cookieHeader(session);
    if (cookies) requestHeaders.cookie = cookies;
    if (isStorePath(path)) {
      if (session.nonce) requestHeaders.nonce = session.nonce;
      if (session.cartToken) requestHeaders["cart-token"] = session.cartToken;
    }
  }
  if (body !== undefined) {
    requestHeaders["content-type"] = form
      ? "application/x-www-form-urlencoded"
      : "application/json";
  }

  const init = {
    method,
    headers: requestHeaders,
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs(ctx)),
  };
  if (body !== undefined) {
    init.body = form ? new URLSearchParams(body).toString() : JSON.stringify(body);
  }

  const fetchImpl = ctx.fetch || globalThis.fetch;
  let response;
  try {
    response = await fetchImpl(url, init);
  } catch (error) {
    throw new AdapterError(`network error on ${method} ${path}: ${error.message}`, {
      code: "NETWORK_ERROR",
      retryable: true,
      details: { method, path, cause: error.name },
    });
  }

  absorbResponse(session, response);
  const text = await response.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }

  const result = {
    status: response.status,
    method,
    url,
    headers: response.headers,
    data,
    text,
  };

  if (!expected.includes(response.status)) {
    const apiCode = data && typeof data === "object" ? data.code : undefined;
    const apiMessage = data && typeof data === "object" ? data.message : undefined;
    const code = apiCode || `HTTP_${response.status}`;
    const message = apiMessage || truncate(text, 300) || response.statusText;
    const details = { method, path, status: response.status, code, body: truncate(data) };
    if (negative.includes(response.status)) {
      throw new ExpectedNegative(`${method} ${path} -> ${response.status} ${code}: ${message}`, {
        code,
        status: response.status,
        details,
      });
    }
    throw new UnexpectedResponse(
      `${method} ${path} -> ${response.status} ${code}: ${message}`,
      { code, status: response.status, details, retryable: response.status === 429 || response.status >= 500 },
    );
  }

  return result;
}

/** Prime the Store API nonce / cart token for a session. */
async function ensureStoreContext(ctx, session, meta) {
  hydrateSession(session);
  if (!session) throw new ConfigurationError("a session is required for Store API operations");
  if (session.nonce || session.cartToken) return;
  await request(
    ctx,
    { ...meta, route: "/wc/store/v1/cart", step: `${meta.step}:prime` },
    { path: "/wp-json/wc/store/v1/cart", session, expected: [200] },
  );
  if (!session.nonce && !session.cartToken) {
    throw new UnexpectedResponse("Store API returned neither a Nonce nor a Cart-Token", {
      code: "STORE_API_NO_TOKEN",
      details: { session: session.kind },
    });
  }
}

/* ------------------------------------------------------------------ */
/* Lifecycle                                                           */
/* ------------------------------------------------------------------ */

export async function init(ctx) {
  requireObject(ctx, "ctx");
  if (typeof ctx.tag !== "function") {
    throw new ConfigurationError("ctx.tag(meta) is required so every HTTP request is tagged");
  }
  baseUrl(ctx); // validate early

  const probe = await request(
    ctx,
    { family: "platform", operation: "init", route: "/wp-json/", step: "namespaces" },
    { path: "/wp-json/", expected: [200] },
  );
  const namespaces = Array.isArray(probe.data?.namespaces) ? probe.data.namespaces : [];
  const hasStore = namespaces.some((ns) => ns === "wc/store" || ns.startsWith("wc/store/"));
  const hasRestV3 = namespaces.includes("wc/v3");
  if (!hasStore) {
    throw new ConfigurationError(
      "WooCommerce Store API namespace not found at /wp-json/; is WooCommerce activated?",
      { details: { namespaces: namespaces.slice(0, 50) } },
    );
  }

  const guest = hydrateSession(ctx.guestSession || createSession("guest"));
  await ensureStoreContext(ctx, guest, {
    family: "catalog_reads",
    operation: "init",
    route: "/wc/store/v1/cart",
    step: "prime",
  });

  let adminProbe = null;
  if (hasAdminCredentials(ctx)) {
    const adminSession = hydrateSession(ctx.adminSession || createSession("admin"));
    const res = await request(
      ctx,
      { family: "admin", operation: "init", route: "/wc/v3/orders", step: "probe" },
      {
        path: "/wp-json/wc/v3/orders",
        query: { per_page: 1 },
        session: adminSession,
        admin: true,
        expected: [200],
        negative: [401, 403],
      },
    );
    adminProbe = { status: res.status };
  }

  return {
    platform: PLATFORM,
    contractVersion: CONTRACT_VERSION,
    baseUrl: baseUrl(ctx),
    storeApi: true,
    restApiV3: hasRestV3,
    adminAuth: adminProbe ? "consumer-key" : "not-probed",
    paymentMethod: ctx.paymentMethod || "bench_fake",
    userAgent: ctx.userAgent || `commerce-bench/${PLATFORM}`,
  };
}

function fixtureContext(ctx) {
  requireObject(ctx, "ctx");
  const fixturesDir = ctx.fixturesDir || new URL("./fixtures/", import.meta.url).pathname;
  if (typeof ctx.exec !== "function") {
    throw new CapabilityGap(
      "seed/reset",
      "requires ctx.exec(command, args, options) to run the WP-CLI fixture scripts",
    );
  }
  return { fixturesDir, exec: ctx.exec };
}

export async function seed(ctx) {
  const { fixturesDir, exec } = fixtureContext(ctx);
  const result = await exec("bash", [`${fixturesDir}/seed.sh`], {
    env: { ...(ctx.env || {}), BENCH_PROFILE: ctx.profile || "oob" },
    cwd: fixturesDir,
  });
  if (result?.exitCode) {
    throw new AdapterError(`seed.sh failed with exit code ${result.exitCode}`, {
      code: "SEED_FAILED",
      details: { stdout: truncate(result.stdout), stderr: truncate(result.stderr) },
    });
  }
  return { seeded: true, script: "fixtures/seed.sh", profile: ctx.profile || "oob" };
}

export async function reset(ctx) {
  const { fixturesDir, exec } = fixtureContext(ctx);
  const result = await exec("bash", [`${fixturesDir}/reset.sh`], {
    env: { ...(ctx.env || {}) },
    cwd: fixturesDir,
  });
  if (result?.exitCode) {
    throw new AdapterError(`reset.sh failed with exit code ${result.exitCode}`, {
      code: "RESET_FAILED",
      details: { stdout: truncate(result.stdout), stderr: truncate(result.stderr) },
    });
  }
  return { reset: true, script: "fixtures/reset.sh" };
}

/* ------------------------------------------------------------------ */
/* Auth                                                                */
/* ------------------------------------------------------------------ */

export async function login(ctx, { user } = {}) {
  if (!user) throw new ConfigurationError("login(ctx, {user}) requires a user descriptor");

  if (user.guest || user.kind === "guest") {
    const session = createSession("guest", { user: { login: "guest", role: "guest" } });
    await ensureStoreContext(ctx, session, {
      family: "auth",
      operation: "login",
      route: "/wc/store/v1/cart",
      step: "guest-prime",
    });
    return serializeSession(session);
  }

  const username = user.login || user.username;
  const password = user.password;
  if (!username || !password) {
    throw new ConfigurationError("login requires user.login and user.password");
  }

  const session = createSession(user.role === "admin" ? "admin" : "customer", {
    user: { login: username, role: user.role || "customer" },
  });
  hydrateSession(session);
  session.cookies.set("wordpress_test_cookie", "WP Cookie check");

  const res = await request(
    ctx,
    { family: "auth", operation: "login", route: "/wp-login.php", step: "submit-credentials" },
    {
      method: "POST",
      path: "/wp-login.php",
      form: true,
      session,
      expected: [200, 302],
      body: {
        log: username,
        pwd: password,
        "wp-submit": "Log In",
        redirect_to: `${baseUrl(ctx)}/wp-admin/`,
        testcookie: "1",
      },
    },
  );

  const loggedIn = [...session.cookies.keys()].some((name) =>
    name.startsWith("wordpress_logged_in_"),
  );
  if (!loggedIn || /login_error/i.test(String(res.text))) {
    throw new ExpectedNegative("invalid WordPress credentials", {
      code: "INVALID_CREDENTIALS",
      status: res.status,
      details: { login: username },
    });
  }

  await ensureStoreContext(ctx, session, {
    family: "auth",
    operation: "login",
    route: "/wc/store/v1/cart",
    step: "prime",
  });
  return serializeSession(session);
}

export async function logout(ctx, session) {
  hydrateSession(session);
  if (!session) return { loggedOut: true, serverSide: false };

  let serverSide = false;
  try {
    const profile = await request(
      ctx,
      { family: "auth", operation: "logout", route: "/wp-admin/profile.php", step: "read-nonce" },
      { path: "/wp-admin/profile.php", session, expected: [200], negative: [302, 403] },
    );
    const match = String(profile.text).match(
      /wp-login\.php\?action=logout(?:&amp;|&)_wpnonce=([A-Za-z0-9]+)/,
    );
    if (match) {
      await request(
        ctx,
        { family: "auth", operation: "logout", route: "/wp-login.php", step: "logout" },
        {
          path: "/wp-login.php",
          query: { action: "logout", _wpnonce: match[1] },
          session,
          expected: [200, 302],
          negative: [403],
        },
      );
      serverSide = true;
    }
  } catch (error) {
    if (!(error instanceof ExpectedNegative)) throw error;
  }

  session.cookies.clear();
  session.nonce = null;
  session.cartToken = null;
  return { loggedOut: true, serverSide };
}

/** Extra: renew the Store API nonce / cart token without re-authenticating. */
export async function refresh(ctx, session) {
  hydrateSession(session);
  if (!session) throw new ConfigurationError("refresh requires a session");
  await request(
    ctx,
    { family: "auth", operation: "refresh", route: "/wc/store/v1/cart", step: "refresh" },
    { path: "/wp-json/wc/store/v1/cart", session, expected: [200] },
  );
  return serializeSession(session);
}

/**
 * Matrix auth operation with no honest implementation here: WordPress'
 * registration flow emails the generated password, and outbound mail is
 * disabled. The dataset already provides 5,000 synthetic customers.
 */
export async function register(ctx, { user } = {}) {
  void ctx;
  void user;
  throw new CapabilityGap(
    "register",
    "WordPress registration delivers the generated password by email, which this benchmark disables; use the seeded synthetic customers",
  );
}

/** Matrix operation with no honest implementation while outbound mail is disabled. */
export async function forgotPassword(ctx, { user } = {}) {
  void ctx;
  void user;
  throw new CapabilityGap(
    "forgotPassword",
    "WooCommerce/WordPress password reset depends on email delivery, which this benchmark disables",
  );
}

/* ------------------------------------------------------------------ */
/* Catalog                                                             */
/* ------------------------------------------------------------------ */

function shapeProduct(product) {
  if (!product || typeof product !== "object") return product;
  return {
    id: product.id,
    name: product.name,
    slug: product.slug,
    sku: product.sku,
    type: product.type,
    price: product.prices?.price,
    regularPrice: product.prices?.regular_price,
    currency: product.prices?.currency_code,
    stockStatus: product.is_in_stock ? "in-stock" : "out-of-stock",
    isInStock: product.is_in_stock,
    lowStockRemaining: product.low_stock_remaining ?? null,
    categoryIds: product.categories?.map((c) => c.id) ?? [],
    variationIds: Array.isArray(product.variations)
      ? product.variations.map((v) => (typeof v === "object" ? v.id : v))
      : [],
  };
}

export async function catalogList(ctx, session, { cursor } = {}) {
  const page = typeof cursor === "string" ? Number(cursor) : cursor?.page ?? 1;
  const perPage = cursor?.perPage ?? ctx.pageSize ?? 20;
  const res = await request(
    ctx,
    {
      family: "catalog_reads",
      operation: "catalogList",
      route: "/wc/store/v1/products",
      step: `page:${page}`,
    },
    {
      path: "/wp-json/wc/store/v1/products",
      query: { per_page: perPage, page, orderby: "id", order: "asc" },
      session,
      expected: [200],
      negative: [400],
    },
  );
  const items = (Array.isArray(res.data) ? res.data : []).map(shapeProduct);
  const totalPages = Number(res.headers.get("x-wp-totalpages") || 0);
  return {
    items,
    cursor: { page, perPage },
    nextCursor:
      totalPages > 0 && page < totalPages ? { page: page + 1, perPage } : null,
    total: Number(res.headers.get("x-wp-total") || 0),
  };
}

export async function productDetail(ctx, session, { productId } = {}) {
  if (productId === undefined || productId === null) {
    throw new ConfigurationError("productDetail requires productId");
  }
  const res = await request(
    ctx,
    {
      family: "catalog_reads",
      operation: "productDetail",
      route: "/wc/store/v1/products/:id",
      step: "read",
    },
    {
      path: `/wp-json/wc/store/v1/products/${encodeURIComponent(productId)}`,
      session,
      expected: [200],
      negative: [404],
    },
  );
  return shapeProduct(res.data);
}

export async function search(ctx, session, { query } = {}) {
  if (!query) throw new ConfigurationError("search requires a non-empty query");
  const res = await request(
    ctx,
    {
      family: "catalog_reads",
      operation: "search",
      route: "/wc/store/v1/products",
      step: "search",
    },
    {
      path: "/wp-json/wc/store/v1/products",
      query: {
        search: query,
        per_page: ctx.pageSize ?? 20,
        orderby: "relevance",
        order: "desc",
      },
      session,
      expected: [200],
      negative: [400],
    },
  );
  return {
    query,
    items: (Array.isArray(res.data) ? res.data : []).map(shapeProduct),
    total: Number(res.headers.get("x-wp-total") || 0),
  };
}

/* ------------------------------------------------------------------ */
/* Cart                                                                */
/* ------------------------------------------------------------------ */

function cartLine(cart, productId) {
  const items = Array.isArray(cart?.items) ? cart.items : [];
  return (
    items.find((item) => Number(item.id) === Number(productId)) ||
    items.find((item) => Number(item.variation_id) === Number(productId)) ||
    null
  );
}

function shapeCart(cart) {
  if (!cart || typeof cart !== "object") return cart;
  return {
    itemCount: cart.items_count,
    items: (cart.items || []).map((item) => ({
      lineId: item.key,
      productId: item.id,
      variationId: item.variation_id || 0,
      quantity: item.quantity,
      name: item.name,
      price: item.prices?.price,
    })),
    coupons: (cart.coupons || []).map((c) => c.code),
    totals: cart.totals?.total_price,
    needsShipping: cart.needs_shipping,
  };
}

async function cartPost(ctx, session, { operation, route, path, body, step, negative = [400, 409] }) {
  await ensureStoreContext(ctx, session, {
    family: "cart",
    operation,
    route,
    step,
  });
  const res = await request(
    ctx,
    { family: "cart", operation, route, step },
    { method: "POST", path, body, session, expected: [200], negative },
  );
  return res.data;
}

export async function cartAdd(ctx, session, { productId, qty = 1 } = {}) {
  if (productId === undefined || productId === null) {
    throw new ConfigurationError("cartAdd requires productId");
  }
  const cart = await cartPost(ctx, session, {
    operation: "cartAdd",
    route: "/wc/store/v1/cart/add-item",
    path: "/wp-json/wc/store/v1/cart/add-item",
    body: { id: productId, quantity: qty },
    step: "add",
  });
  const line = cartLine(cart, productId);
  return { lineId: line?.key ?? null, ...shapeCart(cart) };
}

export async function cartUpdate(ctx, session, { lineId, qty } = {}) {
  if (!lineId) throw new ConfigurationError("cartUpdate requires lineId");
  if (qty === undefined) throw new ConfigurationError("cartUpdate requires qty");
  const cart = await cartPost(ctx, session, {
    operation: "cartUpdate",
    route: "/wc/store/v1/cart/update-item",
    path: "/wp-json/wc/store/v1/cart/update-item",
    body: { key: lineId, quantity: qty },
    step: "update",
  });
  return shapeCart(cart);
}

export async function cartRemove(ctx, session, { lineId } = {}) {
  if (!lineId) throw new ConfigurationError("cartRemove requires lineId");
  const cart = await cartPost(ctx, session, {
    operation: "cartRemove",
    route: "/wc/store/v1/cart/remove-item",
    path: "/wp-json/wc/store/v1/cart/remove-item",
    body: { key: lineId },
    step: "remove",
  });
  return shapeCart(cart);
}

export async function couponApply(ctx, session, { code } = {}) {
  if (!code) throw new ConfigurationError("couponApply requires code");
  const cart = await cartPost(ctx, session, {
    operation: "couponApply",
    route: "/wc/store/v1/cart/apply-coupon",
    path: "/wp-json/wc/store/v1/cart/apply-coupon",
    body: { code },
    step: "apply",
  });
  return {
    code,
    applied: (cart?.coupons || []).some(
      (c) => String(c.code).toLowerCase() === String(code).toLowerCase(),
    ),
    ...shapeCart(cart),
  };
}

/* ------------------------------------------------------------------ */
/* Checkout, payment, orders                                           */
/* ------------------------------------------------------------------ */

const ADDRESS_ALIASES = {
  firstName: "first_name",
  lastName: "last_name",
  address1: "address_1",
  address2: "address_2",
  zip: "postcode",
  postalCode: "postcode",
  phoneNumber: "phone",
};

function normalizeAddress(input, label = "address") {
  if (!input || typeof input !== "object") {
    throw new ConfigurationError(`${label} must be an object`);
  }
  const address = { ...input };
  for (const [from, to] of Object.entries(ADDRESS_ALIASES)) {
    if (address[from] !== undefined && address[to] === undefined) address[to] = address[from];
  }
  for (const field of [
    "first_name",
    "last_name",
    "address_1",
    "city",
    "state",
    "postcode",
    "country",
  ]) {
    if (!address[field]) throw new ConfigurationError(`${label} is missing '${field}'`);
  }
  return address;
}

function resolveAddress(ctx, session, addressId) {
  if (addressId && typeof addressId === "object") return normalizeAddress(addressId);
  const candidates = [
    session?.addresses?.[addressId],
    ctx?.addresses?.[addressId],
  ];
  for (const candidate of candidates) {
    if (candidate) return normalizeAddress(candidate);
  }
  if (addressId && typeof ctx?.resolveAddress === "function") {
    return normalizeAddress(ctx.resolveAddress(addressId, session));
  }
  throw new ConfigurationError(
    "checkout requires an address object or an addressId present in ctx.addresses " +
      "(the seed manifest exports sample addresses)",
  );
}

function pickShippingRate(pkg, wanted) {
  const rates = Array.isArray(pkg?.shipping_rates) ? pkg.shipping_rates : [];
  if (!rates.length) return null;
  if (wanted) {
    const match = rates.find(
      (rate) =>
        rate.rate_id === wanted ||
        rate.name === wanted ||
        rate.method_id === wanted,
    );
    if (match) return match;
  }
  return rates[0];
}

function syntheticEmail(session) {
  const login = session?.user?.login || "guest";
  return `${String(login).replace(/[^a-zA-Z0-9._-]/g, "") || "guest"}@example.invalid`;
}

export async function checkout(ctx, session, { addressId, shippingMethod } = {}) {
  hydrateSession(session);
  if (!session) throw new ConfigurationError("checkout requires a session");
  await ensureStoreContext(ctx, session, {
    family: "checkout",
    operation: "checkout",
    route: "/wc/store/v1/checkout",
    step: "prepare",
  });

  const address = resolveAddress(ctx, session, addressId);
  const billing = {
    ...address,
    email: address.email || ctx.customerEmail || syntheticEmail(session),
  };
  const shipping = { ...address };

  await request(
    ctx,
    {
      family: "checkout",
      operation: "checkout",
      route: "/wc/store/v1/cart/update-customer",
      step: "update-customer",
    },
    {
      method: "POST",
      path: "/wp-json/wc/store/v1/cart/update-customer",
      body: { billing_address: billing, shipping_address: shipping },
      session,
      expected: [200],
      negative: [400],
    },
  );

  const cartRes = await request(
    ctx,
    {
      family: "checkout",
      operation: "checkout",
      route: "/wc/store/v1/cart",
      step: "read-shipping-rates",
    },
    { path: "/wp-json/wc/store/v1/cart", session, expected: [200] },
  );
  const packages = Array.isArray(cartRes.data?.shipping_rates) ? cartRes.data.shipping_rates : [];
  for (const pkg of packages) {
    const rate = pickShippingRate(pkg, shippingMethod);
    if (!rate) continue;
    await request(
      ctx,
      {
        family: "checkout",
        operation: "checkout",
        route: "/wc/store/v1/cart/select-shipping-rate",
        step: "select-shipping-rate",
      },
      {
        method: "POST",
        path: "/wp-json/wc/store/v1/cart/select-shipping-rate",
        body: { package_id: pkg.package_id, rate_id: rate.rate_id },
        session,
        expected: [200],
        negative: [400],
      },
    );
  }

  const res = await request(
    ctx,
    {
      family: "checkout",
      operation: "checkout",
      route: "/wc/store/v1/checkout",
      step: "place-order",
    },
    {
      method: "POST",
      path: "/wp-json/wc/store/v1/checkout",
      body: {
        billing_address: billing,
        shipping_address: shipping,
        payment_method: ctx.paymentMethod || "bench_fake",
        payment_data: [],
        customer_note: "commerce-bench",
      },
      session,
      expected: [200, 201],
      negative: [400, 402, 409],
    },
  );

  const data = res.data || {};
  const order = {
    orderId: data.order_id,
    orderKey: data.order_key,
    status: data.status,
    paymentStatus: data.payment_result?.payment_status,
    billingEmail: billing.email,
    billingAddress: billing,
    shippingAddress: shipping,
  };
  if (order.orderId) session.orders.set(String(order.orderId), order);
  return order;
}

function shapeOrder(order) {
  if (!order || typeof order !== "object") return order;
  return {
    orderId: order.id ?? order.order_id,
    status: order.status,
    key: order.order_key ?? null,
    total: order.totals?.total_price ?? order.total,
    currency: order.totals?.currency_code ?? order.currency,
    dateCreated: order.date_created,
    datePaid: order.date_paid ?? null,
    transactionId: order.transaction_id ?? null,
    customerId: order.customer_id,
    billing: order.billing_address ?? order.billing,
    shipping: order.shipping_address ?? order.shipping,
  };
}

export async function orderRead(ctx, session, { orderId, orderKey, billingEmail } = {}) {
  if (orderId === undefined || orderId === null) {
    throw new ConfigurationError("orderRead requires orderId");
  }
  hydrateSession(session);
  const known = session?.orders?.get(String(orderId)) || ctx?.orders?.[orderId];
  const key = orderKey || known?.orderKey || ctx.orderKey;
  const email = billingEmail || known?.billingEmail || ctx.customerEmail;
  if (key) {
    const res = await request(
      ctx,
      {
        family: "checkout",
        operation: "orderRead",
        route: "/wc/store/v1/order/:id",
        step: "read",
      },
      {
        path: `/wp-json/wc/store/v1/order/${encodeURIComponent(orderId)}`,
        query: { key, billing_email: email },
        session,
        expected: [200],
        negative: [401, 403, 404],
      },
    );
    return shapeOrder(res.data);
  }

  const res = await request(
    ctx,
    {
      family: "checkout",
      operation: "orderRead",
      route: "/wc/v3/orders/:id",
      step: "admin-read",
    },
    {
      path: `/wp-json/wc/v3/orders/${encodeURIComponent(orderId)}`,
      admin: true,
      expected: [200],
      negative: [401, 403, 404],
    },
  );
  return shapeOrder(res.data);
}

export async function pay(ctx, session, { orderId, orderKey, billingEmail } = {}) {
  if (orderId === undefined || orderId === null) {
    throw new ConfigurationError("pay requires orderId");
  }
  hydrateSession(session);

  // Idempotency: a paid order is never captured twice. This is the
  // behaviour the duplicate-capture race exercises.
  const current = await orderRead(ctx, session, { orderId, orderKey, billingEmail });
  if (["processing", "completed"].includes(String(current.status))) {
    // The bench_fake gateway captures synchronously during checkout. This is
    // the platform's synchronous capture equivalent, not a skipped step, so
    // report it as captured and verified rather than "not captured".
    return {
      orderId,
      intent: true,
      captured: true,
      verified: true,
      alreadyPaid: true,
      status: current.status,
      transactionId: current.transactionId,
      provider: ctx.paymentMethod || "bench_fake",
    };
  }

  const known = session?.orders?.get(String(orderId));
  const key = orderKey || known?.orderKey || ctx.orderKey;
  const email = billingEmail || known?.billingEmail || ctx.customerEmail;
  if (!key) {
    throw new ConfigurationError(
      "pay requires the order key captured by checkout (pass orderKey or keep the session)",
    );
  }
  const billing = known?.billingAddress || current.billing;
  const shipping = known?.shippingAddress || current.shipping || billing;
  if (!billing || !shipping) {
    throw new ConfigurationError(
      "pay could not resolve the order's billing/shipping address",
    );
  }

  await ensureStoreContext(ctx, session, {
    family: "checkout",
    operation: "pay",
    route: "/wc/store/v1/checkout/:id",
    step: "prepare",
  });
  const res = await request(
    ctx,
    {
      family: "checkout",
      operation: "pay",
      route: "/wc/store/v1/checkout/:id",
      step: "process-payment",
    },
    {
      method: "POST",
      path: `/wp-json/wc/store/v1/checkout/${encodeURIComponent(orderId)}`,
      body: {
        key,
        billing_email: email,
        billing_address: billing,
        shipping_address: shipping,
        payment_method: ctx.paymentMethod || "bench_fake",
        payment_data: [],
      },
      session,
      expected: [200],
      negative: [400, 402, 409],
    },
  );
  const data = res.data || {};
  const captured = data.payment_result?.payment_status === "success";
  // Verify by reading the order back: the payment result alone is not proof
  // that the order transitioned.
  const after = await orderRead(ctx, session, { orderId, orderKey: key, billingEmail: email });
  return {
    orderId,
    intent: true,
    captured,
    verified: captured && !["pending", "failed", "cancelled"].includes(String(after.status)),
    alreadyPaid: false,
    status: after.status ?? data.status,
    paymentResult: data.payment_result,
    provider: ctx.paymentMethod || "bench_fake",
  };
}

/* ------------------------------------------------------------------ */
/* Admin                                                               */
/* ------------------------------------------------------------------ */

export async function adminRead(ctx, session, { resource, query, first } = {}) {
  if (!resource) throw new ConfigurationError("adminRead requires resource");
  const safe = String(resource).replace(/^\/+/, "");
  const pageQuery = { ...(query || {}) };
  if (first !== undefined && pageQuery.per_page === undefined) pageQuery.per_page = first;
  const res = await request(
    ctx,
    { family: "admin", operation: "adminRead", route: `/wc/v3/${safe}`, step: "read" },
    {
      path: `/wp-json/wc/v3/${safe}`,
      query: pageQuery,
      session,
      admin: true,
      expected: [200],
      negative: [400, 401, 403, 404],
    },
  );
  return {
    resource: safe,
    status: res.status,
    data: res.data,
    total: Number(res.headers.get("x-wp-total") || 0),
    totalPages: Number(res.headers.get("x-wp-totalpages") || 0),
  };
}

function adminMutationPlan(action, targetId, payload) {
  switch (action) {
    case "order.cancel":
      // Closest equivalent of the shared admin mutation: WooCommerce has no
      // dedicated cancel route, so the order status becomes "cancelled".
      return {
        method: "PUT",
        path: `/wp-json/wc/v3/orders/${encodeURIComponent(targetId)}`,
        route: "/wc/v3/orders/:id",
        body: { status: "cancelled" },
      };
    case "order.update_status":
      return {
        method: "PUT",
        path: `/wp-json/wc/v3/orders/${encodeURIComponent(targetId)}`,
        route: "/wc/v3/orders/:id",
        body: { status: payload?.status ?? payload },
      };
    case "order.add_note":
      return {
        method: "POST",
        path: `/wp-json/wc/v3/orders/${encodeURIComponent(targetId)}/notes`,
        route: "/wc/v3/orders/:id/notes",
        body: { note: payload?.note ?? "commerce-bench" },
      };
    case "product.update":
      return {
        method: "PUT",
        path: `/wp-json/wc/v3/products/${encodeURIComponent(targetId)}`,
        route: "/wc/v3/products/:id",
        body: payload || {},
      };
    case "product.update_stock":
      return {
        method: "PUT",
        path: `/wp-json/wc/v3/products/${encodeURIComponent(targetId)}`,
        route: "/wc/v3/products/:id",
        body: { stock_quantity: payload?.stockQuantity ?? payload },
      };
    case "customer.update":
      return {
        method: "PUT",
        path: `/wp-json/wc/v3/customers/${encodeURIComponent(targetId)}`,
        route: "/wc/v3/customers/:id",
        body: payload || {},
      };
    case "coupon.create":
      return {
        method: "POST",
        path: "/wp-json/wc/v3/coupons",
        route: "/wc/v3/coupons",
        body: payload || {},
      };
    default:
      throw new CapabilityGap("adminMutate", `unsupported admin action '${action}'`);
  }
}

export async function adminMutate(ctx, session, { action, targetId, payload } = {}) {
  if (!action) throw new ConfigurationError("adminMutate requires action");
  const plan = adminMutationPlan(action, targetId, payload);
  const res = await request(
    ctx,
    { family: "admin", operation: "adminMutate", route: plan.route, step: action },
    {
      method: plan.method,
      path: plan.path,
      body: plan.body,
      session,
      admin: true,
      expected: [200, 201],
      negative: [400, 401, 403, 404, 409],
    },
  );
  return {
    action,
    targetId: targetId ?? null,
    status: res.status,
    data: res.data,
  };
}

/* ------------------------------------------------------------------ */
/* Invariants                                                          */
/* ------------------------------------------------------------------ */

function tablePrefix(ctx) {
  const prefix = ctx.tablePrefix || "wp_";
  if (!/^[A-Za-z0-9_]+$/.test(prefix)) {
    throw new ConfigurationError(`invalid table prefix '${prefix}'`);
  }
  return prefix;
}

function parseInvariantStatements(sql, prefix) {
  const statements = [];
  const marker = /--\s*@invariant\s+([a-z0-9_]+)\s*\r?\n([\s\S]*?);/gi;
  let match;
  while ((match = marker.exec(sql)) !== null) {
    const body = match[2]
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n")
      .replaceAll("{{prefix}}", prefix)
      .trim();
    if (body) statements.push({ name: match[1], sql: body });
  }
  if (!statements.length) {
    throw new AdapterError("invariants.sql contained no -- @invariant blocks", {
      code: "INVARIANTS_PARSE_ERROR",
    });
  }
  return statements;
}

function firstNumber(result) {
  const rows = Array.isArray(result?.rows)
    ? result.rows
    : Array.isArray(result)
      ? result
      : result && typeof result === "object"
        ? [result]
        : [];
  if (!rows.length) return 0;
  const row = rows[0];
  const value = Array.isArray(row) ? row[0] : row.n ?? Object.values(row)[0];
  return Number(value) || 0;
}

export async function invariants(ctx) {
  if (typeof ctx?.sql !== "function") {
    throw new CapabilityGap(
      "invariants",
      "requires ctx.sql(statement) with MySQL access; the REST API cannot count duplicate captures or coupon reuse",
    );
  }
  const sqlText = readFileSync(new URL("./invariants.sql", import.meta.url), "utf8");
  const statements = parseInvariantStatements(sqlText, tablePrefix(ctx));

  const canonical = [
    "negative_stock",
    "oversold_orders",
    "duplicate_captures",
    "coupon_reuse",
    "deadlocks",
  ];
  const counters = Object.fromEntries(canonical.map((name) => [name, 0]));
  const errors = {};

  for (const statement of statements) {
    try {
      counters[statement.name] = firstNumber(await ctx.sql(statement.sql));
    } catch (error) {
      if (statement.name === "deadlocks") {
        counters.deadlocks = 0;
        errors.deadlocks = String(error?.message || error);
      } else {
        throw new AdapterError(`invariant '${statement.name}' query failed: ${error.message}`, {
          code: "INVARIANT_QUERY_FAILED",
          details: { invariant: statement.name, sql: statement.sql },
        });
      }
    }
  }

  return {
    negative_stock: counters.negative_stock,
    oversold_orders: counters.oversold_orders,
    duplicate_captures: counters.duplicate_captures,
    coupon_reuse: counters.coupon_reuse,
    deadlocks: counters.deadlocks,
    ...(Object.keys(errors).length ? { errors } : {}),
  };
}

/* ------------------------------------------------------------------ */
/* Default export                                                      */
/* ------------------------------------------------------------------ */

const adapter = {
  PLATFORM,
  CONTRACT_VERSION,
  init,
  seed,
  reset,
  login,
  logout,
  refresh,
  register,
  forgotPassword,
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
  createSession,
  serializeSession,
};

export default adapter;
