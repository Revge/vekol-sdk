"""Shared logic with no network I/O: validation, masking, parsing, retry maths."""

from __future__ import annotations

import io
import json
import mimetypes
import os
import random
import re
import uuid
from email.utils import parsedate_to_datetime
from datetime import datetime, timezone
from typing import IO, Any, Callable, Dict, List, Mapping, Optional, Sequence, Tuple, Union
from urllib.parse import parse_qsl, quote, urlencode, urlsplit, urlunsplit

from . import errors as E
from . import types as T
from ._version import __version__

DEFAULT_BASE_URL = "https://api.vekol.krd"
USER_AGENT = f"vekol-python/{__version__}"
LOCAL_HOSTS = frozenset({"localhost", "127.0.0.1", "::1"})

MIB = 1024 * 1024
MAX_JSON_BYTES = 16 * MIB  # any JSON answer
MAX_ERROR_BYTES = 64 * 1024  # an error body
MAX_TEXT_BYTES = 16 * MIB  # srt / vtt / txt
MAX_AUDIO_BYTES = 256 * MIB  # one synthesized clip held in memory / one TTS stream
MAX_DOWNLOAD_BYTES = 4 * 1024 * MIB  # a dubbed file streamed to disk
MAX_CHUNK_BYTES = 8 * MIB  # the server's chunk size for chunked uploads
SINGLE_UPLOAD_LIMIT = 90 * MIB  # larger files go through the chunked upload
MAX_IN_MEMORY_UPLOAD = 95 * MIB  # a non-seekable stream is read into memory up to this
WS_MAX_MESSAGE_BYTES = 1 * MIB  # largest server message accepted on a live session
WS_AUDIO_FRAME_BYTES = 32 * 1024  # audio is sent in frames of at most this (limit: 64 KB)

FileInput = Union[str, "os.PathLike[str]", bytes, bytearray, memoryview, IO[bytes]]
ProgressCallback = Callable[[int, int], None]

_KEY_RE = re.compile(r"vk_[A-Za-z0-9]+_[A-Za-z0-9_\-]{6,}")
_SAFE_ID_RE = re.compile(r"^[A-Za-z0-9_\-]{1,128}$")
_SECRET_PARAMS = frozenset({"token", "key", "api_key", "apikey", "signature", "sig", "access_token"})


# ------------------------------------------------------------------ secrets


def mask_key(key: str) -> str:
    """``vk_live_abcdefgh…wxyz`` → ``vk_live_…wxyz``. Never shows more than 4 secret chars."""
    if not key or len(key) < 16:
        return "…"
    m = re.match(r"^(vk_[A-Za-z0-9]+_)", key)
    prefix = m.group(1) if m else ""
    return f"{prefix}…{key[-4:]}"


def redact(text: str, api_key: Optional[str] = None) -> str:
    """Remove anything that looks like an API key from a text shown to the user."""
    if not text:
        return text
    if api_key and api_key in text:
        text = text.replace(api_key, mask_key(api_key))
    return _KEY_RE.sub(lambda m: mask_key(m.group(0)), text)


def safe_url(url: str) -> str:
    """A URL fit for an error message: no userinfo, secret query values replaced."""
    try:
        parts = urlsplit(url)
    except ValueError:
        return "<invalid url>"
    host = parts.hostname or ""
    if ":" in host:
        host = f"[{host}]"
    try:
        port = parts.port
    except ValueError:
        port = None
    netloc = f"{host}:{port}" if port else host
    query = ""
    if parts.query:
        pairs = parse_qsl(parts.query, keep_blank_values=True)
        query = urlencode([(k, "***" if k.lower() in _SECRET_PARAMS else v) for k, v in pairs], safe="*")
    return urlunsplit((parts.scheme, netloc, parts.path, query, ""))


def validate_api_key(value: Any) -> str:
    key: str = value if isinstance(value, str) else ""
    if not key.strip():
        raise E.VekolError(
            "No API key. Pass api_key=... or set the VEKOL_API_KEY environment variable "
            "(create a key at https://vekol.krd/developer)."
        )
    key = key.strip()
    if not key.isascii() or any(c.isspace() or ord(c) < 0x21 or ord(c) == 0x7F for c in key):
        raise E.VekolError("The API key contains characters that are not allowed.")
    return key


