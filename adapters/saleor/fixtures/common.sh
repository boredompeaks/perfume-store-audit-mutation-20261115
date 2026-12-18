#!/usr/bin/env bash
# Shared helpers for the Saleor fixture scripts. Sourced, not executed.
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

log() { printf '[saleor/%s] %s\n' "${SCRIPT_NAME:-fixtures}" "$*" >&2; }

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
    # COMPOSE intentionally allows the runner to supply flags, e.g. "docker compose -f X".
    # shellcheck disable=SC2086
    $COMPOSE "$@"
  else
    docker compose -f "$ADAPTER_DIR/compose.yml" "$@"
  fi
}

# Load SALEOR_DATABASE_URL into PG* variables so passwords never appear in argv.
load_db_env() {
  require_var SALEOR_DATABASE_URL
  require_cmd node
  local line
  while IFS= read -r line; do
    case "$line" in
      PGHOST=*|PGPORT=*|PGUSER=*|PGPASSWORD=*|PGDATABASE=*) export "$line" ;;
    esac
  done < <(
    SALEOR_DATABASE_URL="$SALEOR_DATABASE_URL" node -e '
      const u = new URL(process.env.SALEOR_DATABASE_URL);
      const out = {
        PGHOST: u.hostname,
        PGPORT: u.port || "5432",
        PGUSER: decodeURIComponent(u.username),
        PGDATABASE: decodeURIComponent(u.pathname.replace(/^\//, "")),
      };
      if (u.password) out.PGPASSWORD = decodeURIComponent(u.password);
      for (const [key, value] of Object.entries(out)) {
        if (!/[\r\n]/.test(value)) console.log(`${key}=${value}`);
      }
    '
  )
  export PGCONNECT_TIMEOUT=10
}

# Resolve an optional relative path against the adapter directory.
resolve_path() {
  case "$1" in
    /*) printf '%s' "$1" ;;
    *) printf '%s/%s' "$ADAPTER_DIR" "${1#./}" ;;
  esac
}

snapshot_dir() {
  resolve_path "${SALEOR_SNAPSHOT_DIR:-fixtures/.snapshot}"
}

media_dir() {
  resolve_path "${SALEOR_MEDIA_DIR:-runtime/media}"
}
