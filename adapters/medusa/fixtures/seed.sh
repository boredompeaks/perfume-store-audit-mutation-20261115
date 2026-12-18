#!/usr/bin/env bash
# Load the canonical dataset into a running Medusa stack.
#
# Idempotent: the seed script records BENCH_SEED_ID in store metadata and
# skips heavy work if it is already loaded. FORCE_SEED=1 reloads/repairs.
#
# Requires the stack from ../compose.yml to be running. This script does not
# start or stop it (see ../README.md for deploy).
set -euo pipefail

ADAPTER_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ADAPTER_DIR"

if [[ -f .env ]]; then
  set -a
  # shellcheck disable=SC1091
  . ./.env
  set +a
fi

: "${POSTGRES_USER:=medusa}"
: "${POSTGRES_DB:=medusa}"
: "${BENCH_ADMIN_EMAIL:=admin@bench.invalid}"
: "${BENCH_SEED_ID:=bench-v1}"
: "${FORCE_SEED:=0}"

if ! docker compose ps --status running --services | grep -qx 'medusa-api'; then
  echo "seed.sh: medusa-api is not running. Deploy the stack first (README.md)." >&2
  exit 2
fi

# Run heavy CLI work (migrate/seed/user) in a one-off container instead of
# inside the live API container: the benchmark stack is capped at 4 GiB and a
# second full Medusa process sharing the API's 1280 MiB limit gets OOM-killed.
run_medusa() {
  docker compose run --rm --no-deps -T medusa-api "$@"
}

echo "== migrating database =="
run_medusa npm run db:migrate

echo "== ensuring admin user =="
admin_exists="$(
  docker compose exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc \
    "SELECT 1 FROM \"user\" WHERE email = '${BENCH_ADMIN_EMAIL}' LIMIT 1" | tr -d '[:space:]'
)"
if [[ "$admin_exists" != "1" ]]; then
  # Call the CLI directly: `npm run` echoes the full command, including the
  # password, into the log.
  run_medusa ./node_modules/.bin/medusa user \
    -e "$BENCH_ADMIN_EMAIL" -p "${BENCH_ADMIN_PASSWORD:?set BENCH_ADMIN_PASSWORD in .env}"
else
  echo "admin user already exists"
fi

echo "== seeding ${BENCH_SEED_ID} =="
log="$(mktemp)"
trap 'rm -f "$log"' EXIT
# Keep the machine marker (it carries the publishable key) in the private log
# only; the terminal gets the redacted progress lines.
docker compose run --rm --no-deps -T \
  -e FORCE_SEED="$FORCE_SEED" \
  medusa-api npm run seed 2>&1 | while IFS= read -r seed_line; do
    printf '%s\n' "$seed_line" >> "$log"
    case "$seed_line" in
      BENCH_SEED_RESULT=*) ;;
      *) printf '%s\n' "$seed_line" ;;
    esac
  done

line="$(grep -o 'BENCH_SEED_RESULT=.*' "$log" | tail -1 || true)"
if [[ -z "$line" ]]; then
  echo "seed.sh: seed script did not emit BENCH_SEED_RESULT" >&2
  exit 3
fi

umask 077
printf '%s\n' "${line#BENCH_SEED_RESULT=}" > fixtures/.seed.json

node -e '
const fs = require("fs");
const seed = JSON.parse(fs.readFileSync("fixtures/.seed.json", "utf8"));
if (!seed.handles) {
  console.error("seed.sh: seed result has no handles");
  process.exit(1);
}
const manifest = { version: 1, platform: "medusa", handles: seed.handles };
fs.writeFileSync("fixtures/handles.json", JSON.stringify(manifest, null, 2) + "\n", { mode: 0o600 });
fs.chmodSync("fixtures/handles.json", 0o600);
'
echo "wrote fixtures/handles.json (mode 600)"

echo "== seed summary (publishable key redacted) =="
node -e '
const fs = require("fs");
const r = JSON.parse(fs.readFileSync("fixtures/.seed.json", "utf8"));
if (r.publishable_key) r.publishable_key = "redacted";
console.log(JSON.stringify(r, null, 2));
'
echo "wrote fixtures/.seed.json (mode 600)"
