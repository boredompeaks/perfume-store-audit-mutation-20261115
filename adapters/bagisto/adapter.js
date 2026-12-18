/**
 * Bagisto adapter for commerce-bench.
 *
 * Target: Bagisto v2.5.2 (Laravel 13, PHP 8.4).
 *
 * Runtime: plain JavaScript. Works under k6 (CommonJS) or Node 18+ where a
 * global `fetch` exists. The harness may inject `ctx.http` with the same
 * fetch-compatible signature; that client receives a `tags` option so every
 * request can be attributed to platform/family/operation/route/step.
 *
 * Auth model
 * ----------
 * - Storefront: Bagisto's core Shop API at /api/*. Customer login is
 *   POST /api/customer/login and keeps a Laravel session cookie. There is no
 *   REST logout in core; logout falls back to the storefront web route.
 * - Admin: Bagisto core has no admin REST API. Admin reads and mutations use
 *   the admin web session (form login with CSRF) and the datagrid JSON
 *   responses that the admin UI itself consumes (X-Requested-With: XMLHttpRequest).
 *
 * No secret is embedded here. Credentials come from ctx/env at run time.
 */

'use strict';

const PLATFORM = 'bagisto';
// Fairness P1-11: every request is bounded, like the other adapters. A slow
// Bagisto request must not hold a VU (and the run) open indefinitely.
const DEFAULT_TIMEOUT_MS = 30000;

function requestTimeoutMs(ctx, spec) {
    const value = Number(
        (spec && spec.timeoutMs) ?? (ctx && ctx.requestTimeoutMs) ?? (ctx && ctx.timeoutMs) ?? DEFAULT_TIMEOUT_MS
    );

    return Number.isFinite(value) && value > 0 ? value : DEFAULT_TIMEOUT_MS;
}

class CapabilityGapError extends Error {
    constructor(operation, reason, detail) {
        super(`N/A: ${operation}: ${reason}`);
        this.name = 'CapabilityGapError';
        this.code = 'CAPABILITY_GAP';
        this.status = 'N/A';
        this.operation = operation;
        this.reason = reason;
        this.detail = detail || null;
    }
}

class PlatformError extends Error {
    constructor(message, info) {
        super(message);
        this.name = 'PlatformError';
        this.code = (info && info.code) || 'PLATFORM_ERROR';
        this.operation = info && info.operation;
        this.route = info && info.route;
        this.status = info && info.status;
        this.body = info && info.body;
    }
}

/* ------------------------------------------------------------------ */
/* Cookie jar                                                          */
/* ------------------------------------------------------------------ */

class CookieJar {
    constructor(cookies) {
        this.cookies = new Map();

        if (cookies instanceof CookieJar) {
            for (const [k, v] of cookies.cookies) this.cookies.set(k, v);
        } else if (cookies && typeof cookies === 'object') {
            for (const [k, v] of Object.entries(cookies)) this.cookies.set(k, v);
        }
    }

    absorb(headers) {
        if (!headers) return;

        let lines = [];

        if (typeof headers.getSetCookie === 'function') {
            lines = headers.getSetCookie();
        } else if (typeof headers.get === 'function') {
            const raw = headers.get('set-cookie');

            if (raw) lines = [raw];
        } else {
            const raw = headers['set-cookie'] || headers['Set-Cookie'];

            if (Array.isArray(raw)) lines = raw;
            else if (raw) lines = [raw];
        }

        for (const line of lines) {
            const first = String(line).split(';')[0];
            const eq = first.indexOf('=');

            if (eq <= 0) continue;

            const name = first.slice(0, eq).trim();
            const value = first.slice(eq + 1).trim();

            if (!value || /expires=Thu, 01 Jan 1970/i.test(line)) this.cookies.delete(name);
            else this.cookies.set(name, value);
        }
    }

