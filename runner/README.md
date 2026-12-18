# Runner

Sequential, cgroup-isolated execution tooling for commerce-bench. **Authoring
only by default**: nothing here starts a stack or sends load unless you run the
commands below yourself.

One platform stack runs at a time, always behind the shared Nginx overlay and
inside the SUT systemd slice (`bench.slice`). The k6 generator runs in a pinned
container in its own sibling slice (`benchgen.slice`).

## Layout

```
runner/
  bench.sh                 orchestration entry point (up/down/status/dataset/plan/run/...)
  adapter-driver.js        local HTTP adapter driver for real-platform k6 runs
  stack_cgroup.sh          verify SUT + generator slices (legacy cgroupfs create/remove)
  compose/nginx.compose.yml shared Nginx overlay (identical nginx.conf for every stack)
  plan.js                  sequential planner for matrix.yaml run_order
  manifest.js              version/config manifest for results/<run-id>/
  collect.js               resource, container, DB, Nginx and k6 collectors
  verdict.js               verdict.json builder + schema validation
  report.js                Markdown + SVG/HTML cross-platform report
  lib/common.sh            shell helpers (locking, exclusivity guards, env loading)
  lib/compose.sh           compose argument assembly
  lib/bench.js             shared Node helpers
  test/*.test.js           node:test suites (no Docker, no cgroups, no load)
```

## Prerequisites

- Linux with cgroup v2. This host uses Docker's systemd cgroup driver, so the
  pre-created `bench.slice` / `benchgen.slice` are the enforcement point (no
  root needed to verify them).
- Docker Engine with Compose v2.
- Node.js >= 20 and the system `js-yaml` module (Debian: `node-js-yaml`).
- `jq`, `flock` (util-linux), `shellcheck` for validation.
- A k6 container image for measurement (`BENCH_K6_IMAGE`, default
  `grafana/k6:latest`; the runner never pulls) and a harness k6 script.

Each adapter needs `adapters/<platform>/.env`; copy `.env.example` and fill it
locally. The runner never prints those values.

## 1. Cgroups

The verified method uses two existing systemd slices. The runner never creates,
writes to, or removes them.

```bash
# Read-only verification of bench.slice (4 vCPU / 4 GiB / no swap) and
# benchgen.slice (2 vCPU / 2 GiB). Slice layout is the default.
runner/stack_cgroup.sh verify cartwright

# `create` is also read-only in the slice layout; `--dry-run` prints the check.
runner/stack_cgroup.sh create cartwright --dry-run
runner/stack_cgroup.sh create cartwright

# Show the SUT slice, generator slice, and their live counters.
runner/stack_cgroup.sh status

# `remove` is a no-op for systemd-managed slices.
runner/stack_cgroup.sh remove cartwright
```

Prove container placement with a host cgroup namespace:

```bash
docker run --rm --cgroup-parent=bench.slice    --cgroupns=host alpine cat /proc/self/cgroup
docker run --rm --cgroup-parent=benchgen.slice --cgroupns=host alpine cat /proc/self/cgroup
```

Legacy `flat`/`nested` cgroupfs layouts (`/sys/fs/cgroup/bench-<platform>`,
`/sys/fs/cgroup/bench-generator`) are still available with
`--layout flat|nested` on hosts that do not use the systemd driver. Override the
slice names with `BENCH_SUT_CGROUP` / `BENCH_GENERATOR_CGROUP`, and the root
with `BENCH_CGROUP_ROOT`.

## 2. Stack orchestration

```bash
# Dry run: prints the compose command without touching Docker.
runner/bench.sh up saleor --profile oob --dry-run

# Deploy exactly one stack (refuses if another bench stack or k6 is running).
runner/bench.sh up saleor --profile oob
runner/bench.sh up saleor --profile tuned --no-build

# Status: running bench projects, k6, cgroup limits, compose services.
runner/bench.sh status
runner/bench.sh status saleor

# Tear down.
runner/bench.sh down saleor
```

`up` acquires `results/.locks/bench.lock`, refuses on any other
`bench-*` Compose project or a running k6 (host process or container),
verifies the slices, then runs `docker compose ... up -d --build` with the
shared Nginx overlay. `prepare_stack_env` exports
`BENCH_CGROUP_PARENT=bench.slice`, so every service and Nginx join `bench.slice`
and proxy `:8080` to the platform app (`backend:8000`, `api:8000`,
`medusa-api:9000`, `app:80`, `web:80`). The app's host port is moved from 8080
to 18080 for Bagisto/WooCommerce so Nginx owns 8080.

## 3. Dataset lifecycle

```bash
runner/bench.sh dataset saleor seed --dry-run
runner/bench.sh dataset saleor seed
runner/bench.sh dataset saleor snapshot
runner/bench.sh dataset saleor reset
```

These call `adapters/<platform>/fixtures/{seed,snapshot,reset}.sh` with the
adapter's environment. Missing fixtures or a missing adapter are `N/A`
(exit code 3), never failures. The stack must already be running.

## 4. Sequential plan

```bash
# Human-readable plan (60 steps: 2 phases x 5 platforms x 2 profiles x 3 reps).
runner/bench.sh plan

# Machine-readable plan for the run driver.
runner/bench.sh plan --json --out results/plan.json

# Print the exact commands per step, including blocked platforms.
runner/bench.sh plan --dry-run
```

