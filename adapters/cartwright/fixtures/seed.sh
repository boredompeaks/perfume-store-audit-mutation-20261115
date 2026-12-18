#!/usr/bin/env bash
# Idempotent canonical dataset load for the Cartwright stack.
#
# Prerequisites: the stack is up (docker compose up -d) and .env is filled.
# Steps:
#   1. apply migrations
#   2. load fixtures/seed.py through `manage.py shell` (ORM bulk writes):
#      products/variants, customers/addresses, staff+TOTP, coupons, shipping,
#      historical orders, captured payment events
#
# The seed is idempotent on the benchmark marker set. BENCH_FORCE_SEED=1
# deletes and recreates the marked rows. Run fixtures/snapshot.sh afterwards.
SCRIPT_NAME=seed
# shellcheck source=./common.sh
. "$(dirname "${BASH_SOURCE[0]}")/common.sh"

require_var POSTGRES_PASSWORD
require_var BENCH_CUSTOMER_PASSWORD
require_var BENCH_STAFF_PASSWORD
require_var BENCH_STAFF_TOTP_SECRET
require_cmd docker

wait_for_backend

log "applying migrations"
compose exec -T backend python manage.py migrate --noinput

log "loading the canonical dataset (bulk ORM writes via manage.py shell)"
seed_log="$(mktemp)"
trap 'rm -f "$seed_log"' EXIT
compose exec -T \
  -e BENCH_CUSTOMER_PASSWORD \
  -e BENCH_STAFF_PASSWORD \
  -e BENCH_STAFF_TOTP_SECRET \
  -e BENCH_STAFF_USERNAME \
  -e BENCH_STAFF_POOL_SIZE \
  -e "BENCH_MEDIA_FILE=${BENCH_MEDIA_FILE:-/opt/bench-media/bench-product.png}" \
  -e "BENCH_FORCE_SEED=${BENCH_FORCE_SEED:-0}" \
  # Keep the BENCH_HANDLES marker (which carries fixture credentials such as
  # the staff TOTP pool) out of the console log; it is captured in seed_log and
  # written to the 0600 handle manifest below.
  backend python manage.py shell < "$FIXTURES_DIR/seed.py" | tee "$seed_log" | grep -v '^BENCH_HANDLES='

handles_line="$(grep -o 'BENCH_HANDLES=.*' "$seed_log" | tail -1 || true)"
[ -n "$handles_line" ] || die "seed did not emit BENCH_HANDLES"
umask 077
printf '%s\n' "${handles_line#BENCH_HANDLES=}" > "$FIXTURES_DIR/handles.json"
chmod 600 "$FIXTURES_DIR/handles.json"
log "wrote fixtures/handles.json (mode 600)"

log "seed complete - run fixtures/snapshot.sh to freeze this state"
