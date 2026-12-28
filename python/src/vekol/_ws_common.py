"""What the two WebSocket adaptors share."""

from __future__ import annotations

from typing import Any, Mapping, Optional

from . import errors as E
from ._core import error_from_response

INSTALL_HINT = "Live speech-to-text needs the optional 'websockets' package: pip install 'vekol[realtime]'"


class WSClosed(Exception):
    """The connection is closed. ``code`` is the close code (1006 = no close frame)."""

    def __init__(self, code: int, reason: str = "") -> None:
        super().__init__(f"closed ({code})")
        self.code = code
        self.reason = reason


def missing() -> E.MissingDependencyError:
    return E.MissingDependencyError(INSTALL_HINT)


def closed_from(exc: Any) -> WSClosed:
    frame = getattr(exc, "rcvd", None)
    if frame is None:
        return WSClosed(1006)
    return WSClosed(int(getattr(frame, "code", 1006)), str(getattr(frame, "reason", "") or ""))


def refused(exc: Any, safe: str, api_key: Optional[str]) -> E.VekolError:
    """A handshake the server answered with a plain HTTP status (401, 403, 429, 503…)."""
    response = getattr(exc, "response", None)
    status = int(getattr(response, "status_code", 0) or 0)
    headers: Mapping[str, str] = {}
    try:
        headers = {str(k).lower(): str(v) for k, v in getattr(response, "headers").raw_items()}
    except Exception:  # noqa: BLE001 - header parsing must never mask the real error
        headers = {}
    body = getattr(response, "body", b"") or b""
    return error_from_response(status, headers, bytes(body)[:65536], "GET", safe, api_key)