# --------------------------------------------------------------------- URLs


def validate_base_url(url: Any) -> Tuple[str, str, bool]:
    """Return ``(normalized url, hostname, is_local)`` or raise.

    https is required; plain http is accepted only for localhost / 127.0.0.1 / ::1.
    """
    if not isinstance(url, str) or not url.strip():
        raise E.VekolError("base_url must be a non-empty string.")
    try:
        parts = urlsplit(url.strip())
        _ = parts.port
    except ValueError:
        raise E.VekolError("base_url is not a valid URL.") from None
    host = (parts.hostname or "").lower()
    if not host:
        raise E.VekolError("base_url must include a host, e.g. https://api.vekol.krd")
    if parts.username is not None or parts.password is not None:
        raise E.VekolError("base_url must not contain a user name or password.")
    if parts.query or parts.fragment:
        raise E.VekolError("base_url must not contain a query string or a fragment.")
    local = host in LOCAL_HOSTS
    if parts.scheme != "https" and not (parts.scheme == "http" and local):
        raise E.VekolError(
            "base_url must use https (plain http is accepted only for localhost / 127.0.0.1). "
            "The API key would otherwise travel unencrypted."
        )
    return urlunsplit((parts.scheme, parts.netloc, parts.path.rstrip("/"), "", "")), host, local


def ws_url(base_url: str, path: str, params: Mapping[str, str]) -> str:
    parts = urlsplit(base_url)
    scheme = "wss" if parts.scheme == "https" else "ws"
    return urlunsplit((scheme, parts.netloc, parts.path + path, urlencode(params), ""))


def check_download_url(url: Any, base_host: str, base_is_local: bool, extra_hosts: Sequence[str]) -> str:
    """Validate a server-provided file link before fetching it."""
    if not isinstance(url, str) or not url:
        raise E.VekolError("The job has no file link (it is not finished, or the result expired).")
    try:
        parts = urlsplit(url)
        _ = parts.port
    except ValueError:
        raise E.VekolError("The file link returned by the API is not a valid URL.") from None
    host = (parts.hostname or "").lower()
    allowed = {base_host} | {h.lower() for h in extra_hosts}
    if not host or host not in allowed:
        raise E.VekolError(
            f"Refusing to download from an unexpected host ({host or 'none'}). "
            "Pass download_hosts=[...] to the client to allow it."
        )
    if parts.username is not None or parts.password is not None:
        raise E.VekolError("Refusing a file link that carries a user name or password.")
    if parts.scheme != "https" and not (parts.scheme == "http" and host in LOCAL_HOSTS and base_is_local):
        raise E.VekolError("Refusing to download over an unencrypted connection.")
    return url


IDEMPOTENCY_CODES = frozenset(
    {"IDEMPOTENCY_IN_PROGRESS", "IDEMPOTENCY_KEY_REUSED", "IDEMPOTENCY_NOT_REPLAYABLE"}
)
NOT_REPLAYABLE = (
    "A request with this idempotency key already completed and was charged, and its answer "
    "(audio, or a very large result) cannot be sent a second time. Nothing was charged now. "
    "To get the result, send a new request with a new idempotency key — that one is charged."
)
NOT_REPLAYABLE_AFTER_RETRY = (
    "The first attempt of this call completed and was charged, but its answer (audio, or a very "
    "large result) was lost with the connection and the server cannot send it again. The retry "
    "was not charged. To get the result, make the call again — a new request with a new "
    "idempotency key, which is charged."
)
_IDEMPOTENCY_KEY_RE = re.compile(r"^[A-Za-z0-9_\-:.]{8,128}$")


def idempotency_key(value: Any) -> str:
    """The caller's key, validated — or a fresh random one when ``None``."""
    if value is None:
        return uuid.uuid4().hex
    if not isinstance(value, str) or not _IDEMPOTENCY_KEY_RE.match(value):
        raise ValueError("idempotency_key must be 8 to 128 characters of A-Z a-z 0-9 _ - : .")
    return value


def replayed(headers: Mapping[str, str]) -> bool:
    """True when the server answered from a stored result (``Idempotent-Replayed: true``)."""
    return (headers.get("idempotent-replayed") or "").strip().lower() == "true"


