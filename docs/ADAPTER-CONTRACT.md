# Adapter contract

An adapter maps the benchmark's business operations onto one platform. It must not leak
platform-specific HTTP into the shared harness.

## Package layout

```
adapters/<platform>/
  adapter.js            implements the operations below
  capabilities.json     supported / unsupported / partial operations + reason
  compose.yml           pinned stack, cgroup_parent: bench-<platform>.slice
  .env.example          non-secret configuration names
  fixtures/
    seed.sh             idempotent dataset load from dataset.yaml
    reset.sh            restore seed snapshot
    snapshot.sh         dump DB + media for repeatable resets
  invariants.sql        oversell, negative stock, duplicate capture, coupon reuse
  tuning.md             oob vs tuned changes, equal-effort log
  README.md             deploy, seed, reset, known semantic differences
```

## Operations (JS API)

Each operation receives `ctx` and returns a plain object. Throw a typed error for a
capability gap; never silently skip.

```
init(ctx)                         validate target + capabilities
seed(ctx) / reset(ctx)            dataset lifecycle
login(ctx, {user})                returns session handle
logout(ctx, session)
catalogList(ctx, session, {cursor})
productDetail(ctx, session, {productId})
search(ctx, session, {query})
cartAdd(ctx, session, {productId, qty})
cartUpdate(ctx, session, {lineId, qty})
cartRemove(ctx, session, {lineId})
couponApply(ctx, session, {code})
checkout(ctx, session, {addressId, shippingMethod})
pay(ctx, session, {orderId})       fake/sandbox provider only
orderRead(ctx, session, {orderId})
adminRead(ctx, session, {resource})
adminMutate(ctx, session, {action, targetId})
invariants(ctx)                   returns canonical invariant counters
```

## Rules

- Auth is per platform (JWT, session cookie, API key). The adapter owns it.
- Every HTTP request is tagged with `platform`, `family`, `operation`, `route`, `step`.
- Expected negative responses are classified; unexpected 4xx/5xx are errors.
- External effects are disabled, faked, or capped. No real email, payment, carrier, or webhook.
- Fixtures are synthetic and disposable. No personal data.
- No secrets in code, logs, fixtures, or results. Read them from the environment.
- Pinning: resolve the current stable release from the official source at integration time
  and record the exact tag/digest plus source URL. Never use floating `latest` in a run.
- The runner overlays the shared Nginx proxy. Adapters expose the application HTTP port;
  they do not add their own proxy or tune the shared one.
