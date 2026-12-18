# Harness

Shared, platform-neutral k6 scenario engine and metric contract for
commerce-bench. No platform-specific code lives here: adapters are reached
through an adapter handle, and every workload decision comes from
`matrix.yaml` plus a seed.

Authoring only: the harness never deploys a stack or sends load by itself.
The `k6 run` commands below are for the runner.

## Requirements

- Node.js >= 20 (no npm dependencies)
- k6 (validated with the installed k6; `k6 version`)
- Optional: `yq`/`jq` for manual inspection of config output

## Layout

```
harness/
  src/                 pure ES modules (run in Node and k6)
    ctx.js             documented ctx object + validation
    dispatch.js        capability resolution, adapter invocation, outcome records
    classify.js        expected-negative vs unexpected-error classification
    tags.js            five-tag contract + one fan-out sink + tag header
    metrics.js         metric names and per-operation/per-family recording
    matrix.js          matrix.yaml normalization and validation
    dataset.js         dataset.yaml (Markdown table) -> canonical counts
    schedule.js        seeded load shape: warm-up, ramp, soak, cool-down,
                       bursts, lulls, family weight windows, think time
    scenarios.js       k6 option/scenario/threshold builders
    fuzz.js            deterministic fuzz payload library
    steps.js           post-hoc k6 JSON -> steps (percentiles, errors, rates)
    slo.js             SLO, knee and sustained-failure detection
    verdict.js         bounded verdict writer matching schemas/verdict.schema.json
    conformance.js     adapter conformance checker + mock transport
    mock-adapter.js    contract-complete mock adapter
    yaml.js            tolerant YAML subset reader
    rng.js             seeded hash/PRNG helpers
    stats.js           quantiles and summaries
  k6/                  k6 entrypoints (init context only imports k6 APIs)
    combined-full.js
    checkout-admin-focus.js
    ramp.js
    lib/harness.js
  cli/
    validate-config.js
    conformance.js
    analyze.js
  test/                node:test unit tests + k6 inspect validation
```

## ctx contract

One ctx per dispatched operation. `harness/src/ctx.js` documents every field;
the short version:

| Group | Fields |
|---|---|
| `env` | non-secret environment view (never logged) |
| `target` | `baseUrl` (shared Nginx entry point), `url`, `baseURL`, `nginx`, `tls`, `appUpstream` |
| `dataset` | canonical logical counts from `dataset.yaml` |
| `adapter` | `{platform, version, operations, capabilities, invoke(operation, ...args)}` |
| `run` | `{runId, platform, version, profile, family, phase, step, repetition, startedAt, seed, dryRun, schedule}` |
| `config` | adapter-specific non-secret config |
| `state` | adapter-owned sessions/ids; opaque to the harness |
| hooks | `tag`, `tags.add`, `onRequest`, `recordRequest`, `onResponse` |
| transport | `http`, `fetch` (tagged, fetch-compatible) |
| runner bridges | `runFixture`, `execFile`, `exec`, `db.query`, `runSql`, `sql`, `readFile` |

Missing runner bridges throw a typed capability gap when an adapter asks for
them; they are never silent no-ops. Session handles are passed through
unchanged.

## Load shape

The combined scenario is one open-loop `ramping-arrival-rate` scenario. At
init, `schedule.js` builds the arrival envelope from the chosen profile:

- warm-up: linear `from_rps -> to_rps`
- ramp: `from_rps -> to_rps` in `step` stages (stepwise by default)
- soak: constant at the final ramp rate
- cool-down: linear back to the configured floor (0 by default)

Then it applies seeded burst/lull events (multipliers and durations from the
profile) and generates family weight windows every `reshuffle_every` seconds.
Weights are drawn from `[min_weight, max_weight]` and normalized. Each
iteration selects its family from the current window and its operation from
that family's mix using a stateless hash of `(seed, window, iteration)`, so
arrival rate stays open-loop and VUs agree without shared state. Think time is
drawn per iteration from the configured range.

Everything is generated from the seed at init and written to
`harness-summary.json` by `handleSummary` (segments, weight windows, events,
think time, hashes). k6 arrival-rate targets are integers, so the executed
envelope is rounded to whole RPS; `idealRps` keeps the unrounded value in
metadata.

### Environment overrides

