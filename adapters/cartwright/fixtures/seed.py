"""Canonical commerce-bench dataset for Cartwright.

Executed through ``manage.py shell`` by fixtures/seed.sh:

    docker compose exec -T backend python manage.py shell < fixtures/seed.py

It uses the ORM directly (bulk writes), so it needs no HTTP surface and no
management command in the Cartwright checkout. Passwords and the staff TOTP
secret arrive through the environment, never through argv or the file.

The seed is idempotent on the benchmark marker set (``bench-`` prefixes):
an existing complete seed is skipped; BENCH_FORCE_SEED=1 deletes the marked
rows first and recreates them.
"""

import base64
import hashlib
import hmac
import json
import os
from datetime import timedelta
from decimal import Decimal
from pathlib import Path

from django.conf import settings
from django.contrib.auth.hashers import make_password
from django.contrib.auth.models import Group, User
from django.db import connection
from django.utils import timezone

from accounts.models import Address, TOTPDevice
from cart.models import Cart
from orders.models import Coupon, Order, OrderItem, PaymentEvent, Refund, ReturnRequest
from products.models import Product, ProductVariant, StockMovement
from shipping.models import ShippingMethod, ShippingRate

PRODUCT_PREFIX = "bench-product-"
CUSTOMER_PREFIX = "bench-customer-"
STAFF_PREFIX = "bench-staff-"
HISTORICAL_PREFIX = "ORD-2024-"
# Canonical staff/admin identity pool (dataset.yaml). One TOTP identity per
# admin-capable VU: the per-user replay watermark makes a shared identity
# collide when concurrent VUs login inside the same 30 s step.
STAFF_POOL_SIZE = int(os.environ.get("BENCH_STAFF_POOL_SIZE") or 128)
STAFF_PASSWORD = os.environ.get("BENCH_STAFF_PASSWORD", "")
STAFF_TOTP_SECRET = os.environ.get("BENCH_STAFF_TOTP_SECRET", "")
CUSTOMER_PASSWORD = os.environ.get("BENCH_CUSTOMER_PASSWORD", "")

COUNTS = {
    "categories": 20,
    "products": 10000,
    "hot_products": 100,
    "variants_per_product": 2,
    "customers": 5000,
    "addresses_per_customer": 2,
    "historical_orders": 5000,
}
COLD_STOCK = 1_000_000
HOT_STOCK = 100_000
PRICE = Decimal("19.99")
SECOND_PRICE = Decimal("24.99")

# One canonical product image shared by every platform (media/bench-product.png).
# The runner mounts the canonical media directory read-only at /opt/bench-media.
BENCH_MEDIA_FILE = Path(os.environ.get("BENCH_MEDIA_FILE", "/opt/bench-media/bench-product.png"))
IMAGE_RELATIVE_PATH = "products/bench-product.png"
BENCH_IMAGE_PNG = BENCH_MEDIA_FILE.read_bytes()


# Public fixture constant shared with fixtures/bench_fake_payment.py and
# adapter.js; not a secret. It makes the historical payment ids readable by the
# local fake provider, so admin refund probes on seeded orders are meaningful.
FAKE_PAYMENT_KEY = b"commerce-bench-fake-payment-v1"


def fake_payment_id(gateway_order_id, amount_minor, currency):
    base = f"pay_bench_{gateway_order_id}_{amount_minor}_{currency.upper()}"
    signature = hmac.new(
        FAKE_PAYMENT_KEY, f"payment:{base}".encode("utf-8"), hashlib.sha256
    ).hexdigest()[:16]
    return f"{base}_{signature}"


def staff_usernames():
    return [f"{STAFF_PREFIX}{index:04d}" for index in range(1, STAFF_POOL_SIZE + 1)]


def derive_staff_totp_secret(username):
    """Unique, deterministic TOTP secret per pool identity.

    Derived from the base fixture secret so a reseed is reproducible without
    storing 128 independent secrets in the environment. The adapter never
    derives: it receives the exact secret through the handle manifest.
    """
    digest = hmac.new(
        STAFF_TOTP_SECRET.encode("utf-8"),
        f"staff-totp:{username}".encode("utf-8"),
        hashlib.sha256,
    ).digest()
    return base64.b32encode(digest).decode("ascii").rstrip("=")


