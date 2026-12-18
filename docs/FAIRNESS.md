# Fairness rules

## Unit under test

- Whole platform stack (app, database, cache, worker, search if any) in one parent cgroup.
- Limits: `cpu.max = 400000 100000` (4 vCPU), `memory.max = 4G`, `memory.swap.max = 0`.
- Use `cgroup_parent` in Compose (or an equivalent systemd slice) so the total is enforced, not just per container.
- The k6 generator runs in a separate cgroup and never shares the SUT limit.

## Environment

- Same host, kernel, container runtime, disk, and network namespace per run.
- k6 targets the stack's Nginx entry point; Nginx proxies to the platform app.
- Same TLS setting, keep-alive setting, and client user agent.
- Same edge proxy: one Nginx container per stack, identical image digest and
  `nginx/nginx.conf`, inside the SUT cgroup. No per-platform proxy tuning.
  Local runs use plain HTTP; Cloudflare is not part of the local benchmark.
- Sequential runs only. Reset the platform from its seed snapshot between runs.
- Warm-up before every measured step. Cooldown after every step.

## Dataset

`dataset.yaml` is authoritative: identical logical counts and cardinalities for products, variants, categories, customers, addresses, coupons, orders, and hot SKUs. Physical schema differences are expected; logical content is not.

## Profiles

- `oob`: vendor defaults, no performance tuning.
- `tuned`: documented per-platform tuning. Every change is listed in `adapters/<platform>/tuning.md` with a reason and an equal-effort accounting.
- **Final teardown policy:** run `tuned` for all five platforms. `oob` is an optional diagnostic and is not part of the headline comparison.

## Durability

Durability is **on and identical for every platform in both profiles**:

- PostgreSQL: `fsync=on`, `synchronous_commit=on`, `full_page_writes=on`.
- MySQL/MariaDB: `innodb_flush_log_at_trx_commit=1`, `sync_binlog=1`.
- Redis is a cache only. Persistence may be disabled only if every platform
  treats it as non-durable cache and no invariant depends on it.

No tuning may trade durability, semantic correctness, authentication, or data
integrity for throughput. A host crash invalidates the run; it is repeated.

## Tuning policy

`tuned` changes must come from the vendor's own documentation plus standard
textbook sizing for the fixed 2 vCPU / 4 GiB envelope. Prohibited: disabling
fsync/durability, disabling validation or auth, patching platform code,
dropping indexes, unsafe JIT or query workarounds, or benchmark-specific
shortcuts. Every platform gets the same tuning categories and documented
effort. `oob` stays at untouched vendor defaults.

## Media

Every platform seeds the same image files, dimensions, and bytes per product.
Media delivery is measured only if every adapter can serve those files.

## Capability parity

`adapters/<platform>/capabilities.json` declares supported operations. Unsupported operations are `N/A`. Do not emulate a missing feature with an unfair workaround; document it.

## Measurement

- Open-loop arrival rates, fixed think time, no closed-loop feedback.
- Same SLO: p95 <= 1000 ms, unexpected error rate < 1%, zero sustained 5xx.
- Knee = highest step meeting the SLO. Failure = first sustained SLO violation.
- Three repetitions, randomized order, median reported with min/max.
- Report throughput, latency, errors, resources, DB cost per completed order, and invariants.

## Correctness races

Independent of throughput. Every platform runs the same logical races where the capability exists:

- stock=1 with N concurrent checkouts: exactly one success, no negative stock;
- single-use coupon: exactly one redemption;
- duplicate payment capture / webhook replay: one effective capture;
- concurrent cart mutations: no lost update or duplicate line;
- hot-SKU mixed checkout: final stock reconciles, deadlocks/retries reported.
