"""Checking webhook requests. Needs no client and no API key; standard library only."""

from __future__ import annotations

import hashlib
import hmac
import json
import re
import time
from typing import Any, List, Optional, Union

from . import errors as E
from . import types as T

__all__ = ["verify_webhook"]

#: Bodies above this size are refused unread: no Vekol event comes close.
MAX_BODY_BYTES = 5 * 1024 * 1024

_STAMP_RE = re.compile(r"^[0-9]{1,12}$")
_HEX_RE = re.compile(r"^[0-9a-fA-F]{2,256}$")


def verify_webhook(
    payload: Union[bytes, bytearray, memoryview, str],
    signature: Optional[str],
    secret: str,
    *,
    tolerance: float = 300,
    now: Optional[float] = None,
) -> T.WebhookEvent:
    """Check that a webhook request really came from Vekol, and return its event.

    Args:
        payload: The RAW request body, exactly as it arrived (``bytes``, or the ``str`` it
            decodes to). Not a parsed dict, and not ``json.dumps`` of one: the signature
            is over the bytes that were sent.
        signature: The ``X-Vekol-Signature`` header: ``t=<unix seconds>,v1=<hex>``.
        secret: Your webhook signing secret (``whsec_…``, from the developer page).
        tolerance: How far the signature's time stamp may be from now, in seconds
            (default 300), so a recorded request cannot be played back later.
        now: The current time as seconds since 1970 (for tests). Default ``time.time()``.

    Raises:
        WebhookVerificationError: the signature is missing, malformed or wrong, its time
            stamp is outside the tolerance, or the body is not a JSON event.
    """
    if not isinstance(secret, str) or not secret:
        raise ValueError("verify_webhook needs your webhook signing secret (whsec_…)")
    if isinstance(tolerance, bool) or not isinstance(tolerance, (int, float)) or not 0 < tolerance < float("inf"):
        raise ValueError("tolerance must be a positive number of seconds")
    if isinstance(payload, str):
        raw = payload.encode("utf-8")
    elif isinstance(payload, (bytes, bytearray, memoryview)):
        raw = bytes(payload)
    else:
        raise TypeError("verify_webhook needs the RAW request body (bytes or str), not a parsed object")
    if len(raw) > MAX_BODY_BYTES:
        raise E.WebhookVerificationError("The webhook body is too large.")
    if not isinstance(signature, str) or not signature or len(signature) > 1024:
        raise E.WebhookVerificationError("The X-Vekol-Signature header is missing.")

    stamp: Optional[str] = None
    candidates: List[bytes] = []
    for part in signature.split(","):
        name, sep, value = part.partition("=")
        name, value = name.strip(), value.strip()
        if not sep:
            continue
        if name == "t" and stamp is None:
            stamp = value
        elif name == "v1" and len(value) % 2 == 0 and _HEX_RE.match(value) and len(candidates) < 8:
            candidates.append(bytes.fromhex(value))
    if stamp is None or not _STAMP_RE.match(stamp) or not candidates:
        raise E.WebhookVerificationError(
            "The X-Vekol-Signature header is malformed (expected t=<seconds>,v1=<hex>)."
        )

    expected = hmac.new(secret.encode("utf-8"), stamp.encode("ascii") + b"." + raw, hashlib.sha256).digest()
    good = False
    for candidate in candidates:  # every candidate is compared, in constant time
        if hmac.compare_digest(expected, candidate):
            good = True
    if not good:
        raise E.WebhookVerificationError("The webhook signature does not match.")

    # Only now — the signature is good — does the time stamp mean anything.
    current = time.time() if now is None else float(now)
    if not abs(current - int(stamp)) <= tolerance:
        raise E.WebhookVerificationError(
            f"The webhook time stamp is outside the tolerance of {tolerance:g} seconds "
            "(an old request played back, or a wrong clock)."
        )

    try:
        event: Any = json.loads(raw.decode("utf-8"))
    except ValueError:
        raise E.WebhookVerificationError("The webhook body is not JSON.") from None
    if (
        not isinstance(event, dict)
        or not isinstance(event.get("id"), str)
        or not isinstance(event.get("type"), str)
        or not isinstance(event.get("createdAt"), str)
        or not isinstance(event.get("data"), dict)
    ):
        raise E.WebhookVerificationError("The webhook body is not a Vekol event.")
    return T.WebhookEvent(id=event["id"], type=event["type"], created_at=event["createdAt"], data=event["data"])
