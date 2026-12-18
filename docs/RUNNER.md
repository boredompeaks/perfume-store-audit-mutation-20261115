# Runner: cgroup isolation and sequencing

## Parent slices (verified method)

This host uses Docker's **systemd cgroup driver** (`CgroupDriver=systemd`,
cgroup v2). The enforcement point is two pre-created systemd slices:

| slice | contents | cpu.max | memory.max | memory.swap.max |
|---|---|---|---|---|
| `bench.slice` | every SUT service **and** the shared Nginx | `400000 100000` (4 vCPU) | `4294967296` (4 GiB) | `0` (no swap) |
| `benchgen.slice` | the k6 load generator container | `200000 100000` (2 vCPU) | `2147483648` (2 GiB) | not capped |

The slices are managed outside this repository. The runner never creates,
writes to, or deletes them; `runner/stack_cgroup.sh` only verifies them
(`create` in the slice layout is a read-only verification, `remove` is a no-op).

Every adapter `compose.yml` declares the same parent:

```yaml
cgroup_parent: ${BENCH_CGROUP_PARENT:-bench-<platform>}
```

`runner/lib/compose.sh` exports `BENCH_CGROUP_PARENT=bench.slice` for the SUT
(and `BENCH_GENERATOR_CGROUP=benchgen.slice` for the generator), so all platform
services plus Nginx land in `bench.slice` regardless of platform.

The k6 container is pinned to the generator slice:

```bash
docker run --rm --cgroup-parent benchgen.slice --cgroupns=host --network host ...
```

The generator therefore never shares the SUT budget.

### Verification

```bash
# Read-only check of both slices (slice layout is the default).
runner/stack_cgroup.sh verify cartwright
runner/stack_cgroup.sh status

# Prove placement with a host cgroup namespace.
docker run --rm --cgroup-parent=bench.slice    --cgroupns=host alpine cat /proc/self/cgroup
# -> 0::/bench.slice/docker-<id>.scope
docker run --rm --cgroup-parent=benchgen.slice --cgroupns=host alpine cat /proc/self/cgroup
# -> 0::/benchgen.slice/docker-<id>.scope

# For a running stack, read the host view of any service process:
docker exec bench-cartwright-backend-1 cat /proc/self/cgroup   # namespace-relative
cat /proc/$(docker inspect -f '{{.State.Pid}}' <container>)/cgroup  # host view
```

Legacy `flat`/`nested` cgroupfs layouts remain available with
`--layout flat|nested` for hosts without the systemd driver; they are not used
here.

## Edge proxy

Every stack is fronted by its own Nginx container using the shared
`nginx/nginx.conf` and the same image digest. Nginx sits inside the SUT slice,
so its CPU and memory count against the same 4 vCPU / 4 GiB budget for every
platform. k6 targets Nginx (`:8080`); Nginx proxies to the platform app.
Never tune Nginx per platform or reuse one proxy across stacks.

## Adapter driver

k6 cannot import the Node adapter modules, so real-platform runs talk to
`runner/adapter-driver.js` over HTTP. `bench.sh run` starts one driver per k6
step, exports `ADAPTER_DRIVER_URL` for the generator container, and stops it
afterwards (including on failure or interrupt). The driver:

- loads `adapters/<platform>/adapter.js` (CommonJS or ESM) and dispatches every
  contract operation plus the optional `refresh`/`register`/`forgotPassword`;
- builds the documented harness ctx and points adapter HTTP at the shared Nginx
  edge (`BENCH_BASE_URL`), not the application port;
- returns adapter errors as HTTP 200 `{error:{name,code,status,expected,message}}`
  so expected negatives and capability gaps keep their classification, while
  protocol errors use 4xx and adapter-load failures use 503;
- bounds request and response bodies, binds `127.0.0.1` by default, and never
  logs adapter environment values.

Configuration: `ADAPTER_DRIVER_HOST` (default `127.0.0.1`),
`ADAPTER_DRIVER_PORT` (default `9090`), `ADAPTER_DRIVER_MAX_REQUEST_BYTES`,
`ADAPTER_DRIVER_MAX_RESPONSE_BYTES`, `ADAPTER_DRIVER_BODY_TIMEOUT_MS` and
`ADAPTER_DRIVER_SHUTDOWN_TIMEOUT_MS`.

## Sequencing

1. Deploy one stack only.
2. Seed, snapshot, warm up.
3. Run `oob`, reset, repeat.
4. Run `tuned`, reset, repeat.
5. Tear down or stop the stack before the next platform.
6. Never run two platforms or a platform plus a second generator concurrently.

## Evidence per run

`results/<run-id>/`: manifest (versions, digests, config hashes), k6 summary,
resource samples from `bench.slice` / `benchgen.slice`, DB samples, invariant
results, logs (bounded), and `verdict.json`.