def log(message):
    print(f"[seed] {message}", flush=True)


def force_requested():
    return os.environ.get("BENCH_FORCE_SEED", "0").strip().lower() in ("1", "true", "yes", "on")


def cleanup():
    """Delete only the benchmark-marked rows, in FK-safe order."""
    log("BENCH_FORCE_SEED=1: removing the marked dataset")
    PaymentEvent.objects.filter(event_id__startswith="bench-hist-").delete()
    Refund.objects.filter(order__user__username__startswith=CUSTOMER_PREFIX).delete()
    ReturnRequest.objects.filter(order__user__username__startswith=CUSTOMER_PREFIX).delete()
    Order.objects.filter(user__username__startswith=CUSTOMER_PREFIX).delete()
    Order.objects.filter(guest_email__startswith="bench-guest-").delete()
    Cart.objects.filter(user__username__startswith=CUSTOMER_PREFIX).delete()
    StockMovement.objects.filter(product__slug__startswith=PRODUCT_PREFIX).delete()
    Product.objects.filter(slug__startswith=PRODUCT_PREFIX).delete()
    Coupon.objects.filter(code__startswith="BENCH-").delete()
    Address.objects.filter(user__username__startswith=CUSTOMER_PREFIX).delete()
    User.objects.filter(username__startswith=CUSTOMER_PREFIX).delete()
    # Staff pool identities (and the legacy single identity) are benchmark
    # fixtures too; their TOTP devices must go before the users.
    TOTPDevice.objects.filter(user__username__startswith=STAFF_PREFIX).delete()
    User.objects.filter(username__startswith=STAFF_PREFIX).delete()
    legacy_staff = os.environ.get("BENCH_STAFF_USERNAME") or "bench-staff"
    if legacy_staff.startswith("bench-") and not legacy_staff.startswith(STAFF_PREFIX):
        TOTPDevice.objects.filter(user__username=legacy_staff).delete()
        User.objects.filter(username=legacy_staff).delete()
    ShippingMethod.objects.filter(code__startswith="bench-").delete()


def seed_products():
    media_dir = Path(settings.MEDIA_ROOT) / "products"
    media_dir.mkdir(parents=True, exist_ok=True)
    (Path(settings.MEDIA_ROOT) / IMAGE_RELATIVE_PATH).write_bytes(BENCH_IMAGE_PNG)

    products = []
    for index in range(1, COUNTS["products"] + 1):
        stock = HOT_STOCK if index <= COUNTS["hot_products"] else COLD_STOCK
        products.append(
            Product(
                # Explicit pk == canonical index: the adapter can map a numeric
                # productId (1 -> bench-product-00001) and the ids are stable
                # across reseeds. The sequence is advanced after the insert.
                id=index,
                name=f"Bench Product {index:05d}",
                slug=f"{PRODUCT_PREFIX}{index:05d}",
                description=(
                    f"Synthetic benchmark product {index:05d}; "
                    f"category {((index - 1) % COUNTS['categories']) + 1:02d}."
                ),
                price=PRICE,
                size=100 + (index % 10),
                stock=stock * COUNTS["variants_per_product"],
                category=f"Bench Category {((index - 1) % COUNTS['categories']) + 1:02d}",
                is_active=True,
                image=IMAGE_RELATIVE_PATH,
            )
        )
    Product.objects.bulk_create(products, batch_size=1000)
    if connection.vendor == "postgresql":
        # The explicit pks above do not advance the auto sequence; without
        # this, the next admin-created product would collide with id 1.
        with connection.cursor() as cursor:
            cursor.execute(
                "SELECT setval(pg_get_serial_sequence('products_products', 'id'), "
                "(SELECT GREATEST(COALESCE(MAX(id), 1), %s) FROM products_products), true)",
                [COUNTS["products"]],
            )
    stored = {product.slug: product for product in Product.objects.filter(slug__startswith=PRODUCT_PREFIX)}

    variants = []
    for index in range(1, COUNTS["products"] + 1):
        product = stored[f"{PRODUCT_PREFIX}{index:05d}"]
        stock = HOT_STOCK if index <= COUNTS["hot_products"] else COLD_STOCK
        variants.append(
            ProductVariant(
                product=product,
                name="Small",
                sku=f"{product.slug}-s",
                price=PRICE,
                stock=stock,
                is_active=True,
                position=0,
            )
        )
        variants.append(
            ProductVariant(
                product=product,
                name="Large",
                sku=f"{product.slug}-l",
                price=SECOND_PRICE,
                stock=stock,
                is_active=True,
                position=1,
            )
        )
    ProductVariant.objects.bulk_create(variants, batch_size=1000)
    log(f"products: {len(stored)} with {len(variants)} variants")
    return stored


