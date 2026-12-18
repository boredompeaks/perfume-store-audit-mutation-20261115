# shellcheck shell=bash
# Compose argument assembly and stack guards.
#
# The base compose file is owned by the adapter and is never modified. The
# runner adds the shared Nginx overlay and, for the tuned profile, the
# adapter's own compose.tuned.yml when it has one (Saleor and WooCommerce).

# shellcheck source=./common.sh
# shellcheck disable=SC1091
. "$(dirname "${BASH_SOURCE[0]}")/common.sh"

# Upstream app service:port for the Nginx proxy, per adapter compose file.
app_upstream() {
  case "$1" in
    cartwright)  printf 'backend:8000' ;;
    saleor)      printf 'api:8000' ;;
    medusa)      printf 'medusa-api:9000' ;;
    bagisto)     printf 'app:80' ;;
    woocommerce) printf 'web:80' ;;
    *)           return 1 ;;
  esac
}

# Exports the compose-time environment for one stack. Contains no secrets.
prepare_stack_env() {
  local platform=$1 profile=$2 upstream
  upstream="$(app_upstream "$platform")" || die "no app upstream known for '$platform'"

  # Docker uses the systemd cgroup driver here, so the pre-created systemd
  # slices are the enforcement point: bench.slice for the SUT (all platform
  # services plus the shared Nginx) and benchgen.slice for the load generator.
  # Override only when the host really has differently named slices.
  export BENCH_CGROUP_PARENT="${BENCH_CGROUP_PARENT:-bench.slice}"
  export BENCH_GENERATOR_CGROUP="${BENCH_GENERATOR_CGROUP:-benchgen.slice}"
  export BENCH_SUT_CGROUP="$BENCH_CGROUP_PARENT"
  export APP_UPSTREAM="$upstream"
  export BENCH_NGINX_CONF="$REPO_ROOT/nginx/nginx.conf"
  export BENCH_NGINX_PORT="${BENCH_NGINX_PORT:-8080}"
  export BENCH_PROFILE="$profile"

  # The adapter compose files publish the app on 8080 for Bagisto and
  # WooCommerce. Move that host port aside so the shared Nginx can own 8080.
  case "$platform" in
    bagisto)
      export BENCH_HTTP_PORT="${BENCH_APP_HOST_PORT:-18080}"
      export BENCH_PHP_INI_DIR="./tuning/$profile"
      ;;
    woocommerce)
      export BENCH_PORT="${BENCH_APP_HOST_PORT:-18080}"
      ;;
  esac
}

# Fills COMPOSE_CMD and COMPOSE_PROFILE_ARGS for one platform/profile.
build_compose_cmd() {
  local platform=$1 profile=$2 dir
  dir="$(adapter_dir "$platform")"
  [[ -f "$dir/compose.yml" ]] || die "missing $dir/compose.yml"

  COMPOSE_CMD=(
    docker compose
    --project-directory "$dir"
    --project-name "bench-$platform"
    -f "$dir/compose.yml"
  )
  COMPOSE_PROFILE_ARGS=()

  if [[ "$profile" == "tuned" && -f "$dir/compose.tuned.yml" ]]; then
    COMPOSE_CMD+=(-f "$dir/compose.tuned.yml")
    # WooCommerce's tuned overlay also defines a profiled WP-Cron service.
    if [[ "$platform" == "woocommerce" ]]; then
      COMPOSE_PROFILE_ARGS+=(--profile tuned)
    fi
  fi

  COMPOSE_CMD+=(-f "$RUNNER_DIR/compose/nginx.compose.yml")
}

# docker compose <base args> <profile args> <subcommand...>
compose() {
  "${COMPOSE_CMD[@]}" "${COMPOSE_PROFILE_ARGS[@]}" "$@"
}

# Prints the command with no secret values (there are none in the argv).
compose_string() {
  printf '%q ' "${COMPOSE_CMD[@]}" "${COMPOSE_PROFILE_ARGS[@]}" "$@"
  printf '\n'
}

compose_project_running() {
  local project="bench-$1"
  running_bench_projects | grep -qx "$project"
}

wait_for_healthy() {
  local platform=$1 timeout=${2:-900} elapsed=0 unhealthy
  log "waiting up to ${timeout}s for bench-$platform services to become healthy"
  while (( elapsed < timeout )); do
    unhealthy="$("${COMPOSE_CMD[@]}" "${COMPOSE_PROFILE_ARGS[@]}" ps --format json 2>/dev/null \
      | jq -r 'if type == "array" then .[] else . end | select(.Health != "" and .Health != "healthy" and .State == "running") | .Service' 2>/dev/null || true)"
    if [[ -z "$unhealthy" ]]; then
      if "${COMPOSE_CMD[@]}" "${COMPOSE_PROFILE_ARGS[@]}" ps --status running --services 2>/dev/null | grep -qx nginx; then
        log "stack healthy"
        return 0
      fi
    fi
    sleep 5
    elapsed=$((elapsed + 5))
  done
  "${COMPOSE_CMD[@]}" "${COMPOSE_PROFILE_ARGS[@]}" ps >&2 || true
  die "timed out waiting for bench-$platform to become healthy"
}
