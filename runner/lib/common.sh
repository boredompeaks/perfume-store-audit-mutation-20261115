# shellcheck shell=bash
# Shared helpers for commerce-bench runner shell tooling.
#
# Never prints adapter environment values: secrets are sourced with `set -a`
# and passed to child processes through the environment only.
#
# Source from a script:
#   . "$(dirname "$0")/lib/common.sh"

if [[ -n "${BENCH_COMMON_LOADED:-}" ]]; then
  return 0
fi
BENCH_COMMON_LOADED=1

_COMMON_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUNNER_DIR="$(cd "$_COMMON_DIR/.." && pwd)"
REPO_ROOT="$(cd "$RUNNER_DIR/.." && pwd)"
RESULTS_DIR="${BENCH_RESULTS_DIR:-$REPO_ROOT/results}"
# Used by bench.sh (sourced); shellcheck sees this file alone.
# shellcheck disable=SC2034
STATE_DIR="$RESULTS_DIR/.state"
LOCK_DIR="$RESULTS_DIR/.locks"
PLATFORMS=(cartwright saleor medusa bagisto woocommerce)
EXIT_NA=3

log()  { printf '[bench] %s\n' "$*" >&2; }
warn() { printf '[bench] WARN: %s\n' "$*" >&2; }
die()  { printf '[bench] ERROR: %s\n' "$*" >&2; exit "${BENCH_EXIT_CODE:-1}"; }
na()   { printf '[bench] N/A: %s\n' "$*" >&2; exit "$EXIT_NA"; }

platform_known() {
  local platform=$1 candidate
  for candidate in "${PLATFORMS[@]}"; do
    [[ "$candidate" == "$platform" ]] && return 0
  done
  return 1
}

require_platform() {
  local platform=$1
  platform_known "$platform" || die "unknown platform '$platform' (expected: ${PLATFORMS[*]})"
}

adapter_dir() {
  printf '%s/adapters/%s' "$REPO_ROOT" "$1"
}

platform_adapter_present() {
  local dir
  dir="$(adapter_dir "$1")"
  [[ -d "$dir" && -f "$dir/compose.yml" ]]
}

require_adapter() {
  local platform=$1
  require_platform "$platform"
  if ! platform_adapter_present "$platform"; then
    na "no adapter for '$platform' (adapters/$platform is absent); this platform is not runnable"
  fi
}

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "required command not found: $1"
}

# Loads adapters/<platform>/.env without echoing values.
load_adapter_env() {
  local platform=$1 env_file
  env_file="$(adapter_dir "$platform")/.env"
  if [[ -f "$env_file" ]]; then
    log "loading environment from adapters/$platform/.env (values not printed)"
    set -a
    # shellcheck disable=SC1090
    . "$env_file"
    set +a
  else
    warn "adapters/$platform/.env not found; relying on exported environment"
  fi
}

acquire_lock() {
  mkdir -p "$LOCK_DIR"
  exec 9>"$LOCK_DIR/bench.lock"
  flock -n 9 || die "another bench operation is running (lock: $LOCK_DIR/bench.lock)"
}

running_bench_projects() {
  command -v docker >/dev/null 2>&1 || return 0
  docker ps --format '{{.Label "com.docker.compose.project"}}' 2>/dev/null \
    | awk 'NF && /^bench-/ {print}' \
    | sort -u
}

running_k6() {
  pgrep -x k6 >/dev/null 2>&1 && return 0
  pgrep -f 'k6 run' >/dev/null 2>&1 && return 0
  # The generator runs in a pinned container (benchgen.slice) in the slice
  # layout, so a host pgrep is not enough.
  if command -v docker >/dev/null 2>&1; then
    docker ps --format '{{.Names}}' 2>/dev/null | grep -qE '^bench-k6(-|$)' && return 0
  fi
  return 1
}

# Refuses when any other bench stack or any k6 process is active.
assert_exclusive() {
  local platform=$1 project="bench-$1" proj root p procs
  if running_k6; then
    die "refusing: a k6 load generator is already running (one generator only)"
  fi
  while IFS= read -r proj; do
    [[ -z "$proj" ]] && continue
    if [[ "$proj" != "$project" ]]; then
      die "refusing: another bench stack is running ($proj); one platform stack at a time"
    fi
  done < <(running_bench_projects)

  # Also catch non-Docker processes left in another platform's cgroup. In the
  # systemd slice layout there is one shared SUT slice, so there is no
  # per-platform path to inspect; the Docker project check above covers it.
  if [[ "${BENCH_CGROUP_LAYOUT:-slice}" != "slice" ]]; then
    root="${BENCH_CGROUP_ROOT:-/sys/fs/cgroup}"
    for p in "${PLATFORMS[@]}"; do
      [[ "$p" == "$platform" ]] && continue
      procs="$root/bench-$p/cgroup.procs"
      if [[ -s "$procs" ]]; then
        die "refusing: cgroup bench-$p still contains processes; stop that stack first"
      fi
    done
  fi
}

# For teardown: a generator must not be active, but another idle stack is fine.
assert_no_load() {
  if running_k6; then
    die "refusing: a k6 load generator is running"
  fi
}

utc_now() {
  date -u '+%Y-%m-%dT%H:%M:%SZ'
}

run_id() {
  local platform=$1 profile=$2 phase=$3
  printf '%s__%s__%s__%s__%s' \
    "$(date -u '+%Y%m%dT%H%M%SZ')" "$phase" "$platform" "$profile" "$$"
}
