# Commerce semantics normalization

This document records how the five adapters execute the same logical commerce
steps. It complements `ADAPTER-CONTRACT.md`; it does not change the measured
workload matrix.

## Product / variant mapping

Every platform seeds 10,000 logical products with 2 variants, 100 hot products,
and stock per variant. The physical model differs:

| Platform | Logical product | Variant |
|---|---|---|
| Cartwright | product | product variant |
| Saleor | product | product variant |
| Medusa | product | variant |
| WooCommerce | product | variation |
| Bagisto | configurable parent | simple child (`parent_id`) |

Bagisto has no non-configurable variant entity, so its closest equivalent is the
native configurable-product model: one parent per logical product and two simple
children. Children carry the stock and the sellable SKU; the parent is the
catalog entry. The handle manifest points at the first child.

## Checkout

Checkout is one logical flow on every platform:

1. resolve the address and shipping method;
2. attach contact/address data;
3. create or select the payment intent/session;
4. place the order and return an order handle.

Bagisto now places the order in `checkout` (previously only `pay` did), so the
order-placement write lands in the same matrix bucket as the other platforms.
Cartwright, Saleor, Medusa and WooCommerce already placed the order in checkout;
WooCommerce's fake gateway also captures synchronously there.

## Payment (`pay`)

The shared logical steps are **intent**, **capture**, **verify**.

| Platform | Provider | Intent | Capture | Verify | Notes |
|---|---|---|---|---|---|
| Cartwright | local `bench_fake_payment` | yes | yes | yes | intent + verify endpoints; COD is an explicit N/A |
| Saleor | fake provider over Transactions API | yes | yes (`transactionCreate`) | yes | reads the transaction back |
| Medusa | manual `pp_system_default` | yes (payment session) | yes (admin capture) | yes | reads the payment back |
| WooCommerce | `bench_fake` | yes | synchronous at checkout | yes | `pay` reports an already-paid order as captured+verified |
| Bagisto | offline `cashondelivery` | order payment record | **N/A** | yes | no external gateway; `pay` verifies the order |

An N/A is only used where the platform genuinely has no capture step
(cash-on-delivery). It is reported as `payment.n/a = <reason>`; it is never
counted as a successful capture. All providers are local fakes or offline
methods: no payment, email, carrier or webhook service is contacted.

## Admin

The measured admin family uses the same logical operations on every platform:

- `adminRead` with `resource: orders`, one page of `ADMIN_PAGE_SIZE` (20).
- `adminMutate` with `action: order.cancel` on an existing order.

Transports differ (REST, GraphQL, web datagrid session). The harness normalizes
each result into `{operation, resource|action, targetId, status, items, total,
hasNextPage, nextCursor, ok, shape, raw}` (see `harness/src/admin.js`). Native
payloads stay under `raw`. WooCommerce maps `order.cancel` to an order status
update because it has no dedicated cancel route. Platform-specific extra
resources/actions are outside the measured comparison.