    header() {
        if (!this.cookies.size) return '';

        return Array.from(this.cookies.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
    }

    toJSON() {
        return Object.fromEntries(this.cookies);
    }

    clear() {
        this.cookies.clear();
    }
}

/* ------------------------------------------------------------------ */
/* HTTP                                                                */
/* ------------------------------------------------------------------ */

function resolveBase(ctx) {
    const base = ctx && (ctx.baseUrl || ctx.baseURL || ctx.url);

    if (!base) {
        throw new PlatformError('ctx.baseUrl is required', { code: 'CONFIG' });
    }

    return String(base).replace(/\/+$/, '');
}

function adminBase(ctx) {
    return resolveBase(ctx) + adminPrefix(ctx);
}

function encodePairs(pairs) {
    return pairs
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
        .join('&');
}

function urlFor(ctx, path, query) {
    const base = resolveBase(ctx);
    let url = path.startsWith('http') ? path : base + (path.startsWith('/') ? path : '/' + path);

    if (query && Object.keys(query).length) {
        const pairs = [];

        for (const [k, v] of Object.entries(query)) {
            if (v === undefined || v === null || v === '') continue;

            pairs.push([k, String(v)]);
        }

        if (pairs.length) {
            const sep = url.includes('?') ? '&' : '?';
            url += sep + encodePairs(pairs);
        }
    }

    return url;
}

function adminPrefix(ctx) {
    const prefix = String((ctx && (ctx.adminPath || ctx.adminUrl)) || '/admin').replace(/^https?:\/\/[^/]+/, '');

    return prefix.startsWith('/') ? prefix.replace(/\/+$/, '') : '/' + prefix.replace(/\/+$/, '');
}

function httpClient(ctx) {
    if (ctx && typeof ctx.http === 'function') return ctx.http;

    if (typeof fetch === 'function') return fetch;

    throw new PlatformError(
        'No HTTP client: provide ctx.http or run on a runtime with global fetch',
        { code: 'CONFIG' }
    );
}

/**
 * Perform one tagged HTTP request.
 *
 * Every request made by this adapter goes through here, so the tag object is
 * always attached (harness hook + client `tags` option).
 */
async function request(ctx, session, spec) {
    const {
        method = 'GET',
        path,
        operation,
        family,
        route = path,
        step = 1,
        query,
        json,
        form,
        headers = {},
        allow = [],
        redirect = 'manual',
    } = spec;

    const tags = {
        platform: PLATFORM,
        family,
        operation,
        route,
        step,
    };

    if (ctx && typeof ctx.onRequest === 'function') {
        await ctx.onRequest(tags);
    }

    const reqHeaders = Object.assign(
        {
            Accept: 'application/json, text/plain, */*',
            'User-Agent': (ctx && ctx.userAgent) || 'commerce-bench/1.0 (bagisto-adapter)',
        },
        headers
    );

    const jar = session && session.cookies;

    if (jar) {
        const cookie = jar.header();

        if (cookie) reqHeaders.Cookie = cookie;
    }

    let body;

    if (json !== undefined) {
        reqHeaders['Content-Type'] = 'application/json';
        body = JSON.stringify(json);
    } else if (form !== undefined) {
        reqHeaders['Content-Type'] = 'application/x-www-form-urlencoded';
        body = encodePairs(Object.entries(form).filter(([, v]) => v !== undefined && v !== null));
    }

    const client = httpClient(ctx);
    const timeoutMs = requestTimeoutMs(ctx, spec);
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    const init = {
        method,
        headers: reqHeaders,
        redirect,
        tags,
    };

    if (controller) init.signal = controller.signal;
    if (body !== undefined && method !== 'GET' && method !== 'HEAD') init.body = body;

    let res;

    try {
        res = await client(urlFor(ctx, path, query), init);
    } catch (error) {
        const timedOut = Boolean(controller && controller.signal.aborted);
        throw new PlatformError(
            `transport error on ${method} ${path}: ${timedOut ? `request timed out after ${timeoutMs}ms` : error.message}`,
            {
                code: 'TRANSPORT',
                operation,
                route,
            }
        );
    } finally {
        if (timer) clearTimeout(timer);
    }

    if (jar) jar.absorb(res.headers);

    const text = await res.text();
    let parsed;

    try {
        parsed = text ? JSON.parse(text) : null;
    } catch (error) {
        parsed = null;
    }

    const result = {
        status: res.status,
        headers: res.headers,
        text,
        json: parsed,
        url: urlFor(ctx, path, query),
        tags,
    };

    if (res.status >= 400 && !allow.includes(res.status)) {
        throw new PlatformError(`unexpected HTTP ${res.status} on ${method} ${path}`, {
            code: res.status >= 500 ? 'SERVER' : 'CLIENT',
            operation,
            route,
            status: res.status,
            body: text.slice(0, 2000),
        });
    }

    return result;
}

function csrfToken(html) {
    if (!html) return null;

    const meta = html.match(/<meta[^>]+name=["']csrf-token["'][^>]+content=["']([^"']+)["']/i)
        || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+name=["']csrf-token["']/i);
    if (meta) return meta[1];

    const input = html.match(/name=["']_token["'][^>]+value=["']([^"']+)["']/i)
        || html.match(/value=["']([^"']+)["'][^>]+name=["']_token["']/i);

    return input ? input[1] : null;
}

function isLoginPage(html) {
    return /name=["']password["']/i.test(html || '') && /login/i.test(html || '');
}

/* ------------------------------------------------------------------ */
/* Normalisers                                                         */
/* ------------------------------------------------------------------ */

function normalizeProductCard(p) {
    if (!p) return null;

    const image = p.base_image || {};

    return {
        id: p.id,
        sku: p.sku,
        name: p.name,
        urlKey: p.url_key,
        price: p.min_price,
        priceHtml: p.price_html,
        onSale: p.on_sale,
        saleable: p.is_saleable,
        isNew: p.is_new,
        featured: p.is_featured,
        image: image.small_image_url || image.medium_image_url || image.original_image_url || null,
    };
}

function pagedProducts(res) {
    const body = res.json || {};
    const items = Array.isArray(body.data) ? body.data.map(normalizeProductCard) : [];
    const meta = body.meta || {};

    const next = typeof meta.current_page === 'number' && typeof meta.last_page === 'number' && meta.current_page < meta.last_page
        ? String(meta.current_page + 1)
        : null;

    return { items, nextCursor: next, meta };
}

function normalizeCart(cart) {
    if (!cart) return null;

    const items = Array.isArray(cart.items)
        ? cart.items.map((item) => ({
            lineId: item.id,
            productId: item.product_id,
            sku: item.sku,
            name: item.name,
            qty: item.quantity,
            price: item.price,
            total: item.total,
        }))
        : [];

    return {
        id: cart.id,
        items,
        itemsCount: cart.items_count,
        subTotal: cart.sub_total,
        grandTotal: cart.grand_total,
        couponCode: cart.coupon_code || null,
    };
}

function firstShippingMethod(data) {
    const pick = (rows) => {
        if (!Array.isArray(rows)) return null;

        for (const row of rows) {
            if (!row) continue;

            if (typeof row === 'string') return row;

            const method = row.method || row.code || row.id || (row.method_name);
            if (method) return method;
        }

        return null;
    };

    const direct = pick(data);
    if (direct) return direct;

    if (data && typeof data === 'object') {
        for (const key of ['shipping_methods', 'shippingMethods', 'methods', 'rates']) {
            const found = pick(data[key]);
            if (found) return found;
        }

        for (const value of Object.values(data)) {
            const found = pick(value);
            if (found) return found;
        }
    }

    return null;
}

function findLine(cart, productId) {
    const line = (cart && cart.items || []).find((i) => String(i.productId) === String(productId));

    return line ? line.lineId : null;
}

/* ------------------------------------------------------------------ */
/* Operations                                                          */
/* ------------------------------------------------------------------ */

async function init(ctx) {
    const res = await request(ctx, null, {
        path: '/',
        operation: 'init',
        family: 'lifecycle',
        route: 'GET /',
        allow: [200, 301, 302, 503],
    });

    if (res.status === 503) {
        throw new PlatformError('storefront is in maintenance mode', {
            code: 'MAINTENANCE',
            operation: 'init',
            status: 503,
        });
    }

    return {
        platform: PLATFORM,
        version: (ctx && ctx.version) || '2.5.2',
        baseUrl: resolveBase(ctx),
        adminUrl: adminBase(ctx),
        webServer: 'nginx + php-fpm 8.4',
        database: 'MySQL 8.0 (external service)',
        cache: 'Redis 7.2',
    };
}

async function runFixture(ctx, name, args) {
    if (ctx && typeof ctx.runFixture === 'function') {
        return ctx.runFixture(name, args || {});
    }

    if (ctx && ctx.fixtures && typeof ctx.fixtures[name] === 'function') {
        return ctx.fixtures[name](args || {});
    }

    throw new CapabilityGapError(
        name,
        `fixtures/${name}.sh is a shell lifecycle script; the adapter needs a runner hook (ctx.runFixture) to execute it`,
        { fixture: `fixtures/${name}.sh` }
    );
}

async function seed(ctx) {
    return runFixture(ctx, 'seed');
}

async function reset(ctx) {
    return runFixture(ctx, 'reset');
}

async function login(ctx, params) {
    const user = (params && params.user) || {};
    const isAdmin = Boolean(user.admin || user.kind === 'admin' || (params && params.kind === 'admin'));
    const step = 1;

    if (isAdmin) {
        if (!user.email || !user.password) {
            throw new PlatformError('admin login requires user.email and user.password', {
                code: 'CONFIG',
                operation: 'login',
            });
        }

        const session = { kind: 'admin', cookies: new CookieJar(), csrf: null };
        const admin = adminPrefix(ctx);

        const formPage = await request(ctx, session, {
            path: `${admin}/login`,
            operation: 'login',
            family: 'auth',
            route: 'GET /admin/login',
            step,
            allow: [200],
            headers: { Accept: 'text/html,application/xhtml+xml' },
        });

        const token = csrfToken(formPage.text);

        if (!token) {
            throw new PlatformError('admin login page carried no CSRF token', {
                code: 'LOGIN',
                operation: 'login',
                route: 'GET /admin/login',
                status: formPage.status,
            });
        }

        const post = await request(ctx, session, {
            path: `${admin}/login`,
            operation: 'login',
            family: 'auth',
            route: 'POST /admin/login',
            step: step + 1,
            form: { _token: token, email: user.email, password: user.password, remember: '0' },
            allow: [200, 302, 422, 429],
            headers: { Accept: 'text/html,application/xhtml+xml' },
        });

        if (post.status === 422 || post.status === 429) {
            throw new PlatformError('admin login rejected', {
                code: post.status === 429 ? 'THROTTLED' : 'INVALID_CREDENTIALS',
                operation: 'login',
                route: 'POST /admin/login',
                status: post.status,
            });
        }

        const dash = await request(ctx, session, {
            path: `${admin}/dashboard`,
            operation: 'login',
            family: 'auth',
            route: 'GET /admin/dashboard',
            step: step + 2,
            allow: [200, 302],
            headers: { Accept: 'text/html,application/xhtml+xml' },
        });

        if (isLoginPage(dash.text)) {
            throw new PlatformError('admin session not established after login', {
                code: 'INVALID_CREDENTIALS',
                operation: 'login',
                status: dash.status,
            });
        }

        session.csrf = csrfToken(dash.text);

        return session;
    }

    /* Customer / guest storefront session */
    const session = { kind: user.email ? 'customer' : 'guest', cookies: new CookieJar(), customer: null };

    if (user.email) {
        if (!user.password) {
            throw new PlatformError('customer login requires user.password', {
                code: 'CONFIG',
                operation: 'login',
            });
        }

        const res = await request(ctx, session, {
            method: 'POST',
            path: '/api/customer/login',
            operation: 'login',
            family: 'auth',
            route: 'POST /api/customer/login',
            step,
            json: { email: user.email, password: user.password },
            allow: [200, 403, 422, 429],
        });

        if (res.status === 403 || res.status === 429 || res.status === 422) {
            throw new PlatformError(`customer login rejected (${res.status})`, {
                code: res.status === 429 ? 'THROTTLED' : 'INVALID_CREDENTIALS',
                operation: 'login',
                route: 'POST /api/customer/login',
                status: res.status,
                body: res.text.slice(0, 500),
            });
        }

        session.customer = { email: user.email };
    }

    return session;
}

async function logout(ctx, session) {
    if (!session) return { loggedOut: true };

    if (session.kind === 'admin') {
        const admin = adminPrefix(ctx);

        const page = await request(ctx, session, {
            path: `${admin}/dashboard`,
            operation: 'logout',
            family: 'auth',
            route: 'GET /admin/dashboard',
            allow: [200, 302],
            headers: { Accept: 'text/html,application/xhtml+xml' },
        });

        const token = csrfToken(page.text) || session.csrf;

        /* Admin logout is a web route, not a REST endpoint. */
        const res = await request(ctx, session, {
            method: 'POST',
            path: `${admin}/logout`,
            operation: 'logout',
            family: 'auth',
            route: 'POST /admin/logout',
            form: token ? { _token: token } : {},
            allow: [200, 302, 404, 405, 419],
            headers: Object.assign(
                { Accept: 'text/html,application/xhtml+xml' },
                token ? { 'X-CSRF-TOKEN': token } : {}
            ),
        });

        session.cookies.clear();

        return { loggedOut: true, serverInvalidated: [200, 302].includes(res.status), status: res.status };
    }

    if (session.kind === 'customer') {
        const account = await request(ctx, session, {
            path: '/customer/account',
            operation: 'logout',
            family: 'auth',
            route: 'GET /customer/account',
            allow: [200, 302],
            headers: { Accept: 'text/html,application/xhtml+xml' },
        });

        const token = csrfToken(account.text);

        const res = await request(ctx, session, {
            method: 'DELETE',
            path: '/customer/logout',
            operation: 'logout',
            family: 'auth',
            route: 'DELETE /customer/logout',
            form: token ? { _token: token } : {},
            allow: [200, 302, 404, 405, 419],
            headers: Object.assign(
                { Accept: 'text/html,application/xhtml+xml' },
                token ? { 'X-CSRF-TOKEN': token } : {}
            ),
        });

        session.cookies.clear();

        return { loggedOut: true, serverInvalidated: [200, 302].includes(res.status), status: res.status };
    }

    session.cookies.clear();

    return { loggedOut: true, serverInvalidated: false };
}

async function catalogList(ctx, session, params) {
    const cursor = params && params.cursor;

    const res = await request(ctx, session, {
        path: '/api/products',
        operation: 'catalogList',
        family: 'catalog_reads',
        route: 'GET /api/products',
        query: { page: cursor || 1, limit: (params && params.limit) || 24 },
    });

    return pagedProducts(res);
}

async function productDetail(ctx, session, params) {
    const productId = params && params.productId;
    const query = { limit: 2 };

    if (params && params.sku) query.sku = params.sku;
    else if (params && params.urlKey) query.url_key = params.urlKey;
    else if (typeof productId === 'string' && /[a-z]/i.test(productId)) query.sku = productId;
    else {
        throw new CapabilityGapError(
            'productDetail',
            'Bagisto core Shop API has no GET /api/products/{id}; pass {productId, sku} or {productId, urlKey}',
            { productId }
        );
    }

    const res = await request(ctx, session, {
        path: '/api/products',
        operation: 'productDetail',
        family: 'catalog_reads',
        route: 'GET /api/products (filtered)',
        query,
    });

    const body = res.json || {};
    const rows = Array.isArray(body.data) ? body.data : [];
    const row = rows.find((p) => String(p.id) === String(productId)) || rows[0] || null;

    if (!row || (query.sku && String(row.sku) !== String(query.sku))
        || (query.url_key && String(row.url_key) !== String(query.url_key))) {
        throw new PlatformError(`product ${productId} not found`, {
            code: 'NOT_FOUND',
            operation: 'productDetail',
            status: res.status,
        });
    }

    return Object.assign(normalizeProductCard(row), { filter: query });
}

async function search(ctx, session, params) {
    const q = (params && params.query) || '';

    if (!q) throw new PlatformError('search requires {query}', { code: 'CONFIG', operation: 'search' });

    const res = await request(ctx, session, {
        path: '/api/products',
        operation: 'search',
        family: 'catalog_reads',
        route: 'GET /api/products?query=',
        query: { query: q, suggest: 0, limit: (params && params.limit) || 24 },
    });

    return pagedProducts(res);
}

async function cartAdd(ctx, session, params) {
    const p = params || {};

    if (p.productId === undefined || p.productId === null) {
        throw new PlatformError('cartAdd requires {productId}', { code: 'CONFIG', operation: 'cartAdd' });
    }

    let productId = p.productId;

    if (typeof productId === 'string' && /[a-z]/i.test(productId)) {
        const detail = await productDetail(ctx, session, { productId, sku: productId });
        productId = detail.id;
    }

    const body = { product_id: productId, quantity: p.qty || p.quantity || 1 };

    if (p.superAttribute) body.super_attribute = p.superAttribute;

    const res = await request(ctx, session, {
        method: 'POST',
        path: '/api/checkout/cart',
        operation: 'cartAdd',
        family: 'cart',
        route: 'POST /api/checkout/cart',
        json: body,
        allow: [200, 400, 422],
    });

    if (res.status === 400 || res.status === 422) {
        throw new PlatformError('cart add rejected', {
            code: 'CART_REJECTED',
            operation: 'cartAdd',
            status: res.status,
            body: res.text.slice(0, 800),
        });
    }

    const cart = normalizeCart(res.json && res.json.data);

    return Object.assign({ lineId: findLine(cart, productId), cart }, { rawMessage: res.json && res.json.message });
}

async function cartUpdate(ctx, session, params) {
    const p = params || {};

    if (p.lineId === undefined) {
        throw new PlatformError('cartUpdate requires {lineId, qty}', { code: 'CONFIG', operation: 'cartUpdate' });
    }

    const res = await request(ctx, session, {
        method: 'PUT',
        path: '/api/checkout/cart',
        operation: 'cartUpdate',
        family: 'cart',
        route: 'PUT /api/checkout/cart',
        json: { qty: { [p.lineId]: p.qty } },
        allow: [200, 422],
    });

    if (res.status === 422) {
        throw new PlatformError('cart update validation failed', {
            code: 'VALIDATION',
            operation: 'cartUpdate',
            status: 422,
            body: res.text.slice(0, 800),
        });
    }

    return { cart: normalizeCart(res.json && res.json.data), message: res.json && res.json.message };
}

async function cartRemove(ctx, session, params) {
    const p = params || {};

    if (p.lineId === undefined) {
        throw new PlatformError('cartRemove requires {lineId}', { code: 'CONFIG', operation: 'cartRemove' });
    }

    const res = await request(ctx, session, {
        method: 'DELETE',
        path: '/api/checkout/cart',
        operation: 'cartRemove',
        family: 'cart',
        route: 'DELETE /api/checkout/cart',
        json: { cart_item_id: p.lineId },
        allow: [200, 422],
    });

    return { cart: normalizeCart(res.json && res.json.data), message: res.json && res.json.message };
}

async function couponApply(ctx, session, params) {
    const code = params && params.code;

    if (!code) throw new PlatformError('couponApply requires {code}', { code: 'CONFIG', operation: 'couponApply' });

    const res = await request(ctx, session, {
        method: 'POST',
        path: '/api/checkout/cart/coupon',
        operation: 'couponApply',
        family: 'cart',
        route: 'POST /api/checkout/cart/coupon',
        json: { code },
        /* 422 is Bagisto's expected negative for invalid/already-applied coupons. */
        allow: [200, 422],
    });

    const cart = normalizeCart(res.json && res.json.data);
    const applied = Boolean(cart && cart.couponCode === code);

    return {
        applied,
        cart,
        message: res.json && res.json.message,
        status: res.status,
    };
}

async function resolveAddress(ctx, session, addressId) {
    if (addressId && session && session.kind === 'customer') {
        const res = await request(ctx, session, {
            path: '/api/customer/addresses',
            operation: 'checkout',
            family: 'checkout',
            route: 'GET /api/customer/addresses',
            allow: [200, 401],
        });

        if (res.status === 200) {
            const body = res.json || {};
            const rows = Array.isArray(body.data) ? body.data : Array.isArray(body) ? body : [];
            const row = rows.find((a) => String(a.id) === String(addressId)) || rows[0];

            if (row) {
                return {
                    id: row.id,
                    first_name: row.first_name,
                    last_name: row.last_name,
                    email: row.email,
                    company_name: row.company_name || '',
                    address: Array.isArray(row.address) ? row.address : [row.address || '1 Synthetic Way'],
                    city: row.city,
                    state: row.state,
                    country: row.country,
                    postcode: row.postcode,
                    phone: row.phone || '5555550100',
                    vat_id: row.vat_id || '',
                };
            }
        }
    }

    const fallback = (ctx && ctx.address) || (session && session.address);

    if (!fallback) {
        throw new PlatformError(
            'checkout needs an address: log in a customer with saved addresses or provide ctx.address',
            { code: 'CONFIG', operation: 'checkout' }
        );
    }

    return fallback;
}

async function checkout(ctx, session, params) {
    const p = params || {};
    const address = await resolveAddress(ctx, session, p.addressId);

    const billing = Object.assign({}, address, { use_for_shipping: true });
    delete billing.id;

    if (!Array.isArray(billing.address)) billing.address = [billing.address || '1 Synthetic Way'];

    billing.email = billing.email
        || (session && session.customer && session.customer.email)
        || 'bench-customer-00000@example.test';
    billing.phone = billing.phone || '5555550100';

    const addressRes = await request(ctx, session, {
        method: 'POST',
        path: '/api/checkout/onepage/addresses',
        operation: 'checkout',
        family: 'checkout',
        route: 'POST /api/checkout/onepage/addresses',
        json: { billing, shipping: billing },
        allow: [200, 422, 403],
    });

    if (addressRes.status === 422 || addressRes.status === 403) {
        throw new PlatformError('checkout address rejected', {
            code: 'ADDRESS_REJECTED',
            operation: 'checkout',
            status: addressRes.status,
            body: addressRes.text.slice(0, 1000),
        });
    }

    let shippingMethod = p.shippingMethod;
    const addressBody = addressRes.json || {};
    const data = addressBody.data || {};

    if (!shippingMethod) {
        shippingMethod = firstShippingMethod(data);
    }

    if (!shippingMethod) {
        throw new PlatformError('no shipping method available for this cart/address', {
            code: 'NO_SHIPPING',
            operation: 'checkout',
            status: addressRes.status,
        });
    }

    const shipRes = await request(ctx, session, {
        method: 'POST',
        path: '/api/checkout/onepage/shipping-methods',
        operation: 'checkout',
        family: 'checkout',
        route: 'POST /api/checkout/onepage/shipping-methods',
        json: { shipping_method: shippingMethod },
        allow: [200, 403, 422],
    });

    if (shipRes.status === 403 || shipRes.status === 422) {
        throw new PlatformError('shipping method rejected', {
            code: 'SHIPPING_REJECTED',
            operation: 'checkout',
            status: shipRes.status,
            body: shipRes.text.slice(0, 800),
        });
    }

    const paymentMethod = (p.paymentMethod || (ctx && ctx.paymentMethod) || 'cashondelivery');

    const payRes = await request(ctx, session, {
        method: 'POST',
        path: '/api/checkout/onepage/payment-methods',
        operation: 'checkout',
        family: 'checkout',
        route: 'POST /api/checkout/onepage/payment-methods',
        json: { payment: { method: paymentMethod } },
        allow: [200, 403, 422],
    });

    if (payRes.status === 403 || payRes.status === 422) {
        throw new PlatformError('payment method rejected', {
            code: 'PAYMENT_REJECTED',
            operation: 'checkout',
            status: payRes.status,
            body: payRes.text.slice(0, 800),
        });
    }

    // Place the order in checkout, where every other platform places it. The
    // payment method was selected above; cash-on-delivery creates the order
    // synchronously without an external gateway.
    const placement = await placeOrder(ctx, session, {});

    return {
        ready: true,
        placed: placement.placed,
        orderId: placement.order && placement.order.orderId,
        incrementId: placement.order && placement.order.incrementId,
        status: placement.order && placement.order.status,
        grandTotal: placement.order && placement.order.grandTotal,
        redirectUrl: placement.redirectUrl,
        shippingMethod,
        paymentMethod,
        cart: normalizeCart(payRes.json && payRes.json.cart),
    };
}

async function latestOrderId(ctx, session, operation = 'pay') {
    const res = await request(ctx, session, {
        path: '/customer/account/orders',
        operation,
        family: 'checkout',
        route: 'GET /customer/account/orders (datagrid)',
        allow: [200, 302, 401],
        headers: { 'X-Requested-With': 'XMLHttpRequest', Accept: 'application/json' },
    });

    if (res.status !== 200 || !res.json) return null;

    const records = res.json.records || res.json.data || res.json;

    let rows = [];

    if (Array.isArray(records)) rows = records;
    else if (records && Array.isArray(records.data)) rows = records.data;

    if (!rows.length) return null;

    const withId = rows.filter((r) => r && (r.id !== undefined || r.order_id !== undefined));

    if (!withId.length) return null;

    withId.sort((a, b) => Number(b.id || b.order_id) - Number(a.id || a.order_id));

    const row = withId[0];

    return {
        orderId: row.id || row.order_id,
        incrementId: row.increment_id || row.order_increment_id,
        status: row.status,
        grandTotal: row.grand_total || row.base_grand_total,
    };
}

/**
 * Place the order. Shared by checkout (the normal path on every platform) and
 * pay (fallback when a caller invokes pay without a checkout handle).
 */
async function placeOrder(ctx, session, payload, operation) {
    const res = await request(ctx, session, {
        method: 'POST',
        path: '/api/checkout/onepage/orders',
        operation,
        family: 'checkout',
        route: 'POST /api/checkout/onepage/orders',
        json: payload || {},
        allow: [200, 500, 403, 422],
    });

    if (res.status >= 400) {
        throw new PlatformError('order placement failed', {
            code: res.status === 500 ? 'ORDER_FAILED' : 'ORDER_REJECTED',
            operation,
            status: res.status,
            body: res.text.slice(0, 1000),
        });
    }

    const body = res.json || {};
    const redirectUrl = body.redirect_url || null;

    /* Bagisto does not return the order id from the API; the success page and
       the customer order datagrid do. Read the datagrid after placement. */
    const order = redirectUrl ? await latestOrderId(ctx, session, operation) : null;

    return { placed: Boolean(redirectUrl), redirectUrl, order, message: body.message || null };
}

async function pay(ctx, session, params) {
    const p = params || {};

    let order = null;
    let message = null;

    if (p.orderId !== undefined && p.orderId !== null) {
        /* checkout already placed the order and the harness passed its handle
           back. Verify it instead of placing a second order. */
        order = Object.assign({ orderId: p.orderId }, await orderRead(ctx, session, { orderId: p.orderId }));
    } else {
        const placement = await placeOrder(ctx, session, p.payload || {}, 'pay');
        order = placement.order;
        message = placement.message;
    }

    /* cashondelivery is an offline provider: there is no external capture.
       Report the honest N/A instead of pretending the capture happened. */
    return {
        orderId: order && order.orderId,
        intent: true,
        captured: false,
        verified: Boolean(order && order.orderId),
        naReason: 'offline_cash_on_delivery',
        provider: 'cashondelivery',
        incrementId: order && order.incrementId,
        status: order && order.status,
        grandTotal: order && order.grandTotal,
        message,
    };
}

async function orderRead(ctx, session, params) {
    const orderId = params && params.orderId;

    if (orderId === undefined) {
        throw new PlatformError('orderRead requires {orderId}', { code: 'CONFIG', operation: 'orderRead' });
    }

    const res = await request(ctx, session, {
        path: '/customer/account/orders',
        operation: 'orderRead',
        family: 'checkout',
        route: 'GET /customer/account/orders (datagrid)',
        allow: [200, 302, 401],
        headers: { 'X-Requested-With': 'XMLHttpRequest', Accept: 'application/json' },
    });

    if (res.status === 200 && res.json) {
        const records = res.json.records || res.json.data || res.json;
        let rows = [];

        if (Array.isArray(records)) rows = records;
        else if (records && Array.isArray(records.data)) rows = records.data;

        const row = rows.find((r) => String(r.id || r.order_id) === String(orderId)
            || String(r.increment_id) === String(orderId));

        if (row) {
            return {
                orderId: row.id || row.order_id,
                incrementId: row.increment_id,
                status: row.status,
                grandTotal: row.grand_total,
                createdAt: row.created_at,
                items: row.items || null,
                source: 'customer-datagrid',
            };
        }
    }

    /* Fallback: account order detail HTML. */
    const page = await request(ctx, session, {
        path: `/customer/account/orders/view/${encodeURIComponent(orderId)}`,
        operation: 'orderRead',
        family: 'checkout',
        route: 'GET /customer/account/orders/view/{id}',
        allow: [200, 302, 404],
        headers: { Accept: 'text/html,application/xhtml+xml' },
    });

    if (page.status === 404) {
        throw new PlatformError(`order ${orderId} not found`, {
            code: 'NOT_FOUND',
            operation: 'orderRead',
            status: 404,
        });
    }

    const text = page.text;
    const grab = (re) => {
        const m = text.match(re);
        return m ? m[1].replace(/<[^>]*>/g, '').trim() : null;
    };

    return {
        orderId,
        incrementId: grab(/Order\s*Id\s*[^#0-9]*#?\s*([A-Za-z0-9-]+)/i),
        status: grab(/Status\s*<\/?[^>]*>?\s*([A-Za-z ]+)/i) || grab(/(?:order-status|badge)[^>]*>\s*([A-Za-z ]+)/i),
        grandTotal: grab(/(?:Grand Total|Total)[^$0-9]*([$€£]?[\d,.]+)/i),
        source: 'customer-html',
    };
}

const ADMIN_RESOURCES = {
    orders: '/sales/orders',
    invoices: '/sales/invoices',
    shipments: '/sales/shipments',
    refunds: '/sales/refunds',
    transactions: '/sales/transactions',
    products: '/catalog/products',
    categories: '/catalog/categories',
    customers: '/customers',
    customerGroups: '/customers/groups',
    cartRules: '/marketing/promotions/cart-rules',
    coupons: '/marketing/promotions/cart-rules',
    channels: '/settings/channels',
    inventorySources: '/settings/inventory-sources',
    taxRates: '/settings/tax-rates',
};

function requireAdmin(session) {
    if (!session || session.kind !== 'admin') {
        throw new PlatformError('adminRead/adminMutate require a session from login({user:{admin:true}})', {
            code: 'AUTH',
        });
    }
}

async function adminRead(ctx, session, params) {
    requireAdmin(session);

    const p = params || {};
    const resource = p.resource || 'orders';
    const path = ADMIN_RESOURCES[resource] || (String(resource).startsWith('/') ? resource : null);

    if (!path) {
        throw new CapabilityGapError(
            'adminRead',
            `unknown admin resource "${resource}"`,
            { known: Object.keys(ADMIN_RESOURCES) }
        );
    }

    const query = Object.assign({}, p.query || {});
    if (p.first !== undefined && query.per_page === undefined) query.per_page = p.first;

    const res = await request(ctx, session, {
        path: adminPrefix(ctx) + path,
        operation: 'adminRead',
        family: 'admin',
        route: `GET /admin${path}`,
        query,
        allow: [200, 302, 403],
        headers: { 'X-Requested-With': 'XMLHttpRequest', Accept: 'application/json' },
    });

    if (res.status === 403) {
        throw new PlatformError('admin role lacks permission for this resource', {
            code: 'FORBIDDEN',
            operation: 'adminRead',
            status: 403,
        });
    }

    return {
        resource,
        status: res.status,
        data: res.json || { html: res.text.slice(0, 4000) },
    };
}

const ADMIN_ACTIONS = {
    'order.cancel': (id) => ({ method: 'POST', path: `/sales/orders/cancel/${id}`, route: 'POST /admin/sales/orders/cancel/{id}' }),
    'order.comment': (id) => ({ method: 'POST', path: `/sales/orders/comment/${id}`, route: 'POST /admin/sales/orders/comment/{id}' }),
    'invoice.create': (id) => ({ method: 'POST', path: `/sales/invoices/create/${id}`, route: 'POST /admin/sales/invoices/create/{order_id}' }),
    'shipment.create': (id) => ({ method: 'POST', path: `/sales/shipments/create/${id}`, route: 'POST /admin/sales/shipments/create/{order_id}' }),
    'refund.create': (id) => ({ method: 'POST', path: `/sales/refunds/create/${id}`, route: 'POST /admin/sales/refunds/create/{order_id}' }),
};

async function adminMutate(ctx, session, params) {
    requireAdmin(session);

    const p = params || {};
    const action = p.action;
    const spec = ADMIN_ACTIONS[action];

    if (!spec) {
        throw new CapabilityGapError(
            'adminMutate',
            `action "${action}" is not in the adapter allowlist`,
            { supported: Object.keys(ADMIN_ACTIONS) }
        );
    }

    if (p.targetId === undefined) {
        throw new PlatformError('adminMutate requires {targetId}', { code: 'CONFIG', operation: 'adminMutate' });
    }

    const routed = spec(p.targetId);

    const admin = adminPrefix(ctx);

    if (!session.csrf) {
        const page = await request(ctx, session, {
            path: admin + routed.path,
            operation: 'adminMutate',
            family: 'admin',
            route: `GET ${routed.route}`,
            allow: [200, 302],
            headers: { Accept: 'text/html,application/xhtml+xml' },
        });

        session.csrf = csrfToken(page.text);
    }

    const form = Object.assign({ _token: session.csrf || '' }, p.payload || {});

    const res = await request(ctx, session, {
        method: routed.method,
        path: admin + routed.path,
        operation: 'adminMutate',
        family: 'admin',
        route: routed.route,
        form,
        allow: [200, 302, 403, 422, 419],
        headers: Object.assign(
            {
                'X-Requested-With': 'XMLHttpRequest',
                Accept: 'application/json, text/plain, */*',
                Referer: adminBase(ctx) + routed.path,
            },
            session.csrf ? { 'X-CSRF-TOKEN': session.csrf } : {}
        ),
    });

    if (res.status === 403) {
        throw new PlatformError('admin role lacks permission for this action', {
            code: 'FORBIDDEN',
            operation: 'adminMutate',
            status: 403,
        });
    }

    if (res.status === 419) {
        throw new PlatformError('CSRF token rejected (419)', {
            code: 'CSRF',
            operation: 'adminMutate',
            status: 419,
        });
    }

    if (res.status === 422) {
        throw new PlatformError('admin action validation failed', {
            code: 'VALIDATION',
            operation: 'adminMutate',
            status: 422,
            body: res.text.slice(0, 1000),
        });
    }

    return {
        action,
        targetId: p.targetId,
        ok: [200, 302].includes(res.status),
        status: res.status,
        data: res.json || null,
    };
}

/* ------------------------------------------------------------------ */
/* Invariants                                                          */
/* ------------------------------------------------------------------ */

/*
 * The audited SQL lives in invariants.sql. The adapter parses that one file
 * (or the ctx-provided copy) and executes each statement, so there is no
 * second, drifting copy here. Each statement returns canonical metric|value
 * rows; non-canonical diagnostics are executed but not returned.
 */
const CANONICAL_INVARIANTS = [
    'negative_stock',
    'oversold_orders',
    'duplicate_captures',
    'coupon_reuse',
    'deadlocks',
];

function emptyInvariantCounters() {
    return Object.fromEntries(CANONICAL_INVARIANTS.map((name) => [name, 0]));
}

async function loadInvariantsSql(ctx) {
    if (ctx && typeof ctx.invariantsSql === 'string' && ctx.invariantsSql.trim()) {
        return ctx.invariantsSql;
    }

    if (ctx && ctx.db && typeof ctx.db.invariantsSql === 'string' && ctx.db.invariantsSql.trim()) {
        return ctx.db.invariantsSql;
    }

    if (ctx && typeof ctx.readFile === 'function') {
        const explicit = ctx.invariantsSqlPath || (ctx.db && ctx.db.invariantsSqlPath);
        const candidates = [];

        if (explicit) candidates.push(explicit);
        if (typeof __dirname === 'string') candidates.push(__dirname + '/invariants.sql');

        for (const file of candidates) {
            try {
                const text = await ctx.readFile(file);

                if (typeof text === 'string' && text.trim()) return text;
            } catch (error) {
                // Try the next candidate; the final error is the capability gap.
            }
        }
    }

    if (typeof require === 'function' && typeof __dirname === 'string') {
        try {
            const fs = require('node:fs');

            return fs.readFileSync(__dirname + '/invariants.sql', 'utf8');
        } catch (error) {
            // Fall through to the capability gap below.
        }
    }

    throw new CapabilityGapError(
        'invariants',
        'ctx.invariantsSql or ctx.readFile(invariantsSqlPath) is required to load invariants.sql',
        { sql: 'invariants.sql' }
    );
}

/**
 * Split a MySQL script into statements without breaking on semicolons inside
 * strings, identifiers, line comments or block comments.
 */
function splitSqlStatements(text) {
    const statements = [];
    let current = '';
    let quote = null;
    let lineComment = false;
    let blockComment = false;

    for (let i = 0; i < String(text || '').length; i += 1) {
        const ch = text[i];
        const next = text[i + 1];

        if (lineComment) {
            current += ch;

            if (ch === '\n') lineComment = false;
            continue;
        }

        if (blockComment) {
            current += ch;

            if (ch === '*' && next === '/') {
                current += next;
                i += 1;
                blockComment = false;
            }
            continue;
        }

        if (quote) {
            current += ch;

            if (ch === '\\' && quote !== '`' && next !== undefined) {
                current += next;
                i += 1;
                continue;
            }

            if (ch === quote) {
                if (next === quote) {
                    current += next;
                    i += 1;
                    continue;
                }
                quote = null;
            }
            continue;
        }

        if (ch === "'" || ch === '"' || ch === '`') {
            quote = ch;
            current += ch;
            continue;
        }

        if (ch === '-' && next === '-') {
            lineComment = true;
            current += ch;
            continue;
        }

        if (ch === '#') {
            lineComment = true;
            current += ch;
            continue;
        }

        if (ch === '/' && next === '*') {
            blockComment = true;
            current += ch;
            continue;
        }

        if (ch === ';') {
            if (current.trim()) statements.push(current.trim());
            current = '';
            continue;
        }

        current += ch;
    }

    if (current.trim()) statements.push(current.trim());
    return statements;
}

function statementMarker(sql) {
    const match = /--\s*@invariant\s+([A-Za-z_][\w]*)/.exec(sql);
    return match ? match[1] : null;
}

function queryRows(result) {
    if (Array.isArray(result)) return result;
    if (result && Array.isArray(result.rows)) return result.rows;
    if (result && typeof result === 'object') return [result];
    return [];
}

function metricValue(row, fallback) {
    if (Array.isArray(row)) {
        return fallback
            ? { metric: fallback, value: row[0] }
            : { metric: row[0], value: row[1] };
    }

    if (row && typeof row === 'object') {
        const metric = row.metric ?? row.name ?? row.invariant ?? row.Metric ?? fallback;
        let value = row.value ?? row.Value ?? row.count ?? row.n;

        if (value === undefined) {
            const keys = Object.keys(row);

            if (fallback && keys.length === 1) value = row[keys[0]];
            else if (keys.length >= 2) value = row[keys[1]];
            else if (keys.length === 1) value = row[keys[0]];
        }

        return { metric, value };
    }

    return { metric: fallback, value: row };
}

async function invariants(ctx) {
    if (!ctx || !ctx.db || typeof ctx.db.query !== 'function') {
        throw new CapabilityGapError(
            'invariants',
            'Bagisto exposes no HTTP endpoint for stock/capture/coupon counters; the runner must supply ctx.db.query (read-only MySQL access)',
            { sql: 'invariants.sql' }
        );
    }

    const sqlText = await loadInvariantsSql(ctx);
    const prefix = (ctx && (ctx.tablePrefix ?? (ctx.db && ctx.db.tablePrefix))) || '';
    const statements = splitSqlStatements(sqlText);

    if (!statements.length) {
        throw new PlatformError('invariants.sql contained no executable statements', {
            code: 'INVARIANTS_PARSE_ERROR',
        });
    }

    const counters = emptyInvariantCounters();

    for (const statement of statements) {
        const sql = statement.replace(/\{\{prefix\}\}/g, prefix);
        const marker = statementMarker(sql);
        let rows;

        try {
            rows = queryRows(await ctx.db.query(sql));
        } catch (error) {
            if (marker === 'deadlocks' || /['"]deadlocks['"]/i.test(sql)) {
                // The engine counter may be unavailable (performance_schema
                // disabled). N/A is -1 in the verdict schema; other metrics
                // still run.
                counters.deadlocks = -1;
                continue;
            }
            throw new PlatformError(`invariant query failed: ${error.message}`, {
                code: 'INVARIANT_QUERY_FAILED',
                operation: 'invariants',
                body: sql.slice(0, 500),
            });
        }

        for (const row of rows) {
            const { metric, value } = metricValue(row, marker);
            const key = String(metric || '').trim();
            const number = Number(value);

            if (CANONICAL_INVARIANTS.includes(key) && Number.isFinite(number)) {
                counters[key] = number;
            }
        }
    }

    return counters;
}

const adapter = {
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
};

module.exports = adapter;
module.exports.adapter = adapter;
module.exports.CapabilityGapError = CapabilityGapError;
module.exports.PlatformError = PlatformError;
module.exports.CookieJar = CookieJar;
module.exports.splitSqlStatements = splitSqlStatements;
module.exports.loadInvariantsSql = loadInvariantsSql;

