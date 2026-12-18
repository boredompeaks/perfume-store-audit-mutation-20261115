#!/usr/bin/env bash
# bench.sh - sequential stack orchestration and tooling entry point.
#
# One platform stack at a time, always behind the shared Nginx overlay and
# inside the SUT parent cgroup. Refuses to deploy while another bench stack
# or a k6 process is running.
#
# Usage:
#   bench.sh up <platform> [--profile oob|tuned] [--no-build] [--dry-run]
#   bench.sh down <platform> [--dry-run]
#   bench.sh status [platform]
#   bench.sh dataset <platform> <seed|snapshot|reset> [--dry-run]
#   bench.sh plan [plan.js options]
#   bench.sh run --plan FILE [--k6-script FILE] [--dry-run]
#   bench.sh collect <collect.js subcommand...>
#   bench.sh manifest <manifest.js options...>
#   bench.sh verdict <verdict.js subcommand...>
#   bench.sh report <report.js options...>
#
# Nothing here is executed by the authoring task: this is tooling only.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=./lib/common.sh
# shellcheck disable=SC1091
. "$SCRIPT_DIR/lib/common.sh"
# shellcheck source=./lib/compose.sh
# shellcheck disable=SC1091
. "$SCRIPT_DIR/lib/compose.sh"

STATE_FILE="$STATE_DIR/current.env"