def meta(headers: Mapping[str, str]) -> Tuple[Optional[int], Optional[int], bool]:
    charged, balance = credits(headers)
    return charged, balance, replayed(headers)


class _Free:
    """Marks a call that costs nothing (no spending-limit header is sent)."""


FREE: Any = _Free()


def max_credits(value: Any) -> Optional[int]:
    """Validate a spending limit: ``None`` (no limit) or a positive integer."""
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, int) or value < 1 or value > 10**12:
        raise ValueError("max_credits must be a positive integer (or None for no limit)")
    return int(value)


def path_id(value: Any, what: str = "id") -> str:
    """A caller-supplied id, made safe for use as ONE path segment."""
    text = str(value).strip() if value is not None else ""
    if not text or text in (".", ".."):
        raise ValueError(f"A {what} is required.")
    return quote(text, safe="")


def server_id(value: Any, what: str) -> str:
    """A server-supplied id that goes into a URL: strict alphabet only."""
    if not isinstance(value, str) or not _SAFE_ID_RE.match(value):
        raise E.APIResponseValidationError(f"The API returned an unusable {what}.")
    return value


# ------------------------------------------------------------------ headers


def int_header(headers: Mapping[str, str], name: str) -> Optional[int]:
    raw = headers.get(name)
    if raw is None:
        return None
    try:
        return int(float(raw.strip()))
    except (ValueError, OverflowError):
        return None


def credits(headers: Mapping[str, str]) -> Tuple[Optional[int], Optional[int]]:
    return int_header(headers, "x-vekol-credits-charged"), int_header(headers, "x-vekol-credits-balance")


def retry_after(headers: Mapping[str, str]) -> Optional[float]:
    """Seconds to wait, from ``Retry-After`` and/or the ``RateLimit`` reset (the smaller one)."""
    found = []
    raw = headers.get("retry-after")
    if raw:
        raw = raw.strip()
        try:
            found.append(float(raw))
        except ValueError:
            try:
                when = parsedate_to_datetime(raw)
                if when.tzinfo is None:
                    when = when.replace(tzinfo=timezone.utc)
                found.append((when - datetime.now(timezone.utc)).total_seconds())
            except (TypeError, ValueError, OverflowError):
                pass
    for name in ("ratelimit", "ratelimit-reset"):
        raw = headers.get(name)
        if not raw:
            continue
        m = re.search(r"reset\s*=\s*(\d+)", raw) if name == "ratelimit" else re.match(r"\s*(\d+)\s*$", raw)
        if m:
            found.append(float(m.group(1)))
    good = [v for v in found if v == v and 0 <= v < 86400]
    return min(good) if good else None


def backoff(attempt: int, base: float = 0.5, cap: float = 8.0) -> float:
    """Exponential backoff with full jitter in the upper half: attempt 0 → 0.25–0.5 s."""
    ceiling = min(cap, base * (2 ** max(0, attempt)))
    return float(ceiling * (0.5 + random.random() / 2))


# ------------------------------------------------------------------ parsing


def _loads(body: bytes) -> Any:
    try:
        return json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, ValueError, RecursionError):
        return None