| Variable | Meaning |
|---|---|
| `PLATFORM` | platform id, or `mock` (default) |
| `BENCH_BASE_URL` | Nginx entry point (default `http://127.0.0.1:8080`) |
| `BENCH_PROFILE` | matrix profile name (`full_ramp`, `focused_ramp`) |
| `BENCH_PHASE` | scenario/phase name |
| `BENCH_SEED` | randomization seed (overrides the profile seed) |
| `BENCH_WARMUP_DURATION`, `BENCH_WARMUP_FROM`, `BENCH_WARMUP_TO` | warm-up |
| `BENCH_RAMP_DURATION`, `BENCH_RAMP_FROM`, `BENCH_RAMP_TO`, `BENCH_RAMP_STEP` | ramp |
| `BENCH_RAMP_MODE` | `step` (default) or `linear` |
| `BENCH_SOAK_DURATION`, `BENCH_COOLDOWN_DURATION` | soak / cool-down |
| `BENCH_WEIGHT_MIN`, `BENCH_WEIGHT_MAX`, `BENCH_RESHUFFLE` | family weights |
| `BENCH_BURST_PROB`, `BENCH_LULL_PROB` | event probabilities |
| `BENCH_THINK_MIN`, `BENCH_THINK_MAX` | think time (ms) |
| `BENCH_PRE_VUS`, `BENCH_MAX_VUS` | executor VU bounds |
| `BENCH_RUN_ID`, `BENCH_DEPLOY_PROFILE` | run metadata (`oob`/`tuned`) |
| `BENCH_SUMMARY_PATH` | where `handleSummary` writes (default `harness-summary.json`) |
| `ADAPTER_DRIVER_URL` | runner adapter-driver endpoint for real platforms |
| `BENCH_FUZZ_SEED`, `BENCH_FUZZ_MAX_BODY`, `BENCH_FUZZ_PER_OP` | fuzz plan |

## Exact commands

Run from `harness/` unless noted.

```bash
# Unit tests (73 tests: pure logic + 3 k6 inspect validations)
npm test
# or
node --test test/*.test.js

# Validate matrix.yaml + dataset.yaml and print the generated shape summary
node cli/validate-config.js
node cli/validate-config.js --json

# Adapter conformance in mock mode (no stack, no network)
node cli/conformance.js --all
node cli/conformance.js --platform saleor --json
node cli/conformance.js --all --exercise   # safe ops only; direct/global transports skipped

# k6 static validation (no load)
k6 inspect --execution-requirements k6/combined-full.js
k6 inspect --execution-requirements k6/checkout-admin-focus.js
k6 inspect --execution-requirements k6/ramp.js
```

Runner-only measurement commands (documented, not run while authoring):

```bash
# From the repository root. One platform stack at a time.
PLATFORM=saleor BENCH_BASE_URL=http://127.0.0.1:8080 BENCH_DEPLOY_PROFILE=oob \
  k6 run --out json=results/<run>/k6.json harness/k6/combined-full.js

PLATFORM=saleor BENCH_BASE_URL=http://127.0.0.1:8080 BENCH_DEPLOY_PROFILE=tuned \
  k6 run --out json=results/<run>/k6-focus.json harness/k6/checkout-admin-focus.js

# Post hoc: bucket samples, compute SLO/knee/failure, write verdict.json
node harness/cli/analyze.js \
  --in results/<run>/k6.json \
  --meta results/<run>/meta.json \
  --invariants results/<run>/invariants.json \
  --resources results/<run>/resources.json \
  --bucket 30 \
  --out results/<run>/verdict.json
```

`meta.json` supplies `{run_id, platform, version, profile, family, started_at,
schedule, slo}`; `schedule` is the `schedule` object from
`harness-summary.json`, used to compute offered RPS per window.

## Metric contract

All names are stable; dimensions are tags.

| Metric | Type | Tags |
|---|---|---|
| `bench_op_duration_ms` | Trend | platform, phase, family, operation, route, step |
| `bench_op_outcome` | Counter | ... + outcome |
| `bench_family_duration_ms` | Trend | platform, phase, family |
| `bench_family_outcome` | Counter | platform, phase, family, outcome |
| `bench_iteration` | Counter | platform, phase, family |
| `bench_http_status` | Counter | platform, phase, family, operation, route, status |
| `bench_unexpected_error_rate` | Rate | platform, phase, family |
| `bench_http_5xx_rate` | Rate | platform, phase, family |
| `bench_orders_completed` | Counter | platform, phase, family |
| `bench_think_time_ms` | Trend | platform, phase |
| `bench_schedule_rps` | Gauge | platform, phase, second |

## Outcome classification

| Marker | Outcome | Counts as failure |
|---|---|---|
| no error | `ok` | no |
| `expected: true`, `ExpectedNegative*` name/code | `expected_negative` | no |
| `CAPABILITY_GAP` code/name, `N/A:` message | `capability_gap` | no |
| 401/403 or `Auth*` | `auth_error` | yes |
| 429 | `rate_limited` | yes |
| 408/504/timeout | `timeout` | yes |
| transport/network | `transport_error` | yes |
| any other 4xx or any 5xx | `unexpected_error` | yes |

An adapter that returns a plain 4xx without an expected marker is counted as
unexpected. See `CONTRACT-NOTES.md`.

## Fuzz library

`createFuzzCatalog()` produces bounded cases in six classes: malformed JSON,
content type confusion, boundary/unicode, injection payloads, wrong methods
and bad auth/tokens. Injection payloads are sent only as data to safe routes,
never with a valid credential, and never to payment, email, carrier or webhook
paths. Bodies are capped (`BENCH_FUZZ_MAX_BODY`, default 8 KiB).

## Conformance limits

Mock mode intercepts only the injected transport (`ctx.http` / `ctx.fetch`).
Adapters that open sockets directly (`node:http`) or use global `fetch` are
reported as `transport: warn` and only their static checks run. Nothing is
deployed, and no request leaves the process for intercepted adapters.