usage() {
  sed -n '2,22p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

write_state() {
  local platform=$1 profile=$2
  mkdir -p "$STATE_DIR"
  {
    printf 'platform=%s\n' "$platform"
    printf 'profile=%s\n' "$profile"
    printf 'project=bench-%s\n' "$platform"
    printf 'started_at=%s\n' "$(utc_now)"
  } > "$STATE_FILE"
}

read_state() {
  STATE_PLATFORM=""
  STATE_PROFILE=""
  if [[ -f "$STATE_FILE" ]]; then
    # shellcheck disable=SC1090
    . "$STATE_FILE"
    STATE_PLATFORM="${platform:-}"
    STATE_PROFILE="${profile:-}"
  fi
}

clear_state_if() {
  local platform=$1
  read_state
  if [[ "$STATE_PLATFORM" == "$platform" ]]; then
    rm -f "$STATE_FILE"
  fi
}

parse_common_flags() {
  PROFILE="oob"
  DRY_RUN=0
  NO_BUILD=0
  local args=()
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --profile) PROFILE="${2:?--profile needs oob or tuned}"; shift 2 ;;
      --no-build) NO_BUILD=1; shift ;;
      --dry-run) DRY_RUN=1; shift ;;
      *) args+=("$1"); shift ;;
    esac
  done
  case "$PROFILE" in oob|tuned) ;; *) die "invalid profile '$PROFILE' (oob|tuned)" ;; esac
  set -- "${args[@]}"
  if [[ $# -gt 0 ]]; then
    PLATFORM="$1"; shift
  fi
}

# --------------------------------------------------------------------------
# up / down / status
# --------------------------------------------------------------------------

cmd_up() {
  parse_common_flags "$@"
  [[ -n "${PLATFORM:-}" ]] || die "usage: bench.sh up <platform> [--profile oob|tuned]"
  require_adapter "$PLATFORM"
  load_adapter_env "$PLATFORM"
  prepare_stack_env "$PLATFORM" "$PROFILE"
  build_compose_cmd "$PLATFORM" "$PROFILE"

  if [[ "$DRY_RUN" == "1" ]]; then
    local dry_build=(--build)
    [[ "$NO_BUILD" == "1" ]] && dry_build=()
    printf '[dry-run] %s\n' "$SCRIPT_DIR/stack_cgroup.sh create $PLATFORM"
    printf '[dry-run] %s\n' "$(compose_string up -d "${dry_build[@]}")"
    printf '[dry-run] %s\n' "$(compose_string restart nginx)"
    printf '[dry-run] wait for healthy services (bench-%s)\n' "$PLATFORM"
    return 0
  fi

  acquire_lock
  assert_exclusive "$PLATFORM"
  require_cmd docker
  require_cmd jq
  "$SCRIPT_DIR/stack_cgroup.sh" create "$PLATFORM"

  local build_flag=(--build)
  [[ "$NO_BUILD" == "1" ]] && build_flag=()
  log "deploying bench-$PLATFORM ($PROFILE profile) with the shared Nginx overlay"
  compose up -d "${build_flag[@]}"
  # App services may have been recreated with new container addresses; the
  # shared proxy resolves its upstream once at startup, so restart it or it
  # keeps proxying to a stale IP (502s that still look "healthy" to Nginx).
  compose restart nginx >/dev/null
  wait_for_healthy "$PLATFORM"
  write_state "$PLATFORM" "$PROFILE"
  log "bench-$PLATFORM is up (k6 target: http://127.0.0.1:${BENCH_NGINX_PORT:-8080})"
}

cmd_down() {
  parse_common_flags "$@"
  [[ -n "${PLATFORM:-}" ]] || die "usage: bench.sh down <platform>"
  require_platform "$PLATFORM"
  if platform_adapter_present "$PLATFORM"; then
    load_adapter_env "$PLATFORM"
    prepare_stack_env "$PLATFORM" "$PROFILE"
    build_compose_cmd "$PLATFORM" "$PROFILE"
  fi

  if [[ "$DRY_RUN" == "1" ]]; then
    printf '[dry-run] docker compose ... down --remove-orphans (bench-%s)\n' "$PLATFORM"
    printf '[dry-run] %s\n' "$SCRIPT_DIR/stack_cgroup.sh remove $PLATFORM"
    return 0
  fi

  acquire_lock
  assert_no_load
  require_cmd docker
  if platform_adapter_present "$PLATFORM"; then
    compose down --remove-orphans
  else
    warn "no adapter for $PLATFORM; nothing to stop"
  fi
  "$SCRIPT_DIR/stack_cgroup.sh" remove "$PLATFORM" || warn "cgroup not removed (still in use?)"
  clear_state_if "$PLATFORM"
  log "bench-$PLATFORM is down"
}

cmd_status() {
  local platform="${1:-}"
  printf '== running bench stacks ==\n'
  local projects
  projects="$(running_bench_projects || true)"
  if [[ -z "$projects" ]]; then
    printf 'none\n'
  else
    printf '%s\n' "$projects"
  fi
  printf '\n== k6 generator ==\n'
  if running_k6; then
    pgrep -a -x k6 || true
  else
    printf 'not running\n'
  fi

  if [[ -z "$platform" ]]; then
    read_state
    platform="$STATE_PLATFORM"
    if [[ -n "$platform" ]]; then
      printf '\n== current state ==\n'
      printf 'platform=%s profile=%s\n' "$STATE_PLATFORM" "$STATE_PROFILE"
    fi
  fi
  [[ -n "$platform" ]] || return 0

  printf '\n== cgroup: %s ==\n' "${BENCH_SUT_CGROUP:-${BENCH_CGROUP_PARENT:-bench.slice}}"
  "$SCRIPT_DIR/stack_cgroup.sh" status "$platform" || true

  if platform_adapter_present "$platform"; then
    printf '\n== compose: bench-%s ==\n' "$platform"
    if [[ -f "$(adapter_dir "$platform")/.env" ]]; then
      load_adapter_env "$platform"
    fi
    prepare_stack_env "$platform" "${BENCH_PROFILE:-oob}"
    build_compose_cmd "$platform" "${BENCH_PROFILE:-oob}"
    compose ps || warn "could not read compose status (missing .env values?)"
  else
    printf '\n== compose: bench-%s ==\nno adapter\n' "$platform"
  fi
}

# --------------------------------------------------------------------------
# dataset lifecycle
# --------------------------------------------------------------------------

cmd_dataset() {
  local platform="" action="" dry=0
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --dry-run) dry=1; shift ;;
      *) if [[ -z "$platform" ]]; then platform=$1
         elif [[ -z "$action" ]]; then action=$1
         else die "unexpected argument: $1"; fi
         shift ;;
    esac
  done
  [[ -n "$platform" && -n "$action" ]] || die "usage: bench.sh dataset <platform> <seed|snapshot|reset>"
  case "$action" in seed|snapshot|reset) ;; *) die "invalid dataset action '$action'" ;; esac
  require_adapter "$platform"
  local script
  script="$(adapter_dir "$platform")/fixtures/$action.sh"
  [[ -f "$script" ]] || na "adapters/$platform/fixtures/$action.sh is not implemented"

  load_adapter_env "$platform"
  # Fixture scripts run compose directly, so they need the same cgroup parent
  # (bench.slice) that `up` used; otherwise the compose default is not a slice.
  prepare_stack_env "$platform" "${BENCH_PROFILE:-oob}"
  if [[ "$dry" == "1" ]]; then
    printf '[dry-run] (cd adapters/%s && bash fixtures/%s.sh)\n' "$platform" "$action"
    return 0
  fi
  acquire_lock
  assert_exclusive "$platform"
  compose_project_running "$platform" || die "bench-$platform is not running; run: bench.sh up $platform"
  log "dataset $action for $platform"
  ( cd "$(adapter_dir "$platform")" && bash "fixtures/$action.sh" )
  if [[ "$action" == "reset" ]]; then
    # reset stops and starts backend/worker/beat, and Docker can hand the
    # restarted containers a new address. The shared proxy resolves its
    # upstream once at startup, so refresh it or every request in the measured
    # window is a 502 against the stale IP.
    build_compose_cmd "$platform" "${BENCH_PROFILE:-oob}"
    compose restart nginx >/dev/null || warn "could not restart nginx after reset"
    # The application also takes time to accept requests after the restart;
    # starting the measured window before it is healthy produces a burst of
    # 502s that are startup noise, not benchmark results.
    wait_for_healthy "$platform"
  fi
}