def seed_customers():
    if not CUSTOMER_PASSWORD:
        raise SystemExit("[seed] BENCH_CUSTOMER_PASSWORD is required")
    # One hash reused by every synthetic account: the password is a fixture,
    # and hashing 5,000 rows separately would only slow the seed down.
    password_hash = make_password(CUSTOMER_PASSWORD)
    users = [
        User(
            username=f"{CUSTOMER_PREFIX}{index:05d}",
            email=f"{CUSTOMER_PREFIX}{index:05d}@example.invalid",
            password=password_hash,
            is_active=True,
        )
        for index in range(1, COUNTS["customers"] + 1)
    ]
    User.objects.bulk_create(users, batch_size=1000)
    stored = {
        user.username: user
        for user in User.objects.filter(username__startswith=CUSTOMER_PREFIX)
    }

    addresses = []
    for index in range(1, COUNTS["customers"] + 1):
        user = stored[f"{CUSTOMER_PREFIX}{index:05d}"]
        for slot in range(COUNTS["addresses_per_customer"]):
            addresses.append(
                Address(
                    user=user,
                    label="Home" if slot == 0 else "Work",
                    line1=f"{index} Bench Street",
                    line2="" if slot == 0 else f"Apt {slot + 1}",
                    city="Mumbai",
                    state="Maharashtra",
                    postal_code="400001",
                    country="IN",
                    phone="9876543210",
                    is_default=slot == 0,
                )
            )
    Address.objects.bulk_create(addresses, batch_size=1000)
    log(f"customers: {len(stored)} with {len(addresses)} addresses")
    return stored


def seed_staff():
    if not STAFF_PASSWORD or not STAFF_TOTP_SECRET:
        raise SystemExit(
            "[seed] BENCH_STAFF_PASSWORD and BENCH_STAFF_TOTP_SECRET are required"
        )
    group, _ = Group.objects.get_or_create(name="admin")
    # One fixture password for the whole pool; hash it once.
    password_hash = make_password(STAFF_PASSWORD)
    usernames = staff_usernames()
    for username in usernames:
        staff, _ = User.objects.get_or_create(username=username)
        staff.email = f"{username}@example.invalid"
        staff.is_staff = True
        staff.is_active = True
        staff.password = password_hash
        staff.save(update_fields=["email", "is_staff", "is_active", "password"])
        staff.groups.add(group)
    stored = {user.username: user for user in User.objects.filter(username__in=usernames)}
    now = timezone.now()
    for username in usernames:
        # The TOTP device is what makes the staff door usable: capabilities
        # held by the admin role require a second factor. Each identity has its
        # own device and replay watermark, so concurrent VUs never share one.
        TOTPDevice.objects.update_or_create(
            user=stored[username],
            defaults={
                "secret": derive_staff_totp_secret(username),
                "enabled": True,
                "confirmed_at": now,
                "last_used_counter": None,
            },
        )
    log(f"staff: {len(usernames)} admin identities with TOTP enrolled")
    return stored[usernames[0]]


def staff_pool_entries():
    """Username + enrolled TOTP secret for every seeded staff identity."""
    users = list(User.objects.filter(username__startswith=STAFF_PREFIX).order_by("username"))
    devices = {
        device.user_id: device
        for device in TOTPDevice.objects.filter(user__in=users, enabled=True)
    }
    entries = []
    for user in users:
        device = devices.get(user.id)
        if device:
            entries.append({"username": user.username, "totpSecret": device.secret})
    return entries


