"""asyncio WebSocket adaptor (optional dependency: websockets)."""

from __future__ import annotations

import asyncio
from typing import Any, Dict, Optional, Union

from . import errors as E
from ._core import USER_AGENT, safe_url
from ._ws_common import closed_from, missing, refused


class AsyncWSConn:
    def __init__(self, ws: Any) -> None:
        self._ws = ws

    @classmethod
    async def open(
        cls, url: str, headers: Dict[str, str], *, open_timeout: float, max_size: int, api_key: Optional[str]
    ) -> "AsyncWSConn":
        try:
            from websockets.asyncio.client import connect
            from websockets.exceptions import InvalidStatus
        except ImportError:
            raise missing() from None

        class _NoRedirect(connect):
            # Never follow a redirect: it could carry the Authorization header elsewhere.
            def process_redirect(self, exc: Exception) -> Any:
                return exc

        safe = safe_url(url)
        try:
            ws = await _NoRedirect(
                url,
                additional_headers=headers,
                user_agent_header=USER_AGENT,
                open_timeout=open_timeout,
                max_size=max_size,
            )
        except InvalidStatus as exc:
            raise refused(exc, safe, api_key) from None
        except (asyncio.TimeoutError, TimeoutError):
            raise E.APITimeoutError("Timed out opening the live session.", method="GET", url=safe) from None
        except Exception as exc:  # noqa: BLE001 - OSError, InvalidHandshake, SecurityError, …
            raise E.APIConnectionError(
                f"Could not open the live session ({type(exc).__name__}).", method="GET", url=safe
            ) from None
        return cls(ws)

    async def send(self, data: Union[str, bytes]) -> None:
        from websockets.exceptions import ConnectionClosed

        try:
            await self._ws.send(data)
        except ConnectionClosed as exc:
            raise closed_from(exc) from None

    async def recv(self, timeout: Optional[float] = None) -> Union[str, bytes]:
        from websockets.exceptions import ConnectionClosed

        try:
            if timeout is None:
                message = await self._ws.recv()
            else:
                message = await asyncio.wait_for(self._ws.recv(), timeout)
            # Checked, not assumed: the library's declared type differs between versions.
            if isinstance(message, (str, bytes)):
                return message
            raise TypeError("unexpected WebSocket message type")
        except ConnectionClosed as exc:
            raise closed_from(exc) from None
        except (asyncio.TimeoutError, TimeoutError):
            raise E.APITimeoutError("No message from the live session in time.") from None

    async def close(self, code: int = 1000) -> None:
        try:
            await self._ws.close(code)
        except Exception:  # noqa: BLE001 - closing must never raise
            pass