# --------------------------------------------------------------------------
# run driver
# --------------------------------------------------------------------------

run_cmd() {
  if [[ "${RUN_DRY_RUN:-0}" == "1" ]]; then
    printf '[dry-run]'
    printf ' %q' "$@"
    printf '\n'
  else
    "$@"
  fi
}

# --------------------------------------------------------------------------
# adapter driver (runner/adapter-driver.js)
# --------------------------------------------------------------------------
# k6 cannot load Node adapters, so real-platform runs go through a small local
# HTTP service. bench.sh starts it before k6 and stops it afterwards; the URL is
# forwarded to the k6 container (K6_FORWARD_ENV), never a /tmp script.
DRIVER_HOST="${ADAPTER_DRIVER_HOST:-127.0.0.1}"
DRIVER_PORT="${ADAPTER_DRIVER_PORT:-9090}"
DRIVER_PID=""

driver_url() {
  printf 'http://%s:%s/dispatch' "$DRIVER_HOST" "$DRIVER_PORT"
}

start_adapter_driver() {
  local platform=$1
  if [[ "$platform" == "mock" ]]; then
    unset ADAPTER_DRIVER_URL
    return 0
  fi
  stop_adapter_driver
  if [[ "${RUN_DRY_RUN:-0}" == "1" ]]; then
    printf '[dry-run] node runner/adapter-driver.js --platform %q --host %q --port %q &\n' \
      "$platform" "$DRIVER_HOST" "$DRIVER_PORT"
    ADAPTER_DRIVER_URL="$(driver_url)"
    export ADAPTER_DRIVER_URL
    return 0
  fi
  load_adapter_env "$platform"
  ADAPTER_DRIVER_PLATFORM="$platform" \
  ADAPTER_DRIVER_HOST="$DRIVER_HOST" \
  ADAPTER_DRIVER_PORT="$DRIVER_PORT" \
  BENCH_BASE_URL="${BENCH_BASE_URL:-http://127.0.0.1:${BENCH_NGINX_PORT:-8080}}" \
    node "$SCRIPT_DIR/adapter-driver.js" &
  DRIVER_PID=$!
  ADAPTER_DRIVER_URL="$(driver_url)"
  export ADAPTER_DRIVER_URL
  local _
  for _ in $(seq 1 100); do
    if (exec 3<>"/dev/tcp/$DRIVER_HOST/$DRIVER_PORT") 2>/dev/null; then
      return 0
    fi
    kill -0 "$DRIVER_PID" 2>/dev/null || die "adapter driver exited during startup (port $DRIVER_PORT in use?)"
    sleep 0.1
  done
  stop_adapter_driver
  die "adapter driver did not start on $DRIVER_HOST:$DRIVER_PORT"
}

