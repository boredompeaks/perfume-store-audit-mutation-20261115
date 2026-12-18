#!/usr/bin/env bash
# stack_cgroup.sh - verify the SUT and generator cgroups.
#
# The SUT parent cgroup enforces the fairness budget for the whole platform
# stack (app, DB, cache, workers, and the shared Nginx edge proxy):
#
#   cpu.max       400000 100000   -> 4 vCPU
#   memory.max    4294967296     -> 4 GiB
#   memory.swap.max 0            -> no swap
#
# The generator gets its own sibling cgroup so k6 never shares the SUT limit
# (2 vCPU / 2 GiB by default).
#
# The default layout is `slice`, matching the pre-created systemd slices used
# by the systemd Docker cgroup driver:
#
#   /sys/fs/cgroup/bench.slice      SUT (all platform services + Nginx)
#   /sys/fs/cgroup/benchgen.slice   load generator (k6 container)
#
# The adapter compose files use `cgroup_parent: ${BENCH_CGROUP_PARENT:-bench-<platform>}`
# and the runner exports BENCH_CGROUP_PARENT=bench.slice. Slices are managed
# outside this repository: `create` only verifies them in this layout and never
# writes to them (no root is needed to read).
#
# `flat` and `nested` remain for a cgroupfs-driver host:
# /sys/fs/cgroup/bench-<platform> or /sys/fs/cgroup/bench/<platform>.
#
# Usage:
#   stack_cgroup.sh create <platform> [--dry-run]
#   stack_cgroup.sh verify <platform>
#   stack_cgroup.sh status [platform]
#   stack_cgroup.sh remove <platform>
#
# Options: --root PATH (default /sys/fs/cgroup), --layout slice|flat|nested,
#          --dry-run, --generator-memory BYTES (default 2147483648).
#
# Requires cgroup v2. The flat/nested layouts also require root (or a writable
# delegated cgroup root) for creation.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=./lib/common.sh
# shellcheck disable=SC1091
. "$SCRIPT_DIR/lib/common.sh"

CGROUP_ROOT="${BENCH_CGROUP_ROOT:-/sys/fs/cgroup}"
LAYOUT="${BENCH_CGROUP_LAYOUT:-slice}"
DRY_RUN=0
GENERATOR_MEMORY="${BENCH_GENERATOR_MEMORY_MAX:-2147483648}"
GENERATOR_CPU_MAX="${BENCH_GENERATOR_CPU_MAX:-200000 100000}"

SUT_CPU_MAX="${BENCH_SUT_CPU_MAX:-400000 100000}"
SUT_MEMORY_MAX="4294967296"
SUT_SWAP_MAX="0"
# Empty means "do not check": the verified benchgen.slice has no swap cap.
GENERATOR_SWAP_MAX="${BENCH_GENERATOR_SWAP_MAX:-}"

usage() {
  sed -n '2,39p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

POSITIONAL=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --root) CGROUP_ROOT="${2:?--root needs a path}"; shift 2 ;;
    --layout) LAYOUT="${2:?--layout needs slice, flat or nested}"; shift 2 ;;
    --generator-memory) GENERATOR_MEMORY="${2:?--generator-memory needs bytes}"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) POSITIONAL+=("$1"); shift ;;
  esac
done

COMMAND="${POSITIONAL[0]:-status}"
PLATFORM="${POSITIONAL[1]:-}"

if [[ "$COMMAND" != "status" ]]; then
  [[ -n "$PLATFORM" ]] || die "usage: stack_cgroup.sh $COMMAND <platform>"
  require_platform "$PLATFORM"
fi