`matrix.yaml` `run_order` is expanded in file order (currently `combined_full`
first, `checkout_admin_focus` second); the undecided `tbd` phase is not
expanded. Per-phase ramp settings (`warmup`, `ramp`, `soak`, `cooldown`) come
from `matrix.yaml` `profiles.<name>`. Platform profiles are `oob` and `tuned`
(from `profiles_enabled`). Repetition order is shuffled with a recorded seed
(`--seed`, disable with `--no-randomize`), and every step carries warm-up and
cooldown. Each platform step is `ready` when its adapter exists and `blocked`
(N/A, never failed) when it does not.

`matrix.yaml` is valid YAML as committed (its prose preamble is commented), so
`matrix.repaired_prose` is `false`. The planner still tolerates un-commented
leading prose and reports a repair if one is ever reintroduced.

## 5. Running the sequence

```bash
runner/bench.sh run --plan results/plan.json --dry-run
runner/bench.sh run --plan results/plan.json --k6-script harness/<script>.js

# Validation/smoke: keep the summary even when SLO thresholds are crossed.
BENCH_K6_NO_THRESHOLDS=1 runner/bench.sh run --plan results/plan.json --k6-script harness/<script>.js
```

The driver walks the plan in order, deploys one stack at a time, resets the
dataset, samples resources from `bench.slice` / `benchgen.slice` during the
step, runs k6 in a container pinned to `benchgen.slice`, collects DB/Nginx/k6
evidence, builds the verdict, writes the report, cools down, and tears the
stack down. `--dry-run` prints every command without executing it.

## 6. Evidence collection

```bash
# Initialize results/<run-id>/config.json.
node runner/collect.js init --run-dir results/r1 --platform saleor \
  --profile oob --phase combined_survey --families catalog_reads,cart --duration 300

# Host + cgroup CPU/memory/IO/pressure samples (1s for 5 minutes), or one sample.
node runner/collect.js resources --run-dir results/r1 --platform saleor --duration 300 --interval 1
node runner/collect.js resources --run-dir results/r1 --platform saleor --once

# Per-container docker stats.
node runner/collect.js containers --run-dir results/r1 --platform saleor --once

# DB before/after snapshots (PostgreSQL or MySQL, credentials stay in-container).
node runner/collect.js db --run-dir results/r1 --platform saleor --label before
node runner/collect.js db --run-dir results/r1 --platform saleor --label after

# Bounded Nginx logs + status counts.
node runner/collect.js nginx --run-dir results/r1 --platform saleor

# k6 summary export -> normalized metrics.
node runner/collect.js k6 --run-dir results/r1 --summary results/r1/k6-summary.raw.json

# Canonical invariant counters from adapters/<platform>/invariants.sql.
node runner/collect.js invariants --run-dir results/r1 --platform saleor
```

Every collector accepts `--dry-run`. Numeric N/A is `-1`; the report renders it
as `N/A`. Secrets are never recorded: DB commands run inside the container and
SQL is passed on stdin.

## 7. Verdict and report

```bash
node runner/manifest.js --run-dir results/r1 --platform saleor \
  --profile oob --phase combined_survey --families catalog_reads,cart

node runner/verdict.js build --run-dir results/r1
node runner/verdict.js validate results/r1/verdict.json

# One run, or every run under results/.
node runner/report.js --run-dir results/r1
node runner/report.js --results results --out-dir results/report
```

`verdict.js build` validates against `schemas/verdict.schema.json`; an invalid
verdict is written as `verdict.invalid.json` and exits non-zero. `report.js`
aggregates repetitions as median (min-max) and writes `report.md` plus a
self-contained `report.html` with SVG bar charts and tables for throughput,
p95/p99, errors, orders/min, DB cost per order, and invariants.

## Validation

```bash
shellcheck runner/bench.sh runner/stack_cgroup.sh runner/lib/*.sh
node --test runner/test/*.test.js
```

The runner tooling is Bash + Node, so its unit tests use the built-in
`node:test` runner (planner, collectors, verdict schema, report, adapter
driver). They need no Docker, cgroups, network, or load. Shell scripts are
checked with `shellcheck`, and the driver with `node --check`.

### Adapter driver

k6 cannot load Node adapters, so `bench.sh run` starts
`runner/adapter-driver.js` before each k6 invocation and stops it afterwards.
The driver speaks the harness protocol (`POST /dispatch`, see
`harness/k6/lib/harness.js`) and sets `ADAPTER_DRIVER_URL` for the k6
container. It can also be run by hand:

```bash
ADAPTER_DRIVER_PORT=9090 node runner/adapter-driver.js --platform cartwright
curl -s http://127.0.0.1:9090/healthz
```

Adapter traffic is routed to the Nginx entry point (`BENCH_BASE_URL`, default
`http://127.0.0.1:8080`), never directly to the app port. The driver binds
loopback by default, bounds request/response bodies (1 MiB / 8 MiB), never logs
adapter environment values, and shuts down gracefully on SIGINT/SIGTERM.

## Known blockers / limitations

- `run` without `--dry-run` requires `--k6-script` (or `BENCH_K6_SCRIPT`).
- The k6 container image must already be present locally (`BENCH_K6_IMAGE`);
  the runner never pulls.
- The Nginx overlay defaults to `nginx:1.27.4-alpine`; pin a digest with
  `BENCH_NGINX_IMAGE` and record it in the manifest for a published run.
- The slices are host configuration managed outside this repository; the
  runner can verify them but cannot create or resize them.
