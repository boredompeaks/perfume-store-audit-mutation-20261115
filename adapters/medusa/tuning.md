# Medusa tuning log (oob vs tuned)

The benchmark runs two profiles on the same pinned stack. `oob` is the vendor
default. `tuned` is documented, equal-effort configuration. No profile changes
code, routes, or the workload.

All knobs live in `.env` (see `.env.example`); `compose.yml` interpolates them.
Defaults in `compose.yml` reproduce the vendor defaults, so `oob` needs no
edits.

## oob (out of the box)

| Area | Setting | Value |
|---|---|---|
| PostgreSQL | `shared_buffers` / `work_mem` / `maintenance_work_mem` / `effective_cache_size` / `max_connections` / `synchronous_commit` / `fsync` | 128MB / 4MB / 64MB / 4GB / 100 / on / on (PostgreSQL defaults) |
| Redis | `appendonly` / `maxmemory` / `maxmemory-policy` | no / 0 / noeviction (Redis defaults) |
| Node | `UV_THREADPOOL_SIZE` / `NODE_OPTIONS` | 4 / unset (Node defaults) |
| Medusa | DB pool max | 10 (Medusa default) |

Structural settings shared by both profiles (not tuning):

- `DISABLE_MEDUSA_ADMIN=true`: the Admin dashboard is not part of the measured workload; the Admin API is still served.
- Separate `medusa-api` and `medusa-worker` processes: Medusa's documented production topology, not a performance tweak.
- `pp_system_default` manual payment provider: the fake provider required by the contract (no real gateway).
- Redis-backed cache/event bus/workflow engine/locking: documented production module set.

## tuned

| Area | Setting | oob -> tuned | Reason |
|---|---|---|---|
| PostgreSQL | `shared_buffers` | 128MB -> 512MB | Fits the read-heavy catalog working set in the 1 GiB DB container. |
| PostgreSQL | `effective_cache_size` | 4GB -> 2GB | Honest hint for a 4 GiB total stack instead of the host-RAM default. |
| PostgreSQL | `work_mem` | 4MB -> 8MB | Reduces spill for catalog/admin sorts without risking OOM at 60 connections. |
| PostgreSQL | `maintenance_work_mem` | 64MB -> 128MB | Speeds seed/restore and vacuum; not in the hot path. |
| PostgreSQL | `max_connections` | 100 -> 60 | API pool 20 + worker pool 10 + headroom; avoids oversubscription under 2 vCPU. |
| PostgreSQL | `synchronous_commit` / `fsync` | on/on (unchanged) | Durability parity across platforms; never traded for throughput. |
| Redis | `maxmemory` / policy | 0 / noeviction -> 192mb / allkeys-lru | Cache is disposable; keeps Redis inside its 256 MiB container instead of OOM-killing. |
| Node (API) | `UV_THREADPOOL_SIZE` | 4 -> 8 | More crypto/fs parallelism for auth + catalog mix on 2 vCPU. |
| Node (API) | `NODE_OPTIONS` | unset -> `--max-old-space-size=768` | Keeps V8 heap inside the 1280 MiB API limit. |
| Medusa | `DB_POOL_MAX` | 10 -> 20 | Matches the API's share of the 60 DB connections under open-loop load. |

Tuned environment block (copy into `.env`):

```dotenv
PG_SHARED_BUFFERS=512MB
PG_EFFECTIVE_CACHE_SIZE=2GB
PG_WORK_MEM=8MB
PG_MAINTENANCE_WORK_MEM=128MB
PG_MAX_CONNECTIONS=60
REDIS_MAXMEMORY=192mb
REDIS_MAXMEMORY_POLICY=allkeys-lru
UV_THREADPOOL_SIZE=8
MEDUSA_NODE_OPTIONS=--max-old-space-size=768
DB_POOL_MAX=20
```

## Equal-effort accounting

Both profiles get the same amount of tuning attention: four categories
(database memory, cache, runtime heap/thread pool, connection pool),
each value with a stated reason. The tuning was chosen from vendor
documentation and the fixed 2 vCPU / 4 GiB envelope only. No benchmark result
was used to choose or iterate values, and no Medusa-specific query, index, or
code change is made. Index/query tuning would have to be offered to every
platform equally and is out of scope for this adapter.

## Measurement notes

- Tuned values are applied before seeding, and the stack is recreated between
  profiles (`docker compose down` then `up`), so no setting leaks across runs.
- Durability is on in both profiles (`fsync=on`, `synchronous_commit=on`).
  A host crash invalidates the run; it is repeated.
- Sizing is unchanged between profiles: the parent cgroup stays at 2 vCPU /
  4 GiB / no swap and per-service memory limits stay as in `compose.yml`.
