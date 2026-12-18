#!/usr/bin/env bash
# Shared helpers for the Cartwright fixture scripts. Sourced, not executed.
set -euo pipefail

FIXTURES_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ADAPTER_DIR="$(cd "$FIXTURES_DIR/.." && pwd)"

# Load the adapter .env when present (exported to child processes).
if [ -f "$ADAPTER_DIR/.env" ]; then
  set -a
  # shellcheck disable=SC1091
  . "$ADAPTER_DIR/.env"
  set +a
fi

log() { printf '[cartwright/%s] %s\n' "${SCRIPT_NAME:-fixtures}" "$*" >&2; }

die() { log "ERROR: $*"; exit 1; }

require_var() {
  local name="$1"
  if [ -z "${!name:-}" ]; then
    die "missing $name (see .env.example)"
  fi
}

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "required command not found: $1"
}

compose() {
  if [ -n "${COMPOSE:-}" ]; then
    # COMPOSE intentionally allows the runner to supply flags, e.g.
    # "docker compose -f compose.yml -f compose.tuned.yml".
    # shellcheck disable=SC2086
    $COMPOSE "$@"
  else
    docker compose -f "$ADAPTER_DIR/compose.yml" "$@"
  fi
}

snapshot_dir() {
  case "${CARTWRIGHT_SNAPSHOT_DIR:-fixtures/.snapshot}" in
    /*) printf '%s' "${CARTWRIGHT_SNAPSHOT_DIR}" ;;
    *) printf '%s/%s' "$ADAPTER_DIR" "${CARTWRIGHT_SNAPSHOT_DIR:-fixtures/.snapshot}" ;;
  esac
}

wait_for_backend() {
  log "waiting for the backend container"
  local attempt
  for attempt in $(seq 1 120); do
    if compose exec -T backend python manage.py check >/dev/null 2>&1; then
      return 0
    fi
    sleep 5
  done
  die "backend did not become ready (docker compose up -d first)"
}