def seed_coupons():
    now = timezone.now()
    Coupon.objects.bulk_create(
        [
            Coupon(
                code="BENCH-ONCE",
                discount_type="percentage",
                discount_value=Decimal("10.00"),
                active=True,
                valid_from=now,
                valid_until=now + timedelta(days=30),
                usage_limit=1,
            ),
            Coupon(
                code="BENCH-PCT10",
                discount_type="percentage",
                discount_value=Decimal("10.00"),
                active=True,
                valid_from=now,
                valid_until=now + timedelta(days=30),
            ),
            Coupon(
                code="BENCH-FIXED100",
                discount_type="fixed",
                discount_value=Decimal("100.00"),
                active=True,
                valid_from=now,
                valid_until=now + timedelta(days=30),
            ),
            Coupon(
                code="BENCH-EXPIRED-1",
                discount_type="percentage",
                discount_value=Decimal("10.00"),
                active=True,
                valid_from=now - timedelta(days=30),
                valid_until=now - timedelta(days=1),
            ),
            Coupon(
                code="BENCH-EXPIRED-2",
                discount_type="fixed",
                discount_value=Decimal("50.00"),
                active=True,
                valid_from=now - timedelta(days=30),
                valid_until=now - timedelta(days=1),
            ),
        ]
    )
    log("coupons: 5")


def seed_shipping():
    methods = {}
    for code, name, amount in (
        ("bench-standard", "Bench Standard", Decimal("49.00")),
        ("bench-express", "Bench Express", Decimal("149.00")),
        ("bench-economy", "Bench Economy", Decimal("29.00")),
    ):
        method, _ = ShippingMethod.objects.get_or_create(
            code=code, defaults={"name": name, "description": "commerce-bench synthetic"}
        )
        ShippingRate.objects.get_or_create(
            method=method,
            region="",
            postal_code_prefix="",
            defaults={"amount": amount},
        )
        methods[code] = method
    log("shipping: 3 methods with national rates")
    return methods


def seed_historical_orders(customers, products, shipping_methods):
    now = timezone.now()
    orders = []
    for index in range(1, COUNTS["historical_orders"] + 1):
        customer = customers[f"{CUSTOMER_PREFIX}{index:05d}"]
        total = PRICE + Decimal("49.00")
        amount_minor = int(total * 100)
        gateway_order_id = f"order_bench_hist_{index:08d}"
        orders.append(
            Order(
                user=customer,
                guest_email="",
                guest_token=None,
                full_name=f"Bench Customer {index:05d}",
                phone="9876543210",
                address=f"{index} Bench Street",
                city="Mumbai",
                state="Maharashtra",
                pincode="400001",
                status="delivered",
                payment_status="captured",
                fulfilment_status="fulfilled",
                payment_method="prepaid",
                total_amount=total,
                discount_amount=Decimal("0.00"),
                shipping_amount=Decimal("49.00"),
                shipping_method=shipping_methods["bench-standard"],
                shipping_method_code="bench-standard",
                currency="INR",
                order_number=f"{HISTORICAL_PREFIX}{index:08X}",
                razorpay_order_id=gateway_order_id,
                razorpay_order_minor_units=amount_minor,
                razorpay_payment_id=fake_payment_id(
                    gateway_order_id, amount_minor, "INR"
                ),
                paid_at=now,
                fulfilled_at=now,
                shipped_at=now,
                delivered_at=now,
            )
        )
    Order.objects.bulk_create(orders, batch_size=500)
    stored_orders = list(
        Order.objects.filter(user__username__startswith=CUSTOMER_PREFIX).order_by("id")
    )

    variants = {}
    for variant in ProductVariant.objects.filter(
        product__slug__startswith=PRODUCT_PREFIX
    ).order_by("product_id", "position", "id"):
        variants.setdefault(variant.product_id, []).append(variant)

    items = []
    events = []
    for index, order in enumerate(stored_orders, start=1):
        product_index = ((index - 1) % COUNTS["products"]) + 1
        product = products[f"{PRODUCT_PREFIX}{product_index:05d}"]
        variant = variants[product.id][0]
        items.append(
            OrderItem(
                order=order,
                product=product,
                variant=variant,
                product_name=product.name,
                sku=variant.sku,
                variant_name=variant.name,
                price=variant.price,
                quantity=1,
                subtotal=variant.price,
                currency="INR",
            )
        )
        events.append(
            PaymentEvent(
                event_id=f"bench-hist-{index:05d}",
                dedup_key=f"bench-hist-dedup-{index:05d}",
                event_type="payment.captured",
                order=order,
                gateway_payment_id=order.razorpay_payment_id,
                amount=order.total_amount,
                payload={"source": "bench-seed", "order_number": order.order_number},
                outcome="applied",
            )
        )
    OrderItem.objects.bulk_create(items, batch_size=1000)
    PaymentEvent.objects.bulk_create(events, batch_size=1000)
    log(f"historical orders: {len(stored_orders)} with items and captured events")


