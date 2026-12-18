"""Local deterministic payment provider for the commerce-bench Cartwright stack.

This module is an EXTENSION of Cartwright's documented payment-provider seam
(``PAYMENT_PROVIDER_ADAPTER``), mounted read-only into the app containers. It
makes no network calls and moves no real money. It exists so the benchmark can
exercise the real intent -> signature verify -> provider fetch -> stock commit
path with repeatable ids.

The HMAC key below is a PUBLIC fixture constant, mirrored in adapter.js. It is
not a secret and this adapter must never be selected outside the benchmark.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import hmac
import re

from orders.provider import (
    REFUND_ATTEMPT_NOTE,
    PaymentRecord,
    ProviderPaymentNotFound,
    ProviderRefundNotFound,
    ProviderRefundRefused,
    ProviderSignatureRejected,
    ProviderUnavailable,
    RefundRecord,
)

# Public fixture constant, shared with adapter.js. Never a production key.
FIXTURE_KEY = b"commerce-bench-fake-payment-v1"

ORDER_PREFIX = "order_bench_"
PAYMENT_PREFIX = "pay_bench_"
REFUND_PREFIX = "rfnd_bench_"
_CURRENCY_RE = re.compile(r"^[A-Z]{3}$")
_RECEIPT_RE = re.compile(r"^order_(\d+)_(\d+)$")
_MAX_IDEMPOTENCY_KEY = 40


def _signature(message: str) -> str:
    return hmac.new(FIXTURE_KEY, message.encode("utf-8"), hashlib.sha256).hexdigest()


def _same(left: str, right: str) -> bool:
    try:
        return hmac.compare_digest(left.encode("ascii"), right.encode("ascii"))
    except (AttributeError, UnicodeEncodeError):
        return False


def _valid_amount(amount_minor) -> bool:
    return (
        isinstance(amount_minor, int)
        and not isinstance(amount_minor, bool)
        and amount_minor > 0
    )


def _valid_currency(currency) -> bool:
    return isinstance(currency, str) and bool(_CURRENCY_RE.match(currency.upper()))


def make_payment_id(gateway_order_id: str, amount_minor: int, currency: str) -> str:
    """The deterministic payment id adapter.js also computes."""
    base = f"{PAYMENT_PREFIX}{gateway_order_id}_{amount_minor}_{currency.upper()}"
    return f"{base}_{_signature('payment:' + base)[:16]}"


def payment_signature(gateway_order_id: str, payment_id: str) -> str:
    """The deterministic signature adapter.js also computes."""
    return _signature(f"payment-signature:{gateway_order_id}|{payment_id}")


def _parse_payment_id(payment_id):
    if not isinstance(payment_id, str) or not payment_id.startswith(PAYMENT_PREFIX):
        raise ProviderUnavailable("fake adapter only accepts bench payment ids")
    parts = payment_id.split("_")
    if len(parts) < 8:
        raise ProviderPaymentNotFound(payment_id)
    amount_text, currency, presented = parts[-3], parts[-2], parts[-1]
    gateway_order_id = "_".join(parts[2:-3])
    base = "_".join(parts[:-1])
    if not _same(presented, _signature("payment:" + base)[:16]):
        raise ProviderPaymentNotFound(payment_id)
    if (
        not amount_text.isdigit()
        or int(amount_text) <= 0
        or not _valid_currency(currency)
        or not gateway_order_id.startswith(ORDER_PREFIX)
    ):
        raise ProviderPaymentNotFound(payment_id)
    return gateway_order_id, int(amount_text), currency


def _parse_refund_id(refund_id):
    if not isinstance(refund_id, str) or not refund_id.startswith(REFUND_PREFIX):
        raise ProviderRefundNotFound(refund_id)
    parts = refund_id.split("_")
    if len(parts) < 6:
        raise ProviderRefundNotFound(refund_id)
    amount_text, currency, presented = parts[2], parts[3], parts[-1]
    note_b64 = "_".join(parts[4:-1])
    if (
        not amount_text.isdigit()
        or int(amount_text) <= 0
        or not _valid_currency(currency)
    ):
        raise ProviderRefundNotFound(refund_id)
    try:
        padding = "=" * ((4 - len(note_b64) % 4) % 4)
        note = base64.urlsafe_b64decode(note_b64 + padding).decode("utf-8")
    except (ValueError, UnicodeDecodeError, binascii.Error):
        raise ProviderRefundNotFound(refund_id) from None
    expected = _signature(f"refund:{note}|{amount_text}|{currency.upper()}")[:16]
    if not _same(presented, expected):
        raise ProviderRefundNotFound(refund_id)
    return int(amount_text), currency.upper(), note


class UATFakePaymentAdapter:
    """Deterministic, network-free ProviderAdapter for the benchmark stack."""

    __slots__ = ()

    def verify_payment_signature(self, payload):
        if not isinstance(payload, dict):
            raise ProviderSignatureRejected("malformed fake payment payload")
        gateway_order_id = payload.get("razorpay_order_id")
        payment_id = payload.get("razorpay_payment_id")
        signature = payload.get("razorpay_signature")
        if not all(
            isinstance(value, str) and value
            for value in (gateway_order_id, payment_id, signature)
        ):
            raise ProviderSignatureRejected("missing fake payment fields")
        try:
            embedded_order_id, _, _ = _parse_payment_id(payment_id)
        except Exception as exc:  # noqa: BLE001 - map any malformed id to rejection
            raise ProviderSignatureRejected("invalid fake payment id") from exc
        if embedded_order_id != gateway_order_id:
            raise ProviderSignatureRejected("fake payment/order mismatch")
        expected = payment_signature(gateway_order_id, payment_id)
        if not _same(signature, expected):
            raise ProviderSignatureRejected("invalid fake payment signature")
        return None

    def fetch_payment_record(self, payment_id):
        gateway_order_id, amount_minor, currency = _parse_payment_id(payment_id)
        return PaymentRecord(
            id=payment_id,
            gateway_order_id=gateway_order_id,
            amount_minor=amount_minor,
            currency=currency,
            status="captured",
            raw={
                "id": payment_id,
                "order_id": gateway_order_id,
                "amount": amount_minor,
                "currency": currency,
                "status": "captured",
            },
        )

    def create_order_intent(self, amount_minor, currency, receipt):
        if not _valid_amount(amount_minor) or not _valid_currency(currency):
            raise ProviderUnavailable("fake adapter received invalid intent inputs")
        match = _RECEIPT_RE.match(str(receipt))
        if match is None or int(match.group(2)) != amount_minor:
            raise ProviderUnavailable("fake adapter cannot mint this receipt")
        return ORDER_PREFIX + _signature(
            f"order:{receipt}:{amount_minor}:{currency.upper()}"
        )[:24]

    def fetch_order_intent_by_receipt(self, receipt, amount_minor, currency):
        if not _valid_amount(amount_minor) or not _valid_currency(currency):
            return None
        match = _RECEIPT_RE.match(str(receipt))
        if match is None or int(match.group(2)) != amount_minor:
            return None
        return ORDER_PREFIX + _signature(
            f"order:{receipt}:{amount_minor}:{currency.upper()}"
        )[:24]

    def create_refund(self, payment_id, amount_minor, idempotency_key):
        _, _, currency = _parse_payment_id(payment_id)
        if not _valid_amount(amount_minor):
            raise ProviderRefundRefused("fake refund amount must be positive minor units")
        if (
            not isinstance(idempotency_key, str)
            or not idempotency_key
            or len(idempotency_key) > _MAX_IDEMPOTENCY_KEY
        ):
            raise ProviderRefundRefused("fake refund idempotency key is invalid")
        note_b64 = (
            base64.urlsafe_b64encode(idempotency_key.encode("utf-8"))
            .decode("ascii")
            .rstrip("=")
        )
        signature = _signature(f"refund:{idempotency_key}|{amount_minor}|{currency}")[:16]
        refund_id = f"{REFUND_PREFIX}{amount_minor}_{currency}_{note_b64}_{signature}"
        if len(refund_id) > 100:
            raise ProviderRefundRefused("fake refund id exceeds storage width")
        return refund_id

    def fetch_refund(self, payment_id, refund_id):
        amount_minor, currency, note = _parse_refund_id(refund_id)
        return RefundRecord(
            id=refund_id,
            payment_id=payment_id,
            amount_minor=amount_minor,
            currency=currency,
            status="processed",
            raw={
                "id": refund_id,
                "payment_id": payment_id,
                "amount": amount_minor,
                "currency": currency,
                "status": "processed",
                "notes": {REFUND_ATTEMPT_NOTE: note},
            },
        )

    def verify_webhook_signature(self, raw_body, signature):
        if not isinstance(signature, str) or not isinstance(raw_body, bytes):
            return False
        expected = hmac.new(FIXTURE_KEY, raw_body, hashlib.sha256).hexdigest()
        return _same(expected, signature)