stop_adapter_driver() {
  if [[ -n "${DRIVER_PID:-}" ]]; then
    if [[ "${RUN_DRY_RUN:-0}" == "1" ]]; then
      printf '[dry-run] stop adapter driver (pid %s)\n' "$DRIVER_PID"
    else
      kill -TERM "$DRIVER_PID" 2>/dev/null || true
      local _
      for _ in $(seq 1 100); do
        kill -0 "$DRIVER_PID" 2>/dev/null || break
        sleep 0.1
      done
      kill -KILL "$DRIVER_PID" 2>/dev/null || true
      wait "$DRIVER_PID" 2>/dev/null || true
    fi
    DRIVER_PID=""
  fi
  unset ADAPTER_DRIVER_URL
}

# k6 runs in a pinned container, not on the host, so the generator can be
# placed in benchgen.slice with --cgroup-parent. Only non-secret BENCH_*
# variables are forwarded; adapter credentials stay in the host shell.
K6_FORWARD_ENV=(
  PLATFORM
  BENCH_BASE_URL BENCH_TARGET_URL BENCH_PROFILE BENCH_DEPLOY_PROFILE
  BENCH_PHASE BENCH_FAMILY BENCH_FAMILIES BENCH_RUN_ID BENCH_SEED
  BENCH_RAMP_FROM BENCH_RAMP_TO BENCH_RAMP_DURATION BENCH_RAMP_STEP BENCH_RAMP_MODE
  BENCH_WARMUP_DURATION BENCH_WARMUP_FROM BENCH_WARMUP_TO
  BENCH_SOAK_DURATION BENCH_COOLDOWN_DURATION
  BENCH_WEIGHT_MIN BENCH_WEIGHT_MAX BENCH_RESHUFFLE
  BENCH_BURST_PROB BENCH_LULL_PROB BENCH_THINK_MIN BENCH_THINK_MAX
  BENCH_PRE_VUS BENCH_MAX_VUS BENCH_STEP_DURATION BENCH_RUN_DIR
  BENCH_SUMMARY_PATH BENCH_FUZZ_SEED BENCH_FUZZ_MAX_BODY BENCH_FUZZ_PER_OP
  BENCH_HANDLES_JSON BENCH_CUSTOMER_EMAIL BENCH_CUSTOMER_PASSWORD
  BENCH_CUSTOMER_USERNAME BENCH_CUSTOMER_LOGIN
  ADAPTER_DRIVER_URL
)

k6_image() {
  printf '%s' "${BENCH_K6_IMAGE:-grafana/k6:latest}"
}

