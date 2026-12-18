#!/usr/bin/env bash
# Idempotent dataset load for the canonical dataset (dataset.yaml).
#
# Prerequisites: the stack is up (docker compose up -d) and .env is filled.
# Steps:
#   1. apply migrations
#   2. ensure the benchmark admin account
#   3. seed the dataset through the Admin GraphQL API (adapter.js seed)
#   4. assign the benchmark password to seeded customers (Django shell: the
#      Admin GraphQL API has no password field)
#
# The seed is idempotent by natural keys (product slug, customer email,
# shipping method name, voucher code) and records a dataset hash in channel
# metadata. Run fixtures/snapshot.sh afterwards to freeze the seed state.
SCRIPT_NAME=seed
# shellcheck source=./common.sh
. "$(dirname "${BASH_SOURCE[0]}")/common.sh"

require_var SALEOR_API_URL
require_var SALEOR_ADMIN_EMAIL
require_var SALEOR_ADMIN_PASSWORD
require_var SALEOR_CUSTOMER_PASSWORD
require_cmd node

log "applying migrations"
compose exec -T api python3 manage.py migrate --noinput

# Readiness probe only (not a benchmark operation): wait until the API answers
# a trivial GraphQL query before running the dataset seed.
log "waiting for the API at $SALEOR_API_URL"
api_ready() {
  node -e '
    fetch(process.env.SALEOR_API_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "{ shop { name } }" }),
    }).then((response) => process.exit(response.ok ? 0 : 1)).catch(() => process.exit(1));
  '
}
for _ in $(seq 1 90); do
  api_ready && break
  sleep 2
done
api_ready || die "API did not become ready at $SALEOR_API_URL"

log "ensuring admin account $SALEOR_ADMIN_EMAIL"
compose exec -T \
  -e SALEOR_ADMIN_EMAIL \
  -e SALEOR_ADMIN_PASSWORD \
  api python3 manage.py shell -c '
import os
from django.apps import apps
from django.contrib.auth import get_user_model
User = get_user_model()
email = os.environ["SALEOR_ADMIN_EMAIL"]
user, created = User.objects.get_or_create(email=email)
user.is_staff = True
user.is_superuser = True
user.is_active = True
user.is_confirmed = True
user.set_password(os.environ["SALEOR_ADMIN_PASSWORD"])
user.save()
# The admin API filters orders by the channels a user can reach through its
# groups. A group without channel restriction grants every channel.
Group = apps.get_model("account", "Group")
group, _ = Group.objects.get_or_create(name="Bench Admin")
if group.restricted_access_to_channels:
    group.restricted_access_to_channels = False
    group.save()
user.groups.add(group)
state = "created" if created else "updated"
print(f"admin {email} {state}")
'

log "seeding dataset"
BENCH_HANDLES_OUT="$FIXTURES_DIR/handles.json" node "$ADAPTER_DIR/adapter.js" seed

log "assigning benchmark password to seeded customers"
compose exec -T \
  -e SALEOR_CUSTOMER_PASSWORD \
  api python3 manage.py shell -c '
import os
from django.contrib.auth import get_user_model
from django.contrib.auth.hashers import make_password
User = get_user_model()
password = os.environ["SALEOR_CUSTOMER_PASSWORD"]
updated = User.objects.filter(email__startswith="bench-customer-").update(password=make_password(password), is_confirmed=True, is_active=True)
print(f"updated {updated} customer passwords")
# The harness assigns one customer per VU from the handle manifest; fewer
# accounts than the pool would either starve VUs or force identity reuse.
if updated < 128:
    raise SystemExit(f"only {updated} bench-customer-* accounts updated; the per-VU customer pool needs at least 128")
'

log "seed complete - run fixtures/snapshot.sh to freeze this state"