case "$LAYOUT" in
  slice)
    SUT_PATH="$CGROUP_ROOT/${BENCH_SUT_CGROUP:-${BENCH_CGROUP_PARENT:-bench.slice}}"
    GENERATOR_PATH="$CGROUP_ROOT/${BENCH_GENERATOR_CGROUP:-benchgen.slice}"
    ;;
  flat)
    SUT_PATH="$CGROUP_ROOT/bench-$PLATFORM"
    GENERATOR_PATH="$CGROUP_ROOT/bench-generator"
    ;;
  nested)
    SUT_PATH="$CGROUP_ROOT/bench/$PLATFORM"
    GENERATOR_PATH="$CGROUP_ROOT/bench-generator"
    ;;
  *) die "invalid --layout '$LAYOUT' (slice|flat|nested)" ;;
esac

# --------------------------------------------------------------------------
# Safety checks
# --------------------------------------------------------------------------

require_cgroup2() {
  [[ -f "$CGROUP_ROOT/cgroup.controllers" ]] \
    || die "$CGROUP_ROOT is not a cgroup v2 hierarchy (cgroup.controllers missing)"
}

require_write_access() {
  if [[ "$DRY_RUN" == "1" ]]; then
    return 0
  fi
  [[ "$(id -u)" == "0" ]] \
    || die "creating cgroups requires root; re-run with sudo (or use --dry-run)"
  [[ -w "$CGROUP_ROOT" ]] \
    || die "$CGROUP_ROOT is not writable (read-only cgroup mount?)"
}

say() {
  if [[ "$DRY_RUN" == "1" ]]; then
    printf '[dry-run] %s\n' "$*"
  else
    printf '[cgroup] %s\n' "$*"
  fi
}

do_mkdir() {
  local path=$1
  if [[ -d "$path" ]]; then
    return 0
  fi
  say "mkdir $path"
  [[ "$DRY_RUN" == "1" ]] || mkdir -p "$path"
}

# Writes only when the current value differs (idempotent).
set_value() {
  local file=$1 want=$2 current=""
  if [[ -f "$file" ]]; then
    current="$(cat "$file")"
  fi
  if [[ "$current" == "$want" ]]; then
    return 0
  fi
  say "write '$want' -> $file (was '${current:-<missing>}')"
  if [[ "$DRY_RUN" == "0" ]]; then
    [[ -f "$file" ]] || die "cgroup control file missing: $file"
    printf '%s\n' "$want" > "$file"
  fi
}

