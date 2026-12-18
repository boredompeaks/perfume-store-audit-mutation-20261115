# Contract notes and resolutions

These are places where the adapters, the documents or the data files disagree.
No adapter was edited to resolve them. The harness absorbs the difference, and
the resolution is recorded here.

## 1. matrix.yaml and dataset.yaml are not valid YAML

`matrix.yaml` has an uncommented prose preamble, and `dataset.yaml` is mostly a
Markdown table plus prose. Both fail a strict YAML parser.

**Resolution:** `src/yaml.js` implements a tolerant subset reader: it skips
comments, headings, Markdown tables and prose lines that are not simple keys,
and stops instead of throwing at the first structurally invalid line.
`dataset.yaml` counts are read from the Markdown table by `src/dataset.js`.
Machine-readable authority stays in the repository files; nothing is rewritten.

## 2. dataset.yaml promises a seed it does not contain

The document says "Fixed random seed recorded in dataset.yaml", but there is
no seed value.

**Resolution:** `loadDatasetConfig()` returns `seed: null` plus a warning. A
runner may pass `BENCH_DATASET_SEED`; otherwise the matrix randomization seed
governs harness randomness. Dataset *content* determinism remains the
adapter/fixture's responsibility.

## 3. Adapters use different module systems and runtimes

Saleor and Bagisto are CommonJS and use Node built-ins (`node:http`,
`node:fs`, `child_process`). Medusa and WooCommerce are ESM. k6's runtime has no
Node built-ins, and Medusa uses global `fetch` while Saleor opens sockets
directly.

**Resolution:** adapters are reached only through an adapter handle
(`ctx.adapter.invoke`). k6 load scripts use either the in-process mock adapter
or the runner's HTTP adapter driver (`ADAPTER_DRIVER_URL`). The conformance CLI
loads adapters in Node: CommonJS with `require`, ESM via a temporary `.mjs`
copy (auxiliary files copied alongside so `import.meta.url` reads resolve) and
deletes the copy afterwards. Conformance never edits the adapter directory.

## 4. `ctx` field naming differs per adapter

Observed variants:

| Concern | Variants |
|---|---|
| target | `ctx.baseUrl`, `ctx.baseURL`, `ctx.url` |
| tagging | `ctx.tag()`, `ctx.tags.add()`, `ctx.onRequest()`, `ctx.recordRequest()` |
| transport | `ctx.http` (fetch-like), `ctx.fetch` |
| fixtures | `ctx.runFixture()`, `ctx.fixtures[name]`, `ctx.execFile()`, `ctx.exec()` |
| SQL | `ctx.db.query()`, `ctx.runSql()`, `ctx.sql()` |
| sessions | entirely adapter-owned shapes (JWT, cookie jar, plain object) |

**Resolution:** `src/ctx.js` builds the union and aliases the target names to
one value. The four tagging hooks fan out to a single sink, so a request is
recorded no matter which hook an adapter uses. Sessions are opaque and passed
through unchanged. Missing bridges raise a typed capability gap.

## 5. Operation sets differ from the contract

`docs/ADAPTER-CONTRACT.md` lists 18 operations. The matrix `auth` family also
names `refresh`, `register` and `forgotPassword`, and some adapters export
them (Saleor, WooCommerce, Cartwright).

**Resolution:** the 18 contract operations are required (or declared N/A);
`refresh`, `register`, `forgotPassword` are optional. If an adapter lacks one,
the dispatcher reports a capability gap for that iteration, never a silent
skip.

## 6. Expected-negative marking is inconsistent

- Medusa/WooCommerce throw dedicated expected-negative classes.
- Saleor marks some 4xx (400/404/405/422) but returns `PlatformError` for others.
- Bagisto returns a `PlatformError` for 422 (validation/cart rejected) without
  an `expected` flag; some operations return `{applied:false}` instead of throwing.

**Resolution:** classification is duck-typed from public markers
(`expected === true`, `ExpectedNegative*` name/code, `CAPABILITY_GAP`). An
unmarked 4xx is counted as an unexpected error. This is deliberate: silently
treating every 4xx as expected would hide real failures. Adapters should mark
provoked negatives; the harness does not guess on their behalf.

## 7. Adapters disagree about `family` tagging

Saleor overwrites the tag family with `ctx.family`; Bagisto and others hardcode
their own family in each request. The dispatcher sets `ctx.family` to the
resolved workload family for the duration of a call and restores it afterwards.
Metrics use the dispatch family; the raw request tags keep whatever the adapter
emitted.

## 8. k6 arrival-rate targets are integers

`ramping-arrival-rate` rejects fractional `target` values. The seeded shape is
computed in floating point, then rounded to whole RPS for k6 stages. Segments
keep `idealRps` alongside the executed integer `rps`, and metadata records
both. Family weights and think time are unaffected.

## 9. Fuzz operations have no adapter implementation

The matrix `fuzz` family (`malformed`, `wrongMethod`, `boundary`,
`injectionClasses`) is not in the adapter contract and no adapter exports it.

**Resolution:** the harness owns fuzz traffic at the HTTP layer. It uses
bounded payloads, route hints from capability manifests filtered for side
effects, and never a valid credential. Expected outcomes are 4xx; a 2xx is
counted as an unexpected error. No payment, email, carrier or webhook endpoint
is targeted.

## 10. Adapter defaults point at the app, not Nginx

For example Saleor's default `apiUrl` is `http://127.0.0.1:8000/graphql/`, but
fairness rules require k6 to target the shared Nginx entry point (`:8080`).

**Resolution:** the harness sets `ctx.target.baseUrl` / `ctx.baseUrl` to the
Nginx origin and requires adapters to prefer ctx over their own defaults. The
runner must also set adapter-specific URL environment variables (for example
`SALEOR_API_URL`) to the Nginx origin when an adapter resolves config from
`ctx.env` first.

## 11. Return shapes for `checkout` / `pay` differ

Some adapters return a placed order, others only a ready-to-pay state or a
capture result.

**Resolution:** the harness treats operation results as opaque. It classifies
errors only, and counts an order as completed when a `checkout` or `pay`
dispatch succeeds. A runner-side invariant check (adapter `invariants()` plus
the SQL probes) is authoritative for oversell/capture correctness.

## 12. Capability manifests have different shapes

Manifests are `{platform, operations: {...}}` with free-form `status`, `reason`,
`notes`, `requires`, `route` or `routes`.

**Resolution:** `normalizeCapability()` accepts strings, booleans and objects,
maps `n/a`/`gap`/`unsupported` to unsupported, and treats a missing entry with
an implemented function as `undeclared` (attempted, classified by result).
Manifest platform mismatches are conformance failures.

## 13. `verify`/seed/reset need runner hooks

Every adapter's seed/reset ultimately needs shell, SQL or fixture access.
k6 cannot provide that.

**Resolution:** these operations are only dispatched when the runner supplies
`ctx.runFixture`/`execFile`/`exec`; otherwise they are capability gaps. The
conformance mock supplies deterministic fakes so the code paths can be checked
without a stack.

## 14. Verdict schema has a fixed platform enum

`schemas/verdict.schema.json` allows only cartwright, saleor, medusa, bagisto
and woocommerce. Mock/preflight runs are not one of those.

**Resolution:** k6 writes `harness-summary.json` for every platform, but only
real platforms get a verdict object in it. `cli/analyze.js` requires a real
platform in `meta.json` to write `verdict.json`. The validator mirrors the
schema exactly.