def collect_handles():
    """Canonical handle -> real Cartwright object for the harness manifest."""
    product = Product.objects.filter(slug__startswith=PRODUCT_PREFIX).order_by("id").first()
    order = Order.objects.filter(order_number__startswith=HISTORICAL_PREFIX).order_by("id").first()
    address = Address.objects.filter(user__username__startswith=CUSTOMER_PREFIX).order_by("id").first()
    shipping = ShippingMethod.objects.filter(code="bench-standard").first()
    coupon = Coupon.objects.filter(code="BENCH-ONCE").first()
    percent = Coupon.objects.filter(code="BENCH-PCT10").first()

    def entry(value, **extra):
        if value in (None, ""):
            return None
        return {"handle": str(value), **extra}

    return {
        "version": 1,
        "platform": "cartwright",
        "handles": {
            # Cartwright is already 1-based: bench-product-00001 is the first.
            "product": entry(product.slug if product else None, id=product.id if product else None),
            "hotProduct": entry(product.slug if product else None, id=product.id if product else None),
            "order": entry(order.id if order else None, number=order.order_number if order else None),
            "address": entry(address.id if address else None),
            "shippingMethod": entry(shipping.code if shipping else None),
            "coupon": entry(coupon.code if coupon else None),
            "couponPercent": entry(percent.code if percent else None),
        },
        # One TOTP identity per admin-capable VU, indexed by VU id.
        "staffPool": staff_pool_entries(),
    }


def emit_handles():
    # seed.sh captures this marker and writes fixtures/handles.json (mode 0600).
    print("BENCH_HANDLES=" + json.dumps(collect_handles(), sort_keys=True))


def main():
    # Validate every required fixture input before writing anything, so a
    # missing value cannot leave a half-seeded database behind.
    missing = [
        name
        for name, value in (
            ("BENCH_CUSTOMER_PASSWORD", CUSTOMER_PASSWORD),
            ("BENCH_STAFF_PASSWORD", STAFF_PASSWORD),
            ("BENCH_STAFF_TOTP_SECRET", STAFF_TOTP_SECRET),
        )
        if not value
    ]
    if missing:
        raise SystemExit(f"[seed] missing required environment: {', '.join(missing)}")

    existing = Product.objects.filter(slug__startswith=PRODUCT_PREFIX).count()
    if existing and not force_requested():
        log(f"dataset already present ({existing} products); set BENCH_FORCE_SEED=1 to recreate")
        emit_handles()
        return
    if existing:
        cleanup()

    # The seed owns product pks 1..N. A non-benchmark row in that range (for
    # example a product created before the first seed) would collide, so it is
    # refused by name instead of failing mid-insert.
    conflicts = (
        Product.objects.exclude(slug__startswith=PRODUCT_PREFIX)
        .filter(id__lte=COUNTS["products"])
        .count()
    )
    if conflicts:
        raise SystemExit(
            "[seed] refusing: "
            f"{conflicts} non-benchmark product(s) occupy ids 1..{COUNTS['products']}; "
            "use a dedicated benchmark database (or reset the snapshot first)."
        )

    products = seed_products()
    customers = seed_customers()
    seed_staff()
    seed_coupons()
    shipping = seed_shipping()
    seed_historical_orders(customers, products, shipping)
    emit_handles()
    log("done")


main()
