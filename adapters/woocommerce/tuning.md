# WooCommerce tuning log

Two profiles, same image, same WordPress 7.2 / WooCommerce 11.4.1, same
dataset, same 2 vCPU / 4 GiB / no-swap parent cgroup.

- **oob** (`compose.yml`): vendor defaults. WordPress, WooCommerce, Apache,
  PHP, MySQL and Redis run as shipped. No persistent object cache, no
  request-scheduler change, no worker.
- **tuned** (`compose.yml` + `compose.tuned.yml`): the six changes below.
  Each is a configuration change, not a code or schema change.

Equal effort means every platform may spend a documented, comparable
amount of tuning work. This package spends it on the six items below; no
custom PHP patches, no modified WooCommerce code, no additional caching
plugin beyond the standard Redis Object Cache drop-in, and no dataset or
schema shortcuts.

| # | Component | oob | tuned | Reason | Effort |
|---|-----------|-----|-------|--------|--------|
| 1 | Redis object cache | plugin installed, drop-in disabled, `maxmemory 0` | drop-in enabled (`wp redis enable`), `maxmemory 256mb`, `allkeys-lru` | WooCommerce rebuilds options, transients and product caches on every request. A persistent object cache removes that repeated work and is the standard production setting. Capped so the cache cannot eat the 4 GiB budget. | 1 |
| 2 | OPcache | image defaults plus `opcache.memory_consumption=128`, 10k files | 256 MB, 20k files, 32 MB interned strings, revalidate 60 s | WooCommerce is a large PHP codebase. More opcache space avoids evictions under load; JIT stays off because it does not help I/O-bound PHP. | 1 |
| 3 | MySQL/InnoDB | MySQL 8.4 defaults (128 MiB buffer pool, 16 MiB log buffer) | 1 GiB buffer pool, 64 MiB log buffer, `O_DIRECT`, `io_capacity=800`, 8k table cache, 200 connections | The working set (10k products + 20k variations + lookup tables) exceeds the default pool. 1 GiB leaves room for PHP/Redis inside 4 GiB. Durability (`flush_log_at_trx_commit=1`) is not relaxed. | 1 |
| 4 | WP-Cron scheduling | request-triggered pseudo-cron (WordPress default) | `DISABLE_WP_CRON=true` plus a dedicated `cron` service running `wp cron event run --due-now` every 60 s | Pseudo-cron makes customer requests pay for scheduled work and creates latency spikes. A worker moves that cost off the request path. | 1 |
| 5 | Apache workers | prefork defaults (256 workers, keep-alive 5 s) | 64 workers, keep-alive 2 s, `MaxConnectionsPerChild=2000` | 256 mod_php workers can exhaust 4 GiB. 64 x ~35 MiB stays conservative while keeping keep-alive cheap. | 1 |
| 6 | PHP memory / realpath | `memory_limit=256M` | `memory_limit=512M`, same realpath cache | WooCommerce admin and large cart operations can exceed 256 MB; 512 MB is a conventional production value and still safe with 64 workers only under real load. | 1 |

## What is deliberately identical

- WordPress 7.2, WooCommerce 11.4.1, PHP 8.3, MySQL 8.4.13, Redis 7.4.12.
- HPOS (custom order tables) is enabled in **both** profiles. It is a data
  model choice, not a performance trick, and is required for the invariant
  queries to be comparable.
- The plugin set: WooCommerce plus Redis Object Cache in both profiles.
- The dataset, product structure, coupons, customers, orders and shipping
  configuration.
- The fake payment gateway and the mail/HTTP suppression mu-plugin.
- `innodb_flush_log_at_trx_commit=1` in both profiles: no durability trade.

## Sizing inside the 4 GiB stack cgroup

| Component | oob budget | tuned budget |
|---|---:|---:|
| MySQL | ~0.5 GiB | ~1.5 GiB |
| Apache + PHP workers | ~1.0 GiB | ~1.5 GiB |
| Redis | ~0.05 GiB | ~0.3 GiB |
| WP-Cron worker | n/a | ~0.1 GiB |
| OS / page cache / headroom | remainder | remainder |

The parent cgroup is the enforcement point (`cgroup_parent:
bench-woocommerce`); no per-service `mem_limit` is set, because per-container
limits would hide which component is pressured.

## Reproducing the profiles

```bash
# oob
docker compose -f compose.yml up -d --build
./fixtures/seed.sh

# tuned
docker compose -f compose.yml -f compose.tuned.yml --profile tuned up -d --build
BENCH_PROFILE=tuned ./fixtures/seed.sh
```

Deploy each profile from a clean database volume (or restore the matching
snapshot). The object-cache drop-in and `DISABLE_WP_CRON` are written by the
seed script, so a snapshot is profile-specific.