def error_from_response(
    status: int, headers: Mapping[str, str], body: bytes, method: str, url: str, api_key: Optional[str] = None
) -> E.APIStatusError:
    payload = _loads(body) if body else None
    obj: Dict[str, Any] = payload if isinstance(payload, dict) else {}
    message = obj.get("message") if isinstance(obj.get("message"), str) else None
    code = obj.get("errorCode") if isinstance(obj.get("errorCode"), str) else None
    message = redact((message or f"HTTP {status}")[:2000], api_key)
    common: Dict[str, Any] = dict(status=status, error_code=code, method=method, url=url, body=obj or None)
    if 300 <= status < 400:
        return E.UnexpectedRedirectError(
            "The server answered with a redirect; the SDK does not follow redirects "
            "(a redirect could carry your API key to another host). Check base_url.",
            **common,
        )
    if status in (409, 422) and code == "IDEMPOTENCY_NOT_REPLAYABLE":
        return E.IdempotencyError(NOT_REPLAYABLE, **common)
    if status in (409, 422) and code in IDEMPOTENCY_CODES:
        return E.IdempotencyError(message, retry_after=retry_after(headers), **common)
    if status == 401:
        return E.AuthenticationError(message, **common)
    if status == 402:
        if code == "MAX_CREDITS_EXCEEDED":
            cost = obj.get("credits")
            would_cost: Optional[int] = None
            if isinstance(cost, (int, float)) and not isinstance(cost, bool) and 0 <= cost < 1e15:
                would_cost = int(cost)
            return E.MaxCreditsExceededError(message, credits=would_cost, **common)
        return E.InsufficientCreditsError(message, **common)
    if status == 403:
        return E.PermissionDeniedError(message, **common)
    if status == 404:
        return E.NotFoundError(message, **common)
    if status == 429:
        return E.RateLimitError(message, retry_after=retry_after(headers), **common)
    if status == 503 and obj.get("warming") is True:
        return E.EngineWarmingError(message, **common)
    if status >= 500:
        return E.ServerError(message, **common)
    if 400 <= status < 500:
        return E.BadRequestError(message, **common)
    return E.APIStatusError(message, **common)


def unwrap(body: bytes, method: str, url: str) -> Any:
    """``{"success": true, "data": …}`` → data."""
    payload = _loads(body)
    if not isinstance(payload, dict) or "data" not in payload or payload.get("success") is not True:
        if isinstance(payload, dict) and payload.get("success") is False:
            msg = payload.get("message")
            raise E.APIStatusError(
                redact(msg if isinstance(msg, str) else "The API reported a failure")[:2000],
                error_code=payload.get("errorCode") if isinstance(payload.get("errorCode"), str) else None,
                method=method,
                url=url,
                body=payload,
            )
        raise E.APIResponseValidationError(
            "The API answer is not the expected JSON envelope.", method=method, url=url
        )
    return payload["data"]


def expect_object(data: Any, method: str, url: str) -> Dict[str, Any]:
    if not isinstance(data, dict):
        raise E.APIResponseValidationError("The API answer has an unexpected shape.", method=method, url=url)
    return data


def parse_stream_event(raw: Any) -> Optional[T.STTStreamEvent]:
    """Validate one server message of a live session.

    Returns ``None`` for a message of an unknown ``type`` (ignored, so new server
    messages do not break old clients). Raises for anything that is not a JSON object
    with a string ``type``.
    """
    if isinstance(raw, (bytes, bytearray, memoryview)):
        raise E.APIResponseValidationError("Unexpected binary message on the live session.")
    if not isinstance(raw, str) or len(raw.encode("utf-8", "replace")) > WS_MAX_MESSAGE_BYTES:
        raise E.APIResponseValidationError("Unusable message on the live session.")
    try:
        msg = json.loads(raw)
    except (ValueError, RecursionError):
        raise E.APIResponseValidationError("The live session sent a message that is not JSON.") from None
    if not isinstance(msg, dict) or not isinstance(msg.get("type"), str):
        raise E.APIResponseValidationError("The live session sent a message without a type.")
    kind = msg["type"]
    if kind == "ready":
        return T.ReadyEvent(
            session_id=T._s(msg.get("sessionId")),
            sample_rate=T._i(msg.get("sampleRate"), 16000),
            language=T._s(msg.get("language")),
            max_seconds=T._i(msg.get("maxSeconds")),
        )
    if kind == "partial":
        return T.PartialEvent(utterance=T._i(msg.get("utterance")), text=T._s(msg.get("text")))
    if kind == "final":
        return T.FinalEvent(
            utterance=T._i(msg.get("utterance")),
            text=T._s(msg.get("text")),
            start=T._f(msg.get("start")),
            end=T._f(msg.get("end")),
        )
    if kind == "credits":
        return T.CreditsEvent(charged=T._i(msg.get("charged")), balance=T._i(msg.get("balance")))
    if kind == "error":
        return T.ErrorEvent(code=T._s(msg.get("code"), "unknown"), message=redact(T._s(msg.get("message")))[:2000])
    if kind == "closed":
        return T.ClosedEvent(seconds=T._f(msg.get("seconds")), credits=T._i(msg.get("credits")))
    return None


