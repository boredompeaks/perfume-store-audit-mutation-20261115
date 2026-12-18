# Bagisto tuning: `oob` vs `tuned`

Both profiles run the same pinned image, the same Compose file, the same dataset and
the same cgroup budget (2 vCPU / 4 GiB / no swap). Only the values below change.
`tuned` is a documented, bounded effort - not an exhaustive optimisation - so the
comparison stays honest across platforms.

Select a profile with `BENCH_PROFILE` and `BENCH_PHP_INI_DIR` in `.env`
(`./tuning/oob` or `./tuning/tuned`), plus the database/Redis values listed here.

## OOB profile

Vendor defaults, nothing overridden:

- Bagisto production image defaults: nginx + PHP-FPM 8.4, Supervisor queue worker
  (`default,broadcastable`), Laravel scheduler, OPcache as built.
- `QUEUE_CONNECTION`, `CACHE_STORE`, `SESSION_DRIVER`, `RESPONSE_CACHE_DRIVER` as in
  the image's `.env` (database-backed where set; the entrypoint only forces the queue
  connection if the variable is absent).
- MySQL 8.0 defaults (`max-connections=151`, name resolution on) with only the
  benchmark's explicit memory/connection values from `.env`.
- Redis defaults with `--maxmemory 256mb --maxmemory-policy allkeys-lru` (a memory
  guard inside the 4 GiB cgroup, not a performance tweak).
- Elasticsearch off; Bagisto's database search engine.

## Tuned profile

| # | Change | Where | Why |
|---|---|---|---|
| 1 | `opcache.memory_consumption=256`, `interned_strings_buffer=32`, `max_accelerated_files=32531` | `tuning/tuned/bench.ini` | Bagisto is a large Laravel app; defaults thrash the OPcache |
| 2 | `opcache.validate_timestamps=0`, `save_comments=0` | same | no file stat per request; comments are not needed at runtime |
| 3 | `realpath_cache_size=4096K`, `ttl=600` | same | fewer `stat` calls across the package tree |
| 4 | `memory_limit=512M`, `max_execution_time=120` | same | headroom for checkout/admin without changing behaviour |
| 5 | `CACHE_STORE=redis`, `SESSION_DRIVER=redis`, `RESPONSE_CACHE_DRIVER=redis` | `app.environment` | shared, in-memory cache instead of database/file |
| 6 | `QUEUE_CONNECTION=redis` | same | keep order mail/indexing off the request path |
| 7 | `BROADCAST_CONNECTION=log` | same | Reverb is not part of the measured path; avoid a second worker |
| 8 | `MYSQL_INNODB_BUFFER_POOL_SIZE=768M` | `mysql.command` | the catalog (20k products, EAV values) is buffer-pool bound |
| 9 | `MYSQL_INNODB_LOG_BUFFER_SIZE=64M`, `MYSQL_INNODB_FLUSH_LOG_AT_TRX_COMMIT=1` | same | durability parity; no flush reduction is permitted |
| 10 | `MYSQL_TABLE_OPEN_CACHE=4000` | same | many EAV joins |
| 11 | `MYSQL_MAX_CONNECTIONS=300` | same | PHP-FPM + queue + admin sessions under load |
| 12 | `MYSQL_SKIP_NAME_RESOLVE=1` | same | no reverse DNS per connection |

Equal-effort accounting: twelve settings across four layers (PHP, cache/session/queue,
MySQL, Redis-adjacent app config). No schema change, no code change, no extra
hardware, no caching of benchmark-specific responses. The OOB profile gets zero
changes. Every tuned value is visible in Compose or the ini file, and no tuned
feature is enabled that the OOB profile cannot reach by configuration.

## What is deliberately *not* tuned

- No Elasticsearch/Algolia (would change the search implementation, not tune it).
- No full-page-cache activation beyond setting the existing response-cache driver.
- No PHP-FPM worker or nginx worker count changes (these are concurrency decisions,
  not cheap wins, and would need the same treatment on every platform).
- No Bagisto code patches, no custom indexes.

## Reproducing

```bash
cp .env.example .env          # fill passwords / APP_KEY
# oob
BENCH_PROFILE=oob BENCH_PHP_INI_DIR=./tuning/oob docker compose -f compose.yml up -d
# tuned
BENCH_PROFILE=tuned BENCH_PHP_INI_DIR=./tuning/tuned \
  CACHE_STORE=redis SESSION_DRIVER=redis QUEUE_CONNECTION=redis \
  RESPONSE_CACHE_DRIVER=redis BROADCAST_CONNECTION=log \
  MYSQL_INNODB_BUFFER_POOL_SIZE=768M MYSQL_INNODB_LOG_BUFFER_SIZE=64M \
  MYSQL_INNODB_FLUSH_LOG_AT_TRX_COMMIT=1 MYSQL_TABLE_OPEN_CACHE=4000 \
  MYSQL_MAX_CONNECTIONS=300 MYSQL_SKIP_NAME_RESOLVE=1 \
  docker compose -f compose.yml up -d
```

Run `fixtures/seed.sh`, `fixtures/snapshot.sh`, then the workload matrix. Reset
between repetitions.
