# Cartwright tuning: oob vs tuned

Both profiles run the **same** compose topology, the same pinned versions, the
same parent cgroup (`bench-cartwright`, 2 vCPU / 4 GiB / no swap), the same
dataset, client, think time and SLO. Only the environment values below differ;
`compose.yml` defaults to the `oob` column and reads every override from `.env`.

Durability is identical in both profiles and is never tuned:
`fsync=on`, `synchronous_commit=on`, `full_page_writes=on`.

## oob (out of the box)

`compose.yml` as committed, with vendor defaults:

- Backend: Cartwright's own image command (`scripts/gunicorn-web.sh`) with
  `GUNICORN_WORKERS=3`, `GUNICORN_THREADS=4` (the vendor defaults documented in
  `backend/.env.example`).
- Celery worker: `--concurrency 2`, the prefork default equal to the 2 CPUs the
  cgroup exposes. One beat process.
- PostgreSQL 17: image defaults (`shared_buffers=128MB`, `work_mem=4MB`,
  `maintenance_work_mem=64MB`, `effective_cache_size=4GB`,
  `max_connections=100`, `random_page_cost=4.0`, `checkpoint_timeout=5min`,
  `max_wal_size=1GB`).
- Redis 8: image defaults (RDB save points on, `appendonly no`,
  `maxmemory 0`, `noeviction`).
- No extra application configuration beyond what is needed to run hermetically
  (local email backend, fake payment provider, no TLS redirect).
- `REDIS_URL` is declared on every app service so DRF throttle state is shared
  across gunicorn workers. This is deployment configuration, identical in both
  profiles and not a tuning delta (the vendor's local compose leaves it unset
  on the web service, which makes throttle windows per-process).

## tuned (documented, equal effort)

Set in `.env` before `docker compose up`:

```bash
GUNICORN_WORKERS=2
GUNICORN_THREADS=8
CELERY_CONCURRENCY=4
PG_SHARED_BUFFERS=512MB
PG_EFFECTIVE_CACHE_SIZE=1536MB
PG_WORK_MEM=16MB
PG_MAINTENANCE_WORK_MEM=128MB
PG_MAX_CONNECTIONS=120
PG_RANDOM_PAGE_COST=1.1
PG_CHECKPOINT_TIMEOUT=15min
PG_MAX_WAL_SIZE=2GB
REDIS_SAVE=
REDIS_MAXMEMORY=192mb
REDIS_MAXMEMORY_POLICY=allkeys-lru
```

| # | Change | Reason | Risk / trade-off |
|---:|---|---|---|
| 1 | Gunicorn 3 workers x 4 threads -> 2 x 8 | 2 vCPU: two processes match the cores and 16 threads cover DB/network waits without GIL contention from a third process. | Larger per-process thread pool; each thread can hold one DB connection. |
| 2 | Celery concurrency 2 -> 4 | Outbox drains, reservation expiry and payment sweeps queue behind checkout traffic in mixed runs. | Extra memory inside the 768 MiB worker budget. |
| 3 | `shared_buffers=512MB` | Cartwright's catalogue reads are index-heavy; 128MB is small for 10k products and 5k orders. | Uses half of the 1024 MiB database budget. |
| 4 | `effective_cache_size=1536MB` | Tells the planner the OS page cache is large; better index choices for product/order reads. | Planner hint only; no memory consumed. |
| 5 | `work_mem=16MB` | Sorting and pagination on product/order lists. | Multiplied per sort node; the cgroup cap still bounds it. |
| 6 | `maintenance_work_mem=128MB` | Faster autovacuum and index maintenance after long seed/order runs. | Brief bounded spikes. |
| 7 | `max_connections=120` | 3 web workers x 4 threads, Celery, beat and fixtures fit without connection errors in both profiles. | Each connection costs memory. |
| 8 | `random_page_cost=1.1` | Container storage is SSD/NVMe; 4.0 over-penalizes index scans. | Planner-only; can favour indexes on tiny tables. |
| 9 | `checkpoint_timeout=15min`, `max_wal_size=2GB` | Fewer checkpoints during sustained writes. | Longer crash-recovery window; `synchronous_commit` stays on. |
| 10 | Redis: RDB off, `maxmemory=192MB`, `allkeys-lru` | Redis is a disposable cache/broker here; the durable notification copy is the database outbox. Prevents growth past the 256 MiB budget and RDB forks during a run. | Evictions can raise database reads; measured, not assumed. |

### What is deliberately not changed

- No change to cgroup limits, CPU pinning, host, kernel, network path, TLS,
  keep-alive, client, think time, dataset or SLO.
- No application-code or schema changes.
- No durability trade: `fsync`, `synchronous_commit` and `full_page_writes`
  stay on in both profiles.
- No stock-limit or allocation changes: that would move correctness semantics,
  not performance.

## Equal-effort accounting

Config-only, no code changes:

- 10 settings across 4 services, each documented above.
- One candidate was considered and rejected: PgBouncer in front of PostgreSQL.
  It changes the topology and needs its own cgroup share, so it is not applied.
- Verification budget: one A/B sweep (oob vs tuned) per workload family at the
  knee, three repetitions, same machine. A change that does not improve the
  median knee under the SLO is reverted.

## References

- PostgreSQL 17 resource configuration:
  <https://www.postgresql.org/docs/17/runtime-config-resource.html> and the
  PostgreSQL wiki tuning guide: <https://wiki.postgresql.org/wiki/Tuning_Your_PostgreSQL_Server>.
- Gunicorn design and settings:
  <https://docs.gunicorn.org/en/stable/design.html> and
  <https://docs.gunicorn.org/en/stable/settings.html>.
- Celery worker concurrency:
  <https://docs.celeryq.dev/en/stable/userguide/workers.html>.
- Redis memory optimization:
  <https://redis.io/docs/latest/operate/oss_and_stack/management/optimization/memory-optimization/>.
- Django database notes:
  <https://docs.djangoproject.com/en/6.1/ref/databases/>.

## Measurement caveat

Authoring phase only: none of these changes has been measured yet. The tuned
profile is accepted only if the A/B sweep shows a median knee improvement with
unchanged invariant counters.
