# Saleor tuning: oob vs tuned

Both profiles run the **same** compose topology, the same pinned image
versions, the same parent cgroup (`bench-saleor`, 2 vCPU / 4 GiB / no swap),
the same dataset, client, think time and SLO. Only the settings below differ.

## oob (out of the box)

`compose.yml` as committed:

- `ghcr.io/saleor/saleor:3.23.55` with the image's default command:
  `uvicorn saleor.asgi:application --workers=2 ...` (vendor default).
- PostgreSQL 15.20 with image defaults (`shared_buffers=128MB`, `work_mem=4MB`,
  `max_connections=100`, default WAL/checkpoint settings).
- Redis 7.4.12 with image defaults (RDB snapshots on, no `maxmemory`).
- Celery worker concurrency 2, one scheduler.
- No extra application configuration beyond what is needed to run hermetically
  (`EMAIL_URL=console://`, telemetry off, benchmark DB/channel settings).

## tuned (documented, equal effort)

Applied through a local override file (`compose.tuned.yml`) that is layered on
top of `compose.yml`: `docker compose -f compose.yml -f compose.tuned.yml`.
The runner adds that overlay only for `--profile tuned`
(`runner/lib/compose.sh`), and `runner/manifest.js` records the applied overlay
and its settings, so an oob run provably keeps the vendor defaults.

```yaml
services:
  api:
    command:
      - uvicorn
      - saleor.asgi:application
      - --host=0.0.0.0
      - --port=8000
      - --workers=4
      - --lifespan=auto
      - --ws=none
      - --no-server-header
      - --no-access-log
      - --timeout-keep-alive=35
      - --timeout-graceful-shutdown=30
      - --limit-max-requests=10000

  worker:
    command:
      - celery
      - --app
      - saleor.celeryconf:app
      - worker
      - -E
      - --loglevel=info
      - --concurrency
      - "4"

  db:
    command:
      - postgres
      - -c
      - shared_buffers=512MB
      - -c
      - effective_cache_size=1536MB
      - -c
      - work_mem=16MB
      - -c
      - maintenance_work_mem=128MB
      - -c
      - max_connections=120
      - -c
      - random_page_cost=1.1
      - -c
      - checkpoint_timeout=15min
      - -c
      - max_wal_size=2GB

  redis:
    command:
      - redis-server
      - --save
      - ""
      - --appendonly
      - "no"
      - --maxmemory
      - 192mb
      - --maxmemory-policy
      - allkeys-lru
```

| # | Change | Reason | Risk / trade-off |
|---:|---|---|---|
| 1 | API workers 2 -> 4 | GraphQL requests are I/O-bound on PostgreSQL; 2 vCPU can keep 4 workers busy while waiting. | More context switching and per-worker memory (re-check OOM against the 1408 MiB api budget). |
| 2 | Celery concurrency 2 -> 4 | Password-reset/email and thumbnail tasks queue behind checkout events during mixed runs. | Small extra memory in the 768 MiB worker budget. |
| 3 | `shared_buffers=512MB` | Saleor's catalog reads are index-heavy; the default 128MB is small for a 10k-product dataset. | Uses 512MB of the 1024 MiB database budget. |
| 4 | `effective_cache_size=1536MB` | Tells the planner the OS page cache is large; better index choices on product/order reads. | Planner hint only, no memory consumed. |
| 5 | `work_mem=16MB` | Sorting/pagination on `products` and `orders` lists. | Multiplied per sort node; cap remains inside the cgroup. |
| 6 | `maintenance_work_mem=128MB` | Faster autovacuum/index maintenance during long seed/order runs. | Brief memory spikes; bounded. |
| 7 | `max_connections=120` | 4 API workers + 4 Celery + scheduler + fixtures fit without connection errors. | Each connection costs memory; 120 is still conservative. |
| 8 | `random_page_cost=1.1` | Container storage is SSD/NVMe; the default 4.0 over-penalizes index scans. | Planner-only; can prefer indexes on tiny tables. |
| 9 | `checkpoint_timeout=15min`, `max_wal_size=2GB` | Fewer checkpoints during sustained order writes. | Larger crash-recovery window; `synchronous_commit` remains on, so durability is not traded. |
| 10 | Redis: persistence off, `maxmemory=192MB`, `allkeys-lru` | Redis is a disposable cache in this stack; prevents it from growing past its 256 MiB budget or doing RDB forks during a run. | Cache evictions can raise database reads; measured, not assumed. |

### What is deliberately not changed

- No change to cgroup limits, CPU pinning, host, kernel, network path, TLS,
  keep-alive, client, think time, dataset, or SLO.
- No application-code changes and no schema changes.
- No disabling of durability (`synchronous_commit` stays on).
- No raising of stock limits or changing allocation strategy: that would change
  the correctness semantics rather than the performance configuration.

## Equal-effort accounting

This is a config-only tuning effort, no code changes:

- 10 settings across 4 services, each one documented above.
- One candidate was considered and rejected: adding PgBouncer between the API
  and PostgreSQL. It changes the topology and would need its own cgroup share,
  so it is not applied. (A platform with a built-in pooler may use it; Saleor's
  connection handling is per-process.)
- Verification budget: one A/B sweep (oob vs tuned) per workload family at the
  knee, three repetitions, same machine. Any change that does not improve the
  median knee under the SLO is reverted rather than kept.

## Measurement caveat

Authoring phase only: none of these changes has been measured yet. The tuned
profile must be accepted only if the A/B sweep shows a median knee improvement
with invariant counters unchanged. Rows 1 and 10 are the most likely to matter;
rows 3-9 mostly protect latency tails under mixed write load.
