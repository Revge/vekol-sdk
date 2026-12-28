"""Blocking WebSocket adaptor (optional dependency: websockets)."""

from __future__ import annotations

from typing import Any, Dict, Optional, Union

from . import errors as E
from ._core import USER_AGENT, safe_url
from ._ws_common import closed_from, missing, refused


class WSConn:
    def __init__(self, ws: Any) -> None:
        self._ws = ws

    @classmethod
    def open(
        cls, url: str, headers: Dict[str, str], *, open_timeout: float, max_size: int, api_key: Optional[str]
    ) -> "WSConn":
        try:
            from websockets.exceptions import InvalidStatus
            from websockets.sync.client import connect
        except ImportError:
            raise missing() from None

        safe = safe_url(url)
        try:
            # The blocking client never follows redirects.
            ws = connect(
                url,
                additional_headers=headers,
                user_agent_header=USER_AGENT,
                open_timeout=open_timeout,
                max_size=max_size,
            )
        except InvalidStatus as exc:
            raise refused(exc, safe, api_key) from None
        except TimeoutError:
            raise E.APITimeoutError("Timed out opening the live session.", method="GET", url=safe) from None
        except Exception as exc:  # noqa: BLE001 - OSError, InvalidHandshake, …
            raise E.APIConnectionError(
                f"Could not open the live session ({type(exc).__name__}).", method="GET", url=safe
            ) from None
        return cls(ws)

    def send(self, data: Union[str, bytes]) -> None:
        from websockets.exceptions import ConnectionClosed

        try:
            self._ws.send(data)
        except ConnectionClosed as exc:
            raise closed_from(exc) from None

    def recv(self, timeout: Optional[float] = None) -> Union[str, bytes]:
        from websockets.exceptions import ConnectionClosed

        try:
            return self._ws.recv(timeout)  # type: ignore[no-any-return]
        except ConnectionClosed as exc:
            raise closed_from(exc) from None
        except TimeoutError:
            raise E.APITimeoutError("No message from the live session in time.") from None

    def close(self, code: int = 1000) -> None:
        try:
            self._ws.close(code)
        except Exception:  # noqa: BLE001 - closing must never raise
            pass