# ------------------------------------------------------------------ uploads


def _clean_name(name: str) -> str:
    name = os.path.basename(name.replace("\\", "/"))
    name = "".join(c for c in name if c.isprintable() and c not in '"\r\n')
    return name[:255] or "file"


class _Window:
    """The caller's file object from where it stood: offsets are relative to that point.

    The HTTP library rewinds a file to 0 and measures it by its descriptor; this view
    keeps both inside the part the caller meant to send, and is never closed.
    """

    def __init__(self, fh: IO[bytes], start: int, size: int) -> None:
        self._fh, self._start, self._size, self._pos = fh, start, size, 0
        fh.seek(start)

    def tell(self) -> int:
        return self._pos

    def seek(self, offset: int, whence: int = 0) -> int:
        base = 0 if whence == 0 else self._pos if whence == 1 else self._size
        self._pos = max(0, min(self._size, base + offset))
        self._fh.seek(self._start + self._pos)
        return self._pos

    def read(self, n: int = -1) -> bytes:
        left = self._size - self._pos
        if n is None or n < 0 or n > left:
            n = left
        if n <= 0:
            return b""
        data = self._fh.read(n)
        self._pos += len(data)
        return bytes(data)

    def close(self) -> None:
        pass


class Upload:
    """One file to send: a path, bytes, or a binary file object."""

    def __init__(self, source: FileInput, filename: Optional[str] = None, default_name: str = "file") -> None:
        self._path: Optional[str] = None
        self._data: Optional[bytes] = None
        self._fh: Optional[IO[bytes]] = None
        self._start = 0
        if isinstance(source, (bytes, bytearray, memoryview)):
            self._data = bytes(source)
            self.size = len(self._data)
            guessed = default_name
        elif isinstance(source, (str, os.PathLike)):
            self._path = os.fspath(source)
            if not os.path.isfile(self._path):
                raise FileNotFoundError(f"No such file: {self._path}")
            self.size = os.path.getsize(self._path)
            guessed = self._path
        elif hasattr(source, "read"):
            fh = source
            seekable = False
            try:
                seekable = bool(fh.seekable())
            except (AttributeError, OSError, ValueError):
                seekable = False
            if seekable:
                self._fh = fh
                self._start = fh.tell()
                fh.seek(0, io.SEEK_END)
                self.size = fh.tell() - self._start
                fh.seek(self._start)
            else:
                data = fh.read(MAX_IN_MEMORY_UPLOAD + 1)
                if not isinstance(data, (bytes, bytearray)):
                    raise TypeError("The file object must be opened in binary mode.")
                if len(data) > MAX_IN_MEMORY_UPLOAD:
                    raise ValueError("A stream this large cannot be read into memory — pass a file path.")
                self._data = bytes(data)
                self.size = len(self._data)
            raw_name = getattr(fh, "name", None)
            guessed = raw_name if isinstance(raw_name, str) else default_name
        else:
            raise TypeError("file must be a path, bytes, or a binary file object.")
        if self.size <= 0:
            raise ValueError("The file is empty.")
        self.name = _clean_name(filename or guessed)
        self.content_type = mimetypes.guess_type(self.name)[0] or "application/octet-stream"

    def open(self) -> IO[bytes]:
        """A reader positioned at the start (called once per attempt)."""
        if self._data is not None:
            return io.BytesIO(self._data)
        if self._path is not None:
            return open(self._path, "rb")
        assert self._fh is not None
        # Raises OSError / ValueError when the caller's file can no longer be rewound.
        return _Window(self._fh, self._start, self.size)  # type: ignore[return-value]

    def release(self, fh: Optional[IO[bytes]]) -> None:
        """Close a reader from ``open()`` — never the caller's own file object."""
        if fh is not None:
            try:
                fh.close()
            except OSError:
                pass


def chunk_size(value: Any) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < 1:
        return MAX_CHUNK_BYTES
    return int(min(value, MAX_CHUNK_BYTES))


def language_list(value: Any) -> Optional[List[str]]:
    if value is None:
        return None
    items = value.split(",") if isinstance(value, str) else list(value)
    out = [str(v).strip() for v in items if str(v).strip()]
    return out or None