# Enables controllers in a parent's subtree_control when supported.
enable_controllers() {
  local path=$1
  local available="$path/cgroup.controllers"
  local subtree="$path/cgroup.subtree_control"
  [[ -f "$available" ]] || return 0
  local controllers=() ctrl
  for ctrl in cpu memory pids io; do
    if grep -qw "$ctrl" "$available"; then
      controllers+=("$ctrl")
    fi
  done
  [[ ${#controllers[@]} -gt 0 ]] || return 0
  local enabled
  enabled="$(cat "$subtree" 2>/dev/null || true)"
  for ctrl in "${controllers[@]}"; do
    if [[ " $enabled " != *" $ctrl "* ]]; then
      say "enable controller '$ctrl' in $subtree"
      if [[ "$DRY_RUN" == "0" ]]; then
        if ! printf '+%s\n' "$ctrl" > "$subtree" 2>/dev/null; then
          warn "could not enable '$ctrl' in $subtree (busy parent or no delegation)"
        fi
      fi
    fi
  done
}

write_limits() {
  local path=$1 cpu=$2 mem=$3 swap=$4 label=$5
  set_value "$path/cpu.max" "$cpu"
  set_value "$path/memory.max" "$mem"
  if [[ -f "$path/memory.swap.max" || "$DRY_RUN" == "1" ]]; then
    set_value "$path/memory.swap.max" "$swap"
  else
    warn "$label: memory.swap.max is unavailable; cannot guarantee swap is disabled"
  fi
  # Keep the hierarchy usable for Docker-created child cgroups.
  enable_controllers "$path"
}

verify_one() {
  local path=$1 cpu=$2 mem=$3 swap=$4 label=$5 failures=0 current
  if [[ ! -d "$path" ]]; then
    printf '[verify] %s: MISSING (%s)\n' "$label" "$path"
    return 1
  fi
  current="$(cat "$path/cpu.max" 2>/dev/null || echo '<missing>')"
  if [[ "$current" != "$cpu" ]]; then
    printf '[verify] %s: cpu.max is %s, want %s\n' "$label" "$current" "$cpu"
    failures=$((failures + 1))
  fi
  current="$(cat "$path/memory.max" 2>/dev/null || echo '<missing>')"
  if [[ "$current" != "$mem" ]]; then
    printf '[verify] %s: memory.max is %s, want %s\n' "$label" "$current" "$mem"
    failures=$((failures + 1))
  fi
  if [[ -n "$swap" ]]; then
    if [[ -f "$path/memory.swap.max" ]]; then
      current="$(cat "$path/memory.swap.max")"
      if [[ "$current" != "$swap" ]]; then
        printf '[verify] %s: memory.swap.max is %s, want %s\n' "$label" "$current" "$swap"
        failures=$((failures + 1))
      fi
    else
      printf '[verify] %s: memory.swap.max unavailable\n' "$label"
      failures=$((failures + 1))
    fi
  fi
  if [[ "$failures" == "0" ]]; then
    printf '[verify] %s: OK (cpu.max=%s memory.max=%s%s)\n' \
      "$label" "$cpu" "$mem" "${swap:+ memory.swap.max=$swap}"
  fi
  return "$failures"
}

status_one() {
  local path=$1 label=$2
  if [[ ! -d "$path" ]]; then
    printf '%-16s missing  %s\n' "$label" "$path"
    return 0
  fi
  printf '%-16s %s\n' "$label" "$path"
  printf '  cpu.max          %s\n' "$(cat "$path/cpu.max" 2>/dev/null || echo '?')"
  printf '  memory.max       %s\n' "$(cat "$path/memory.max" 2>/dev/null || echo '?')"
  printf '  memory.swap.max  %s\n' "$(cat "$path/memory.swap.max" 2>/dev/null || echo 'N/A')"
  printf '  memory.current   %s\n' "$(cat "$path/memory.current" 2>/dev/null || echo '?')"
  printf '  pids.current     %s\n' "$(cat "$path/pids.current" 2>/dev/null || echo '?')"
  printf '  processes        %s\n' "$(awk 'END {print NR}' "$path/cgroup.procs" 2>/dev/null || echo '?')"
  if [[ -f "$path/cpu.stat" ]]; then
    printf '  cpu.stat         %s\n' "$(tr '\n' ' ' < "$path/cpu.stat")"
  fi
  if [[ -f "$path/memory.events" ]]; then
    printf '  memory.events    %s\n' "$(tr '\n' ' ' < "$path/memory.events")"
  fi
}

create_cgroups() {
  require_cgroup2
  if [[ "$LAYOUT" == "slice" ]]; then
    # Slices are pre-created and managed by systemd. Never write to them.
    say "slice layout: verify existing $SUT_PATH and $GENERATOR_PATH (no writes)"
    [[ "$DRY_RUN" == "1" ]] || verify_cgroups
    return 0
  fi
  require_write_access
  # Controllers must be delegated from the root (and the intermediate
  # `bench` parent in nested layout) before children can use them.
  enable_controllers "$CGROUP_ROOT"
  if [[ "$LAYOUT" == "nested" ]]; then
    do_mkdir "$CGROUP_ROOT/bench"
    enable_controllers "$CGROUP_ROOT/bench"
  fi
  do_mkdir "$SUT_PATH"
  do_mkdir "$GENERATOR_PATH"
  write_limits "$SUT_PATH" "$SUT_CPU_MAX" "$SUT_MEMORY_MAX" "$SUT_SWAP_MAX" "sut:$PLATFORM"
  write_limits "$GENERATOR_PATH" "$GENERATOR_CPU_MAX" "$GENERATOR_MEMORY" "0" "generator"
  if [[ "$DRY_RUN" == "0" ]]; then
    verify_one "$SUT_PATH" "$SUT_CPU_MAX" "$SUT_MEMORY_MAX" "$SUT_SWAP_MAX" "sut:$PLATFORM"
    verify_one "$GENERATOR_PATH" "$GENERATOR_CPU_MAX" "$GENERATOR_MEMORY" "0" "generator"
  fi
}

verify_cgroups() {
  require_cgroup2
  local failures=0
  verify_one "$SUT_PATH" "$SUT_CPU_MAX" "$SUT_MEMORY_MAX" "$SUT_SWAP_MAX" "sut:$PLATFORM" || failures=$((failures + 1))
  verify_one "$GENERATOR_PATH" "$GENERATOR_CPU_MAX" "$GENERATOR_MEMORY" "$GENERATOR_SWAP_MAX" "generator" || failures=$((failures + 1))
  if [[ "$failures" != "0" ]]; then
    die "$failures cgroup limit check(s) failed"
  fi
}

remove_one() {
  local path=$1 label=$2
  if [[ ! -d "$path" ]]; then
    log "$label already absent"
    return 0
  fi
  local procs children
  procs="$(awk 'END {print NR}' "$path/cgroup.procs" 2>/dev/null || echo 0)"
  if [[ "$procs" != "0" ]]; then
    die "refusing to remove $path: it still contains $procs process(es)"
  fi
  children="$(find "$path" -mindepth 1 -maxdepth 1 -type d 2>/dev/null | wc -l)"
  if [[ "$children" != "0" ]]; then
    die "refusing to remove $path: it still has $children child cgroup(s)"
  fi
  say "rmdir $path"
  [[ "$DRY_RUN" == "1" ]] || rmdir "$path"
}

remove_cgroups() {
  require_cgroup2
  if [[ "$LAYOUT" == "slice" ]]; then
    log "slice layout: systemd slices are managed externally; not removing $SUT_PATH or $GENERATOR_PATH"
    return 0
  fi
  remove_one "$SUT_PATH" "sut:$PLATFORM"
  remove_one "$GENERATOR_PATH" "generator"
}

case "$COMMAND" in
  create) create_cgroups ;;
  verify) verify_cgroups ;;
  status)
    require_cgroup2
    if [[ -n "$PLATFORM" ]]; then
      status_one "$SUT_PATH" "sut:$PLATFORM"
    else
      if [[ "$LAYOUT" == "slice" ]]; then
        printf '%-16s present  cpu.max=%s memory.max=%s swap.max=%s\n' \
          "sut:slice" "$(cat "$SUT_PATH/cpu.max" 2>/dev/null || echo '?')" \
          "$(cat "$SUT_PATH/memory.max" 2>/dev/null || echo '?')" \
          "$(cat "$SUT_PATH/memory.swap.max" 2>/dev/null || echo 'N/A')"
      else
        # shellcheck disable=SC2153 # PLATFORMS is defined in lib/common.sh
        for p in "${PLATFORMS[@]}"; do
          if [[ "$LAYOUT" == "flat" ]]; then path="$CGROUP_ROOT/bench-$p"; else path="$CGROUP_ROOT/bench/$p"; fi
          if [[ -d "$path" ]]; then
            printf '%-16s present  cpu.max=%s memory.max=%s swap.max=%s\n' \
              "sut:$p" "$(cat "$path/cpu.max" 2>/dev/null || echo '?')" \
              "$(cat "$path/memory.max" 2>/dev/null || echo '?')" \
              "$(cat "$path/memory.swap.max" 2>/dev/null || echo 'N/A')"
          else
            printf '%-16s missing  %s\n' "sut:$p" "$path"
          fi
        done
      fi
    fi
    status_one "$GENERATOR_PATH" "generator"
    ;;
  remove) remove_cgroups ;;
  -h|--help|help) usage ;;
  *) die "unknown command '$COMMAND' (create|verify|status|remove)" ;;
esac