run_k6_container() {
  local summary=$1 script=$2
  local image name generator
  image="$(k6_image)"
  generator="${BENCH_GENERATOR_CGROUP:-benchgen.slice}"
  name="bench-k6-${PLATFORM:-run}-$$"
  local -a env_args=() mounts=() cmd=() k6_args=() key parent
  k6_args=(run --summary-export "$summary")
  # Smoke/validation runs may want the summary without aborting on SLO
  # thresholds; regular benchmark runs keep thresholds enforced.
  [[ "${BENCH_K6_NO_THRESHOLDS:-0}" == "1" ]] && k6_args+=(--no-thresholds)
  for key in "${K6_FORWARD_ENV[@]}"; do
    [[ -n "${!key:-}" ]] && env_args+=(-e "$key")
  done
  for parent in "$(dirname "$summary")" "$(dirname "$script")"; do
    case "$parent" in
      "$REPO_ROOT"|"$REPO_ROOT"/*) ;;
      *) mounts+=(-v "$parent:$parent") ;;
    esac
  done
  cmd=(
    docker run --rm --name "$name"
    --cgroup-parent "$generator"
    --cgroupns=host
    --network host
    --user "$(id -u):$(id -g)"
    -e HOME=/tmp
    -v "$REPO_ROOT:$REPO_ROOT"
    "${mounts[@]}"
    -w "$REPO_ROOT"
    "${env_args[@]}"
    "$image" "${k6_args[@]}" "$script"
  )
  if [[ "${RUN_DRY_RUN:-0}" == "1" ]]; then
    printf '[dry-run]'
    printf ' %q' "${cmd[@]}"
    printf '\n'
    return 0
  fi
  require_cmd docker
  docker image inspect "$image" >/dev/null 2>&1 \
    || die "k6 container image '$image' is not present locally (set BENCH_K6_IMAGE; no pull is attempted)"
  "${cmd[@]}"
}

cmd_run() {
  local plan_file="" k6_script="${BENCH_K6_SCRIPT:-}"
  RUN_DRY_RUN=0
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --plan) plan_file="${2:?--plan needs a file}"; shift 2 ;;
      --k6-script) k6_script="${2:?--k6-script needs a file}"; shift 2 ;;
      --dry-run) RUN_DRY_RUN=1; shift ;;
      *) die "unexpected argument: $1" ;;
    esac
  done
  [[ -n "$plan_file" ]] || die "usage: bench.sh run --plan FILE [--k6-script FILE] [--dry-run]"
  [[ -f "$plan_file" ]] || die "plan not found: $plan_file"
  require_cmd jq
  if [[ -n "$k6_script" && -f "$k6_script" ]]; then
    k6_script="$(cd "$(dirname "$k6_script")" && pwd)/$(basename "$k6_script")"
  fi
  if [[ "$RUN_DRY_RUN" == "0" ]]; then
    [[ -n "$k6_script" ]] || die "no k6 script: harness/ is absent; pass --k6-script FILE"
    [[ -f "$k6_script" ]] || die "k6 script not found: $k6_script"
    require_cmd docker
  fi

  local cooldown warmup
  cooldown="$(jq -r '.cooldown_seconds // 60' "$plan_file")"
  warmup="$(jq -r '.warmup_seconds // 60' "$plan_file")"

  local current_platform="" current_profile="" row
  local idx phase platform profile rep status duration families
  while IFS= read -r row; do
    IFS=$'\t' read -r idx phase platform profile rep status duration families <<< "$row"
    if [[ "$status" != "ready" ]]; then
      log "step $idx: SKIP $platform/$profile/$phase (blocked: no adapter)"
      continue
    fi
    if [[ "$platform" != "$current_platform" || "$profile" != "$current_profile" ]]; then
      if [[ -n "$current_platform" ]]; then
        run_cmd "$0" down "$current_platform"
      fi
      run_cmd "$0" up "$platform" --profile "$profile"
      current_platform="$platform"
      current_profile="$profile"
    fi

    run_cmd "$0" dataset "$platform" reset

    # Canonical handles are resolved from the seed manifest the adapter wrote
    # (adapters/<platform>/fixtures/handles.json). The harness never sends a
    # literal platform id.
    local handles_file
    handles_file="$(adapter_dir "$platform")/fixtures/handles.json"
    if [[ -f "$handles_file" ]]; then
      BENCH_HANDLES_JSON="$(jq -c . "$handles_file")"
      export BENCH_HANDLES_JSON
    else
      unset BENCH_HANDLES_JSON
    fi

    local run_dir
    run_dir="$RESULTS_DIR/$(date -u '+%Y%m%dT%H%M%SZ')__${phase}__${platform}__${profile}__r${rep}"
    run_cmd mkdir -p "$run_dir"
    local manifest_args=(--run-dir "$run_dir" --platform "$platform" --profile "$profile" --phase "$phase" --families "$families")
    [[ -n "$k6_script" ]] && manifest_args+=(--k6-script "$k6_script")
    run_cmd node "$SCRIPT_DIR/manifest.js" "${manifest_args[@]}"
    run_cmd node "$SCRIPT_DIR/collect.js" init --run-dir "$run_dir" \
      --platform "$platform" --profile "$profile" --phase "$phase" --families "$families" --duration "$duration"
    run_cmd node "$SCRIPT_DIR/collect.js" db --run-dir "$run_dir" --platform "$platform" --label before

    if [[ "$RUN_DRY_RUN" == "0" ]]; then
      node "$SCRIPT_DIR/collect.js" resources --run-dir "$run_dir" --platform "$platform" \
        --duration "$((duration + warmup))" --interval 1 &
      local sampler=$!
      sleep "$warmup"
      export BENCH_TARGET_URL="http://127.0.0.1:${BENCH_NGINX_PORT:-8080}"
      export BENCH_BASE_URL="$BENCH_TARGET_URL"
      export PLATFORM="$platform"
      # BENCH_PROFILE is the matrix ramp profile (full_ramp/focused_ramp), not
      # the deployment profile (oob/tuned), which is BENCH_DEPLOY_PROFILE.
      local k6_profile=""
      case "$phase" in
        combined_full|combined_survey) k6_profile="full_ramp" ;;
        checkout_admin_focus) k6_profile="focused_ramp" ;;
      esac
      export BENCH_DEPLOY_PROFILE="$profile" BENCH_PHASE="$phase"
      if [[ -n "$k6_profile" ]]; then export BENCH_PROFILE="$k6_profile"; else unset BENCH_PROFILE; fi
      export BENCH_PLATFORM="$platform"
      export BENCH_FAMILIES="$families" BENCH_RUN_DIR="$run_dir" BENCH_STEP_DURATION="$duration"
      export BENCH_SUMMARY_PATH="$run_dir/harness-summary.json"
      # The generator container is pinned to benchgen.slice, outside the SUT
      # budget; it never shares bench.slice with the platform stack.
      trap 'stop_adapter_driver' EXIT INT TERM
      start_adapter_driver "$platform"
      if ! run_k6_container "$run_dir/k6-summary.raw.json" "$k6_script"; then
        stop_adapter_driver
        trap - EXIT INT TERM
        wait "$sampler" || true
        die "k6 failed for step $idx"
      fi
      stop_adapter_driver
      trap - EXIT INT TERM
      wait "$sampler" || warn "resource sampler exited non-zero"
    else
      printf '[dry-run] node runner/collect.js resources --run-dir %q --platform %q --duration %q --interval 1 &\n' \
        "$run_dir" "$platform" "$((duration + warmup))"
      printf '[dry-run] sleep %q && BENCH_BASE_URL=http://127.0.0.1:%s PLATFORM=%q BENCH_PROFILE=%q BENCH_PHASE=%q BENCH_FAMILIES=%q BENCH_RUN_DIR=%q BENCH_STEP_DURATION=%q\n' \
        "$warmup" "${BENCH_NGINX_PORT:-8080}" "$platform" "$profile" "$phase" "$families" "$run_dir" "$duration"
      start_adapter_driver "$platform"
      run_k6_container "$run_dir/k6-summary.raw.json" "${k6_script:-harness/k6/ramp.js}"
      stop_adapter_driver
    fi

    run_cmd node "$SCRIPT_DIR/collect.js" containers --run-dir "$run_dir" --platform "$platform" --once
    run_cmd node "$SCRIPT_DIR/collect.js" db --run-dir "$run_dir" --platform "$platform" --label after
    run_cmd node "$SCRIPT_DIR/collect.js" nginx --run-dir "$run_dir" --platform "$platform"
    if [[ "$RUN_DRY_RUN" == "0" ]]; then
      node "$SCRIPT_DIR/collect.js" k6 --run-dir "$run_dir" --summary "$run_dir/k6-summary.raw.json"
    else
      printf '[dry-run] node runner/collect.js k6 --run-dir %q --summary %q\n' "$run_dir" "$run_dir/k6-summary.raw.json"
    fi
    run_cmd node "$SCRIPT_DIR/collect.js" invariants --run-dir "$run_dir" --platform "$platform" || warn "invariants collection failed; verdict marks them N/A"
    run_cmd node "$SCRIPT_DIR/verdict.js" build --run-dir "$run_dir" || warn "verdict build failed"
    run_cmd node "$SCRIPT_DIR/report.js" --run-dir "$run_dir" --out-dir "$run_dir"
    log "cooldown ${cooldown}s"
    run_cmd sleep "$cooldown"
  done < <(jq -r '.steps[] | [.index, .phase, .platform, .profile, .repetition, .status, .duration_seconds, (.families | join("+"))] | @tsv' "$plan_file")

  if [[ -n "$current_platform" ]]; then
    run_cmd "$0" down "$current_platform"
  fi
}

# --------------------------------------------------------------------------
# dispatch
# --------------------------------------------------------------------------

COMMAND="${1:-help}"
shift || true
case "$COMMAND" in
  up) cmd_up "$@" ;;
  down) cmd_down "$@" ;;
  status) cmd_status "$@" ;;
  dataset) cmd_dataset "$@" ;;
  plan) exec node "$SCRIPT_DIR/plan.js" "$@" ;;
  run) cmd_run "$@" ;;
  collect) exec node "$SCRIPT_DIR/collect.js" "$@" ;;
  manifest) exec node "$SCRIPT_DIR/manifest.js" "$@" ;;
  verdict) exec node "$SCRIPT_DIR/verdict.js" "$@" ;;
  report) exec node "$SCRIPT_DIR/report.js" "$@" ;;
  help|-h|--help) usage ;;
  *) die "unknown command '$COMMAND' (see: bench.sh help)" ;;
esac
