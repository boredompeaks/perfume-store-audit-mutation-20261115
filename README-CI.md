# README-CI.md - CI offload pipeline

`.github/workflows/offload.yml` in this public scratch repo runs
[CartWright](https://github.com/boredompeaks/CartWright) work on GitHub-hosted
runners instead of the owner's host. Because this repo is public, hosted
runner minutes are not capped.

Two modes, both dispatched manually (`workflow_dispatch`):

| mode | what it runs | artifact |
| --- | --- | --- |
| `tests` | `python manage.py test [labels]` on PostgreSQL | `offload-tests-<run_id>` (log) |
| `mutmut` | `tools/parallel_mutmut.py` campaign on PostgreSQL | `offload-mutmut-<run_id>` (`reports/` + log) |
| `verify` | re-applies every survivor of a `mutmut` run and runs the full tax suites on a FRESH database | `offload-verify-<run_id>` (`verdicts.json` + `summary.txt` + log) |

This is capacity, not a merge gate: CartWright's own
`.github/workflows/backend-tests.yml` stays the gate. Mutation survivors are
information to triage, not a red build.

## Dispatch a task

Always pin the CartWright `ref` (a full SHA is safest; branches/tags work too).

PostgreSQL test suite, small label set:

```bash
gh workflow run offload.yml \
  -R boredompeaks/perfume-store-audit-mutation-20261115 \
  -f ref=<CartWright SHA> \
  -f mode=tests \
  -f test_labels="tests.test_money"
```

Full suite (no `test_labels`) with a longer timeout:

```bash
gh workflow run offload.yml \
  -R boredompeaks/perfume-store-audit-mutation-20261115 \
  -f ref=<CartWright SHA> \
  -f mode=tests \
  -f timeout_minutes=360
```

Mutation campaign (diff-scoped; `paths_to_mutate` empty means "every changed
prod `.py` between `base_ref` and the ref"):

```bash
gh workflow run offload.yml \
  -R boredompeaks/perfume-store-audit-mutation-20261115 \
  -f ref=<CartWright SHA> \
  -f mode=mutmut \
  -f base_ref=origin/main \
  -f paths_to_mutate=orders/state.py,common/permissions.py \
  -f runner_labels="orders.tests_state_vocabulary" \
  -f shards=4 \
  -f timeout_minutes=240
```

Verify mode (fresh-database survivor verdicts; needs the mutmut run id):

```bash
gh workflow run offload.yml \
  -R boredompeaks/perfume-store-audit-mutation-20261115 \
  -f ref=<CartWright SHA> \
  -f mode=verify \
  -f mutants_run_id=<offload mutmut run id>
```

Inputs (all optional except `ref` and `mode`):

- `ref` - CartWright ref to check out (required).
- `mode` - `tests` (default) or `mutmut`.
- `paths_to_mutate` - comma-separated paths relative to `backend/`. Empty =
  derived from `git diff --name-only base_ref...ref`, filtered to backend
  non-test `.py`.
- `runner_labels` - Django test labels for the mutation runner
  (space-separated). Default `tax orders.tests_tax` (the tax suites). Those
  labels only exist on refs that contain the tax app (e.g.
  `agent/feat/tax-engine`); pass labels that exist on your ref otherwise.
- `shards` - mutation worker shards (default `4`; `auto` is also accepted by
  the harness).
- `base_ref` - diff base for mutation scope (default `origin/main`).
- `test_labels` - Django test labels for `tests` mode (empty = full suite).
- `mutants_run_id` - `verify` mode: the offload mutmut run whose artifact holds the campaign report.
- `timeout_minutes` - job timeout (default `240`; see the 6h limit below).

## Watch and download artifacts

```bash
gh run list -R boredompeaks/perfume-store-audit-mutation-20261115 --workflow offload.yml
gh run watch <run-id> -R boredompeaks/perfume-store-audit-mutation-20261115
gh run view <run-id> -R boredompeaks/perfume-store-audit-mutation-20261115

# tests log
gh run download <run-id> -R boredompeaks/perfume-store-audit-mutation-20261115 \
  -n offload-tests-<run-id> -D /tmp/offload-<run-id>

# mutation report (summary.*, mutants*.json, mutmut.log, ...)
gh run download <run-id> -R boredompeaks/perfume-store-audit-mutation-20261115 \
  -n offload-mutmut-<run-id> -D /tmp/offload-<run-id>
```

Artifacts are kept 14 days. Logs are also visible in the run page while the
run exists.

## Smoke evidence (2026-12-18)

Both modes were dispatched for real and their artifacts downloaded:

- `tests` - run [50222907372](https://github.com/boredompeaks/perfume-store-audit-mutation-20261115/actions/runs/50222907372)
  on CartWright `c36a5242` (main) with `test_labels=tests.test_money`:
  conclusion **success**, 26 tests passed, artifact
  `offload-tests-50222907372`. Job time 1m2s.
- `mutmut` - run [50223139596](https://github.com/boredompeaks/perfume-store-audit-mutation-20261115/actions/runs/50223139596)
  on CartWright `e3b1a8ef` with `base_ref=ef0658a2`, `paths_to_mutate=orders/state.py`,
  `runner_labels=orders.tests_refund_fsm`, `shards=1`: conclusion **success**,
  17 mutants (13 killed, 4 survived), scope verification `out_of_scope=0`,
  artifact `offload-mutmut-50223139596`. Job time 2m29s (harness wall 59.5s).

## Expected runtimes

- `tests` with a few labels: a few minutes (image pull + `pip install
  requirements.lock` dominate); measured 1m2s for one module.
- `tests` full suite: roughly the same order as CartWright's own PostgreSQL
  job (tens of minutes); use `timeout_minutes=360`.
- `mutmut`: baseline test run + one pytest run per mutant, divided by
  `shards`. A tiny diff-scoped run is minutes; a wide campaign can take hours.
  Keep the scope small (`--diff` + `paths_to_mutate`) unless you have the 6h
  budget.
- `verify`: one pytest run per survivor (full tax test files), so roughly
  `survivors x 10s`; a few hundred survivors is tens of minutes.

## The 6 hour limit

GitHub-hosted runners cap a job at **6 hours** (360 minutes). `timeout_minutes`
defaults to 240 and cannot buy more than 360 on hosted runners: a campaign that
needs longer must be split into several dispatches (different paths or SHAs) or
moved to a self-hosted runner. The PostgreSQL suite and the mutation harness
also have their own limits; a timed-out run still uploads whatever log/report
it produced.

## Isolation guarantees

Every invocation is independent:

- **own SHA** - CartWright is checked out fresh at the requested `ref` into
  `src/`; nothing is reused from an earlier run.
- **own workspace** - a fresh runner VM per run; no shared checkout or build
  dir.
- **own database** - PostgreSQL runs as a per-run service with database
  `ci_<run_id>`; the mutation harness additionally creates and drops its own
  `mutp_*` database. Two concurrent dispatches never share a database.
- **concurrency** - the group is `offload-<ref>-<mode>`: re-dispatching the
  same target cancels the older run; a different ref or mode is never
  cancelled.

## What cannot run here

- **commerce-bench** - not part of CartWright and not provisioned on a hosted
  runner.
- **local dumps / backups** - database dumps or fixtures that live on the
  owner's host are not available; only public repository content is.
- **cgroup / resource measurement** - hosted runners are unprivileged VMs
  without the cgroup control (or stable hardware) needed for meaningful
  memory/CPU measurement; the harness's shard budget is a scheduling hint, not
  a measurement.
- anything needing live secrets, the deployed environment, or private repos -
  the run has `contents: read` on this repo only.

## Notes

- `tools/parallel_mutmut.py` is a byte-identical copy of the sanctioned
  harness (`sha256 0a9ba54d...50d7`).
- The mutation harness sandboxes `backend/` only, so the workflow stages the
  repo `VERSION` file at `backend/VERSION` before running (settings resolves
  the same file in the Docker image layout).
- The PostgreSQL service, environment variables, Python setup and
  `requirements.lock` install are copied from CartWright's
  `backend-tests.yml`; the mutation tooling (`mutmut==3.10.0`, `pytest`,
  `pytest-django`) and `postgresql-client` (for `createdb`/`dropdb`) are added
  only for `mutmut` mode.
