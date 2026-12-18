# commerce-bench

Vendor-neutral capacity and correctness benchmark for e-commerce platforms.

Platforms: Cartwright, Saleor, Medusa, Bagisto, WooCommerce.

## Non-negotiables

1. Every platform stack runs isolated from the generator: **4 vCPU, 4 GiB RAM, no swap** (on this host, the systemd slice `bench.slice`).
2. The load generator runs outside that budget (pinned container in `benchgen.slice`).
3. One platform stack runs at a time. Authoring may be parallel; measurement is sequential.
4. Same dataset, same client, same network path, same think time, same SLO.
5. Two profiles: `oob` (out of box) and `tuned` (equal documented effort).
6. Versions are pinned and published.
7. Capability gaps are `N/A`, never failures.
8. Correctness races are reported separately from throughput.
9. Results include platforms where the winner loses.

## Layout

```
adapters/<platform>/   adapter, compose stack, fixtures, invariants, tuning notes
nginx/                 shared edge proxy config (identical for every stack)
harness/               shared k6 scenario engine and metric contract
runner/                cgroup isolation, sequential orchestration, collectors
schemas/               result and adapter manifests
docs/                  fairness rules, adapter contract, methodology
matrix.yaml            workload families and intensities
dataset.yaml           canonical seed dataset
results/               generated evidence (gitignored)
```

## For adapter authors

Read `docs/FAIRNESS.md` and `docs/ADAPTER-CONTRACT.md` before writing code.
Author only. Do not start the platform stack or send load during phase 1.
