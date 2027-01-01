"""The asynchronous Vekol client.

This file is the source of truth: ``scripts/unasync.py`` generates the blocking
client (``vekol/_sync/client.py``) from it. Edit here, then run the script.
"""

from __future__ import annotations

import asyncio
import os
import time
from typing import Any, Callable, Dict, List, Mapping, Optional, Sequence, Union, overload, Literal

import httpx

from .. import _core as core
from .. import errors as E
from .. import types as T
from .._core import FileInput, ProgressCallback, Upload
from .realtime import AsyncSTTStream


class _Raw:
    __slots__ = ("status", "headers", "body", "url")

    def __init__(self, status: int, headers: Mapping[str, str], body: bytes, url: str) -> None:
        self.status = status
        self.headers = headers
        self.body = body
        self.url = url


class AsyncVekol:
    """Client for the Vekol API.

    Args:
        api_key: Your key (``vk_live_…``). Defaults to the ``VEKOL_API_KEY`` environment variable.
        base_url: Only for testing. Must be https, or http on localhost.
        timeout: Seconds to wait for the answer of a normal call (default 120).
        connect_timeout: Seconds to establish a connection (default 10).
        upload_timeout: Read/write timeout for calls that carry a file (default 600).
        max_retries: Automatic retries (default 2). Paid calls carry an ``Idempotency-Key`` (the
            same one on every retry), so they are retried too without a second charge. See
            "Retries" in the README for the exact rule.
        warming_timeout: How long to keep waiting while an engine starts (503 warming), in
            seconds (default 120, 0 = raise ``EngineWarmingError`` at once).
        warming_interval: Pause between two attempts while an engine starts (default 5).
        max_retry_after: Longest server-requested wait the client honours on a 429 before
            giving up and raising ``RateLimitError`` (default 60).
        download_hosts: Extra hosts result files may be downloaded from, besides the API host.
        max_credits: Default spending limit per paid call (a positive integer). A call that
            would cost more is refused with ``MaxCreditsExceededError`` and nothing is charged.
            Every paid method also takes ``max_credits=`` to set it for that call.
    """

    def __init__(
        self,
        api_key: Optional[str] = None,
        *,
        base_url: Optional[str] = None,
        timeout: float = 120.0,
        connect_timeout: float = 10.0,
        upload_timeout: float = 600.0,
        max_retries: int = 2,
        warming_timeout: float = 120.0,
        warming_interval: float = 5.0,
        max_retry_after: float = 60.0,
        download_hosts: Sequence[str] = (),
        max_credits: Optional[int] = None,
    ) -> None:
        self._api_key = core.validate_api_key(api_key if api_key is not None else os.environ.get("VEKOL_API_KEY"))
        self._base_url, self._host, self._local = core.validate_base_url(base_url or core.DEFAULT_BASE_URL)
        if isinstance(max_retries, bool) or not isinstance(max_retries, int) or max_retries < 0:
            raise ValueError("max_retries must be an integer >= 0")
        for name, value in (("timeout", timeout), ("connect_timeout", connect_timeout), ("upload_timeout", upload_timeout)):
            if not isinstance(value, (int, float)) or isinstance(value, bool) or value <= 0:
                raise ValueError(f"{name} must be a positive number of seconds")
        self._options: Dict[str, Any] = dict(
            base_url=self._base_url,
            timeout=float(timeout),
            connect_timeout=float(connect_timeout),
            upload_timeout=float(upload_timeout),
            max_retries=max_retries,
            warming_timeout=max(0.0, float(warming_timeout)),
            warming_interval=max(0.0, float(warming_interval)),
            max_retry_after=max(0.0, float(max_retry_after)),
            download_hosts=tuple(str(h) for h in download_hosts),
            max_credits=core.max_credits(max_credits),
        )
        self._backoff_base = 0.5
        self._in_progress_timeout = 60.0
        self._single_upload_limit = core.SINGLE_UPLOAD_LIMIT
        self._closed = False
        # TLS verification is always on and redirects are never followed: there is
        # deliberately no switch for either.
        self._http = httpx.AsyncClient(
            follow_redirects=False,
            verify=True,
            headers={"User-Agent": core.USER_AGENT, "Accept": "application/json"},
        )
        self.tts = AsyncTTS(self)
        self.voices = AsyncVoices(self)
        self.stt = AsyncSTT(self)
        self.subtitles = AsyncSubtitles(self)
        self.dub = AsyncDub(self)

    # ------------------------------------------------------------ lifecycle

    def __repr__(self) -> str:
        return f"{type(self).__name__}(api_key='{core.mask_key(self._api_key)}', base_url='{self._base_url}')"

    __str__ = __repr__

    def __getstate__(self) -> Any:
        raise TypeError("A Vekol client holds an API key and cannot be pickled.")

    @property
    def base_url(self) -> str:
        return self._base_url

    def with_options(self, **overrides: Any) -> "AsyncVekol":
        """A new client with the same key and some settings changed (e.g. ``timeout=300``)."""
        unknown = set(overrides) - (set(self._options) - {"base_url"})
        if unknown:
            raise TypeError(f"Unknown option(s): {', '.join(sorted(unknown))}")
        options = {**self._options, **overrides}
        clone = type(self)(self._api_key, **options)
        clone._backoff_base = self._backoff_base
        clone._in_progress_timeout = self._in_progress_timeout
        clone._single_upload_limit = self._single_upload_limit
        return clone

    async def close(self) -> None:
        """Close the connections. The client cannot be used afterwards."""
        self._closed = True
        await self._http.aclose()

    async def __aenter__(self) -> "AsyncVekol":
        return self

    async def __aexit__(self, *exc: Any) -> None:
        await self.close()

    # ------------------------------------------------------------- language

    async def translate(
        self,
        text: str,
        *,
        target: str,
        source: Optional[str] = None,
        max_credits: Optional[int] = None,
        idempotency_key: Optional[str] = None,
    ) -> T.TextResult:
        """Translate ``text`` into ``target`` (a code such as ``ckb``, ``en``, ``ar``)."""
        body: Dict[str, Any] = {"text": text, "target": target}
        if source is not None:
            body["source"] = source
        return await self._text_result("/v1/translate", json_body=body, spend=max_credits, idem=idempotency_key)

    async def spell(
        self, text: str, *, max_credits: Optional[int] = None, idempotency_key: Optional[str] = None
    ) -> T.TextResult:
        """Correct the spelling of Kurdish text."""
        return await self._text_result("/v1/spell", json_body={"text": text}, spend=max_credits, idem=idempotency_key)

    async def grammar(
        self, text: str, *, max_credits: Optional[int] = None, idempotency_key: Optional[str] = None
    ) -> T.TextResult:
        """Correct the grammar of Kurdish text."""
        return await self._text_result("/v1/grammar", json_body={"text": text}, spend=max_credits, idem=idempotency_key)

    async def ocr(
        self,
        image: FileInput,
        *,
        filename: Optional[str] = None,
        max_credits: Optional[int] = None,
        idempotency_key: Optional[str] = None,
    ) -> T.TextResult:
        """Read the Kurdish text in an image (png, jpg, webp)."""
        upload = Upload(image, filename, default_name="image.png")
        return await self._text_result("/v1/ocr", upload=upload, upload_field="image", spend=max_credits, idem=idempotency_key)

    async def _text_result(self, path: str, **kwargs: Any) -> T.TextResult:
        raw = await self._request("POST", path, **kwargs)
        data = core.expect_object(core.unwrap(raw.body, "POST", raw.url), "POST", raw.url)
        charged, balance = core.credits(raw.headers)
        return T.TextResult(result=T._s(data.get("result")), credits_charged=charged, credits_balance=balance, replayed=core.replayed(raw.headers))

    # ------------------------------------------------------------ transport

    def _headers(self, auth: bool, accept: Optional[str]) -> Dict[str, str]:
        headers: Dict[str, str] = {}
        if auth:
            headers["Authorization"] = f"Bearer {self._api_key}"
        if accept:
            headers["Accept"] = accept
        return headers

    def _timeout(self, is_upload: bool) -> httpx.Timeout:
        o = self._options
        read = o["upload_timeout"] if is_upload else o["timeout"]
        return httpx.Timeout(connect=o["connect_timeout"], read=read, write=read, pool=o["connect_timeout"])

    async def _read(self, resp: httpx.Response, cap: int, method: str, safe: str, truncate: bool = False) -> bytes:
        """Read a body, never holding more than ``cap`` bytes."""
        declared = core.int_header(resp.headers, "content-length")
        if declared is not None and declared > cap and not truncate:
            raise E.APIResponseValidationError("The answer is larger than the SDK accepts.", method=method, url=safe)
        buf = bytearray()
        async for piece in resp.aiter_bytes():
            buf += piece
            if len(buf) > cap:
                if truncate:
                    return bytes(buf[:cap])
                raise E.APIResponseValidationError(
                    "The answer is larger than the SDK accepts.", method=method, url=safe
                )
        return bytes(buf)

    async def _request(
        self,
        method: str,
        path: str = "",
        *,
        params: Optional[Mapping[str, Any]] = None,
        json_body: Any = None,
        content: Optional[bytes] = None,
        form: Optional[Mapping[str, str]] = None,
        upload: Optional[Upload] = None,
        upload_field: str = "file",
        idempotent: Optional[bool] = None,
        stream: bool = False,
        cap: int = core.MAX_JSON_BYTES,
        accept: Optional[str] = None,
        absolute_url: Optional[str] = None,
        auth: bool = True,
        spend: Any = core.FREE,
        idem: Any = core.FREE,
    ) -> Any:
        """Send one API call with the retry rule (see README "Retries").

        The rule, per failure:

        - nothing was sent (connect error), 429, 503 warming: every call is tried again;
        - timeout / broken connection after sending, 5xx, 408: tried again when the call is
          ``idempotent`` (reads, deletes, upload chunks) or keyed (``idem`` — a paid call,
          sent with one ``Idempotency-Key`` that stays the same on every attempt);
        - 409 ``IDEMPOTENCY_IN_PROGRESS``: waited out for up to ``_in_progress_timeout`` s;
        - other 4xx, 3xx, 422 ``IDEMPOTENCY_KEY_REUSED``, 409 ``IDEMPOTENCY_NOT_REPLAYABLE``: raised;
        - an upload whose source can no longer be rewound is not sent again.

        Returns a ``_Raw`` (body read, capped) or, with ``stream=True``, the open
        ``httpx.Response`` of a 2xx answer — the caller must close it.
        """
        if self._closed:
            raise E.VekolError("This client is closed.")
        url = absolute_url if absolute_url is not None else self._base_url + path
        safe = core.safe_url(url)
        if idempotent is None:
            idempotent = method in ("GET", "HEAD", "DELETE")
        is_upload = upload is not None or content is not None
        o = self._options
        # A paid call passes spend=<its max_credits or None>; None falls back to the client's default.
        limit: Optional[int] = None
        if spend is not core.FREE:
            limit = core.max_credits(spend)
            if limit is None:
                limit = o["max_credits"]
        # A keyed call passes idem=<its idempotency_key or None>. The key is fixed HERE, once,
        # so every retry of this call carries the same one and the server charges it once.
        key: Optional[str] = None if idem is core.FREE else core.idempotency_key(idem)
        repeatable = idempotent or key is not None
        attempt = 0
        warming_since: Optional[float] = None
        busy_since: Optional[float] = None
        last_error: Optional[E.VekolError] = None

        while True:
            reader = None
            resp: Optional[httpx.Response] = None
            keep_open = False
            error: E.VekolError
            try:
                headers = self._headers(auth, accept)
                if limit is not None:
                    headers["X-Vekol-Max-Credits"] = str(limit)
                if key is not None:
                    headers["Idempotency-Key"] = key
                kwargs: Dict[str, Any] = {}
                if upload is not None:
                    try:
                        reader = upload.open()
                    except (OSError, ValueError):
                        # A retry must send the SAME bytes. If the source cannot be rewound,
                        # give up with the error of the attempt that failed.
                        if last_error is not None:
                            last_error.idempotency_key = key
                            raise last_error from None
                        raise
                    kwargs["files"] = {upload_field: (upload.name, reader, upload.content_type)}
                    if form:
                        kwargs["data"] = dict(form)
                elif json_body is not None:
                    kwargs["json"] = json_body
                elif content is not None:
                    kwargs["content"] = content
                    headers["Content-Type"] = "application/octet-stream"
                request = self._http.build_request(
                    method, url, params=params, headers=headers, timeout=self._timeout(is_upload), **kwargs
                )
                resp = await self._http.send(request, stream=True)
                status = resp.status_code
                if 200 <= status < 300:
                    if stream:
                        keep_open = True
                        return resp
                    body = await self._read(resp, cap, method, safe)
                    return _Raw(status, resp.headers, body, safe)
                body = await self._read(resp, core.MAX_ERROR_BYTES, method, safe, truncate=True)
                error = core.error_from_response(status, resp.headers, body, method, safe, self._api_key)
            except httpx.TimeoutException as exc:
                not_sent = isinstance(exc, (httpx.ConnectTimeout, httpx.PoolTimeout))
                error = E.APITimeoutError(
                    f"The request timed out ({type(exc).__name__}).", request_sent=not not_sent, method=method, url=safe
                )
            except httpx.TransportError as exc:
                not_sent = isinstance(exc, httpx.ConnectError)
                error = E.APIConnectionError(
                    f"Could not reach the API ({type(exc).__name__}).", request_sent=not not_sent, method=method, url=safe
                )
            finally:
                if upload is not None:
                    upload.release(reader)
                if resp is not None and not keep_open:
                    await resp.aclose()

            # ---- decide whether this failure may be tried again -------------------
            delay: Optional[float] = None
            if isinstance(error, E.EngineWarmingError):
                # Answered before any work or charge. Own budget, not counted as a retry.
                now = time.monotonic()
                if warming_since is None:
                    warming_since = now
                left = o["warming_timeout"] - (now - warming_since)
                if left > 0:
                    delay = min(o["warming_interval"], left)
            elif isinstance(error, E.IdempotencyError):
                # KEY_REUSED and NOT_REPLAYABLE are final. IN_PROGRESS means the first request
                # with this key is still running: wait for it (own budget, not counted as a retry).
                if error.error_code == "IDEMPOTENCY_IN_PROGRESS" and key is not None:
                    now = time.monotonic()
                    if busy_since is None:
                        busy_since = now
                    left = self._in_progress_timeout - (now - busy_since)
                    if left > 0:
                        hint = 5.0 if error.retry_after is None else error.retry_after
                        delay = min(max(hint, self._backoff_base), left)
                    else:
                        error = E.IdempotencyError(
                            f"The first request with this idempotency key was still running after "
                            f"{self._in_progress_timeout:g} s. It was not sent a second time; ask again "
                            "later with the same idempotency_key to get its answer.",
                            retry_after=error.retry_after,
                            status=error.status,
                            error_code=error.error_code,
                            method=method,
                            url=safe,
                            body=error.body,
                        )
                elif error.error_code == "IDEMPOTENCY_NOT_REPLAYABLE" and last_error is not None:
                    # Our own earlier attempt did finish on the server; only its answer was lost.
                    error.message = core.NOT_REPLAYABLE_AFTER_RETRY
                    error.args = (error.message,)
            elif attempt < o["max_retries"]:
                wait = core.backoff(attempt, self._backoff_base)
                if isinstance(error, E.RateLimitError):
                    # Refused by the limiter before the handler ran: nothing was charged.
                    wait = max(wait, error.retry_after or 0.0)
                    if wait <= o["max_retry_after"]:
                        delay = wait
                elif isinstance(error, E.APIConnectionError):
                    # Safe when nothing was sent; otherwise only for calls that are safe to repeat
                    # (reads, deletes, upload chunks) or that carry an idempotency key.
                    if not error.request_sent or repeatable:
                        delay = wait
                elif isinstance(error, E.APIStatusError) and repeatable:
                    if error.status is not None and (error.status >= 500 or error.status == 408):
                        delay = wait
                if delay is not None:
                    attempt += 1
            if delay is None:
                error.idempotency_key = key
                raise error
            last_error = error
            await asyncio.sleep(delay)

    async def _json(self, method: str, path: str, **kwargs: Any) -> Any:
        raw = await self._request(method, path, **kwargs)
        return core.unwrap(raw.body, method, raw.url), raw

    async def _chunked_upload(self, prefix: str, upload: Upload, on_progress: Optional[ProgressCallback]) -> str:
        """Send a file in pieces: start → chunks in order → the upload id."""
        data, raw = await self._json("POST", f"{prefix}/uploads", json_body={"name": upload.name, "size": upload.size})
        info = core.expect_object(data, "POST", raw.url)
        upload_id = core.server_id(info.get("uploadId"), "upload id")
        size = core.chunk_size(info.get("chunkSize"))
        sent = 0
        if on_progress:
            on_progress(0, upload.size)
        reader = upload.open()
        try:
            while sent < upload.size:
                piece = reader.read(min(size, upload.size - sent))
                if not piece:
                    raise E.VekolError("The file ended before its announced size (did it change during the upload?).")
                # Re-sending a stored chunk is a no-op on the server, so a chunk is safe to retry.
                data, raw = await self._json(
                    "POST",
                    f"{prefix}/uploads/{upload_id}/chunk",
                    params={"offset": sent},
                    content=bytes(piece),
                    idempotent=True,
                )
                received = core.expect_object(data, "POST", raw.url).get("received")
                expected = sent + len(piece)
                if isinstance(received, bool) or not isinstance(received, int) or received != expected:
                    raise E.APIResponseValidationError(
                        "The upload went out of step with the server; start it again.", method="POST", url=raw.url
                    )
                sent = expected
                if on_progress:
                    on_progress(sent, upload.size)
        finally:
            upload.release(reader)
        return upload_id

    async def _download(self, link: Any, path: T.PathLike, overwrite: bool) -> str:
        """Stream a result file to ``path``: checked link, no API key, ``.part`` then move."""
        url = core.check_download_url(link, self._host, self._local, self._options["download_hosts"])
        target = os.fspath(path)
        if not overwrite and os.path.exists(target):
            raise FileExistsError(target)
        partial = target + ".part"
        safe = core.safe_url(url)
        resp = await self._request(
            "GET", absolute_url=url, auth=False, stream=True, accept="*/*", idempotent=True
        )
        ok = False
        try:
            declared = core.int_header(resp.headers, "content-length")
            if declared is not None and declared > core.MAX_DOWNLOAD_BYTES:
                raise E.APIResponseValidationError("The file is larger than the SDK accepts.", method="GET", url=safe)
            written = 0
            with open(partial, "wb") as fh:
                async for piece in resp.aiter_bytes():
                    written += len(piece)
                    if written > core.MAX_DOWNLOAD_BYTES:
                        raise E.APIResponseValidationError(
                            "The file is larger than the SDK accepts.", method="GET", url=safe
                        )
                    fh.write(piece)
            if declared is not None and written != declared and "content-encoding" not in resp.headers:
                raise E.APIConnectionError("The download ended early.", method="GET", url=safe)
            ok = True
        except httpx.TimeoutException:
            raise E.APITimeoutError("The download stalled.", method="GET", url=safe) from None
        except httpx.TransportError:
            raise E.APIConnectionError("The download was interrupted.", method="GET", url=safe) from None
        finally:
            await resp.aclose()
            if not ok:
                try:
                    os.remove(partial)
                except OSError:
                    pass
        os.replace(partial, target)
        return target

    async def _wait(
        self,
        fetch: Callable[[], Any],
        finished: Callable[[Any], bool],
        what: str,
        timeout: float,
        poll_interval: float,
        max_poll_interval: float,
        on_update: Optional[Callable[[Any], None]],
    ) -> Any:
        deadline = time.monotonic() + timeout
        interval = max(0.0, poll_interval)
        while True:
            job = await fetch()
            if on_update:
                on_update(job)
            if job.status == "failed":
                raise E.JobFailedError(
                    core.redact(f"The {what} failed: {job.error or 'no reason given'}"), job=job
                )
            if finished(job):
                return job
            left = deadline - time.monotonic()
            if left <= 0:
                raise E.JobTimeoutError(
                    f"The {what} did not finish within {timeout:g} s (it is still running; call wait() again).",
                    job=job,
                )
            await asyncio.sleep(min(interval, left))
            interval = min(max(interval, 0.05) * 1.5, max(max_poll_interval, poll_interval))


# ====================================================================== TTS


class AsyncTTSStream:
    """Audio arriving in pieces. Use as a context manager and iterate, or call ``stream_to_file``."""

    def __init__(
        self,
        client: AsyncVekol,
        body: Dict[str, Any],
        max_credits: Optional[int] = None,
        idempotency_key: Optional[str] = None,
    ) -> None:
        self._client = client
        self._body = body
        self._max_credits = core.max_credits(max_credits)
        # One key for the life of this stream object: opening it is one logical call.
        self._idem = core.idempotency_key(idempotency_key)
        self._resp: Optional[httpx.Response] = None
        self._iter: Optional[Any] = None
        self._done = False
        self._safe = core.safe_url(client._base_url + "/v1/tts/stream")
        #: Set once the stream is open.
        self.content_type: Optional[str] = None
        self.sample_rate: Optional[int] = None
        self.credits_charged: Optional[int] = None
        self.credits_balance: Optional[int] = None
        self.replayed = False
        self.bytes_received = 0

    async def open(self) -> "AsyncTTSStream":
        """Send the request (done for you by ``with`` / iteration / ``stream_to_file``)."""
        if self._resp is None and not self._done:
            resp = await self._client._request(
                "POST",
                "/v1/tts/stream",
                json_body=self._body,
                stream=True,
                accept="*/*",
                spend=self._max_credits,
                idem=self._idem,
            )
            self._resp = resp
            self.content_type = resp.headers.get("content-type")
            self.sample_rate = core.int_header(resp.headers, "x-vekol-sample-rate")
            self.credits_charged, self.credits_balance, self.replayed = core.meta(resp.headers)
            self._iter = resp.aiter_bytes()
        return self

    async def close(self) -> None:
        """Stop early. Synthesis stops; the charge stays."""
        self._done = True
        if self._resp is not None:
            resp, self._resp = self._resp, None
            await resp.aclose()

    async def __aenter__(self) -> "AsyncTTSStream":
        return await self.open()

    async def __aexit__(self, *exc: Any) -> None:
        await self.close()

    def __aiter__(self) -> "AsyncTTSStream":
        return self

    async def __anext__(self) -> bytes:
        if self._done:
            raise StopAsyncIteration
        await self.open()
        assert self._iter is not None
        try:
            while True:
                piece = await self._iter.__anext__()
                if piece:
                    break
        except StopAsyncIteration:
            await self.close()
            raise
        except httpx.TimeoutException:
            await self.close()
            raise E.APITimeoutError("The audio stream stalled.", method="POST", url=self._safe) from None
        except httpx.TransportError:
            # The server cuts the connection when synthesis fails mid-way, and refunds the charge.
            await self.close()
            raise E.APIConnectionError(
                "The audio stream was cut before it finished (the server refunds a failed stream). "
                "It is not retried automatically.",
                method="POST",
                url=self._safe,
            ) from None
        self.bytes_received += len(piece)
        if self.bytes_received > core.MAX_AUDIO_BYTES:
            await self.close()
            raise E.APIResponseValidationError("The audio stream is larger than the SDK accepts.")
        return bytes(piece)

    async def stream_to_file(self, path: T.PathLike) -> str:
        """Write the audio to ``path`` as it arrives; returns the path.

        If the stream breaks, the partial file is left in place and the error is raised.
        """
        target = os.fspath(path)
        try:
            await self.open()
            with open(target, "wb") as fh:
                async for piece in self:
                    fh.write(piece)
        finally:
            await self.close()
        return target


def _tts_body(text: str, voice: Any, language: Any, quality: Any, speed: Any, fmt: Any = None) -> Dict[str, Any]:
    if not isinstance(text, str) or not text.strip():
        raise ValueError("text is required")
    body: Dict[str, Any] = {"text": text}
    if voice is not None:
        body["voice"] = str(voice)
    if language is not None:
        body["language"] = language
    if quality is not None:
        body["quality"] = quality
    if speed is not None:
        body["speed"] = speed
    if fmt is not None:
        body["format"] = fmt
    return body


class AsyncTTS:
    def __init__(self, client: AsyncVekol) -> None:
        self._client = client

    async def create(
        self,
        text: str,
        *,
        voice: Optional[Union[str, int]] = None,
        language: Optional[str] = None,
        quality: Optional[str] = None,
        speed: Optional[float] = None,
        max_credits: Optional[int] = None,
        idempotency_key: Optional[str] = None,
    ) -> T.TTSResult:
        """Synthesize ``text`` and return the whole clip (WAV).

        ``voice`` is a named voice (``aryan``, ``shilan``, ``baran``, ``grace``…) or a custom
        voice id; ``language`` is used when ``voice`` is omitted: ``ckb`` (Sorani, default) |
        ``kmr`` (Kurmanji; Latin letters — text in Arabic letters is converted) | ``bad``
        (Badini; Arabic letters) | ``ar`` | ``en`` | ``auto``. The Kurmanji voices (``baran``,
        ``serhad``, ``renas``, ``welat``, ``ciwan``, ``berfin``, ``zelal``) speak Badini when
        ``language="bad"`` is passed with them. ``quality`` is ``fast`` | ``balanced`` |
        ``high``; ``speed`` 0.5–2.0.
        """
        raw = await self._client._request(
            "POST",
            "/v1/tts",
            json_body=_tts_body(text, voice, language, quality, speed),
            cap=core.MAX_AUDIO_BYTES,
            accept="*/*",
            spend=max_credits, idem=idempotency_key,
        )
        charged, balance = core.credits(raw.headers)
        return T.TTSResult(
            audio=raw.body,
            content_type=raw.headers.get("content-type", "audio/wav"),
            duration_ms=core.int_header(raw.headers, "x-duration-ms"),
            credits_charged=charged,
            credits_balance=balance, replayed=core.replayed(raw.headers),
        )

    def stream(
        self,
        text: str,
        *,
        voice: Optional[Union[str, int]] = None,
        language: Optional[str] = None,
        quality: Optional[str] = None,
        speed: Optional[float] = None,
        format: Optional[str] = None,
        max_credits: Optional[int] = None,
        idempotency_key: Optional[str] = None,
    ) -> AsyncTTSStream:
        """Synthesize ``text`` and receive the audio sentence by sentence.

        ``format`` is ``mp3`` (default) | ``pcm`` | ``wav``. Nothing is sent until the
        returned stream is entered, iterated or written to a file.
        """
        return AsyncTTSStream(self._client, _tts_body(text, voice, language, quality, speed, format), max_credits, idempotency_key
        )


class AsyncVoices:
    def __init__(self, client: AsyncVekol) -> None:
        self._client = client

    async def create(
        self,
        name: str,
        *,
        gender: Optional[str] = None,
        age: Optional[str] = None,
        pitch: Optional[str] = None,
        accent: Optional[str] = None,
        max_credits: Optional[int] = None,
        idempotency_key: Optional[str] = None,
    ) -> T.Voice:
        """Design a voice from attributes (charged). Use ``str(voice.id)`` as ``voice`` in TTS."""
        if not isinstance(name, str) or not name.strip():
            raise ValueError("name is required")
        body: Dict[str, Any] = {"name": name}
        for key, value in (("gender", gender), ("age", age), ("pitch", pitch), ("accent", accent)):
            if value is not None:
                body[key] = value
        data, raw = await self._client._json("POST", "/v1/voices", json_body=body, spend=max_credits, idem=idempotency_key)
        d = core.expect_object(data, "POST", raw.url)
        charged, balance = core.credits(raw.headers)
        return T.Voice(
            id=T._i(d.get("id")),
            name=T._s(d.get("name")),
            type=T._s(d.get("type")),
            credits_charged=charged,
            credits_balance=balance, replayed=core.replayed(raw.headers),
            raw=d,
        )


# ====================================================================== STT


class AsyncSTT:
    def __init__(self, client: AsyncVekol) -> None:
        self._client = client

    async def _transcribe(
        self, path: str, upload: Upload, language: Optional[str], idempotent: bool, spend: Any, idem: Any
    ) -> T.Transcription:
        form = {"language": language} if language is not None else None
        data, raw = await self._client._json(
            "POST", path, upload=upload, upload_field="audio", form=form, idempotent=idempotent, spend=spend, idem=idem
        )
        d = core.expect_object(data, "POST", raw.url)
        charged, balance = core.credits(raw.headers)
        dur = d.get("durationMs")
        return T.Transcription(
            text=T._s(d.get("text")),
            duration_ms=T._i(dur) if isinstance(dur, (int, float)) and not isinstance(dur, bool) else None,
            credits_charged=charged,
            credits_balance=balance, replayed=core.replayed(raw.headers),
        )

    async def transcribe(
        self,
        file: FileInput,
        *,
        language: Optional[str] = None,
        filename: Optional[str] = None,
        max_credits: Optional[int] = None,
        idempotency_key: Optional[str] = None,
    ) -> T.Transcription:
        """Transcribe an audio file (up to 10 minutes).

        ``language``: ``ckb`` (Sorani, default) | ``kmr`` (Kurmanji) | ``bad`` (Badini) |
        ``ar`` | ``en``. There is no auto-detect: Kurmanji and Badini must be chosen.
        """
        return await self._transcribe(
            "/v1/stt", Upload(file, filename, default_name="audio.wav"), language, False, max_credits, idempotency_key
        )

    async def realtime(self, file: FileInput, *, filename: Optional[str] = None) -> T.Transcription:
        """Fast draft transcription of a short clip (``POST /v1/stt/realtime``, free, ≤ 8 MB).

        For a live microphone prefer ``stream()``.
        """
        return await self._transcribe(
            "/v1/stt/realtime", Upload(file, filename, default_name="audio.wav"), None, True, core.FREE, core.FREE
        )

    async def create_stream_token(self) -> T.StreamToken:
        """A one-time token (60 s) so a BROWSER can open a live session without the API key."""
        data, raw = await self._client._json("POST", "/v1/stt/stream/token")
        d = core.expect_object(data, "POST", raw.url)
        token = d.get("token")
        if not isinstance(token, str) or not token:
            raise E.APIResponseValidationError("The API returned no token.", method="POST", url=raw.url)
        return T.StreamToken(token=token, expires_in=T._i(d.get("expiresIn"), 60), url=T._s(d.get("url")))

    def stream(
        self,
        *,
        language: Optional[str] = None,
        partials: Optional[bool] = None,
        silence_ms: Optional[int] = None,
        token: Optional[str] = None,
        open_timeout: float = 10.0,
    ) -> AsyncSTTStream:
        """A live speech-to-text session (WebSocket). Needs ``pip install 'vekol[realtime]'``.

        Send raw PCM (signed 16-bit little-endian, 16 kHz, mono) at the speed of speech.
        ``language``: ``ckb`` (default) | ``kmr`` | ``bad`` | ``ar`` | ``en``.
        The API key travels in the handshake header; with ``token=`` the token is used
        instead and the key is not sent at all.
        """
        return AsyncSTTStream(
            self._client,
            language=language,
            partials=partials,
            silence_ms=silence_ms,
            token=token,
            open_timeout=open_timeout,
        )


# ================================================================ subtitles


class AsyncSubtitles:
    _PREFIX = "/v1/subtitles"

    def __init__(self, client: AsyncVekol) -> None:
        self._client = client

    async def upload(
        self, file: FileInput, *, filename: Optional[str] = None, on_progress: Optional[ProgressCallback] = None
    ) -> str:
        """Upload a file in 8 MB pieces and return its ``upload_id`` (for ``create(upload_id=…)``)."""
        return await self._client._chunked_upload(self._PREFIX, Upload(file, filename, default_name="media"), on_progress)

    async def create(
        self,
        file: Optional[FileInput] = None,
        *,
        upload_id: Optional[str] = None,
        language: Optional[str] = None,
        translate: Optional[Union[str, Sequence[str]]] = None,
        speakers: bool = False,
        keep_media: bool = False,
        filename: Optional[str] = None,
        chunked: Optional[bool] = None,
        on_progress: Optional[ProgressCallback] = None,
        max_credits: Optional[int] = None,
        idempotency_key: Optional[str] = None,
    ) -> T.SubtitleJob:
        """Start a subtitle project (a job — see ``wait``).

        ``file`` is a path, bytes or a binary file object; files above ~90 MB are sent
        through the chunked upload automatically (``chunked=True`` forces it).
        ``language`` is the spoken language (default: detect — but Kurmanji ``kmr`` and
        Badini ``bad`` are never detected: name them), ``translate`` the languages to
        translate into, ``speakers=True`` tells the speakers apart. ``keep_media=True``
        keeps the uploaded video for 72 hours so a video with burned-in subtitles can be
        made from it (``burn``).
        """
        core.max_credits(max_credits)  # fail before any upload starts
        idempotency_key = core.idempotency_key(idempotency_key)
        targets = core.language_list(translate)
        if (file is None) == (upload_id is None):
            raise ValueError("Pass exactly one of file or upload_id")
        if file is not None:
            up = Upload(file, filename, default_name="media")
            use_chunks = chunked if chunked is not None else up.size > self._client._single_upload_limit
            if not use_chunks:
                form: Dict[str, str] = {}
                if language is not None:
                    form["language"] = language
                if targets:
                    form["translate"] = ",".join(targets)
                if speakers:
                    form["speakers"] = "true"
                if keep_media:
                    form["keepMedia"] = "true"
                if on_progress:
                    on_progress(0, up.size)
                data, raw = await self._client._json("POST", self._PREFIX, upload=up, form=form, spend=max_credits, idem=idempotency_key)
                if on_progress:
                    on_progress(up.size, up.size)
                return T.SubtitleJob._from(core.expect_object(data, "POST", raw.url), *core.meta(raw.headers))
            upload_id = await self._client._chunked_upload(self._PREFIX, up, on_progress)
        body: Dict[str, Any] = {"uploadId": upload_id}
        if language is not None:
            body["language"] = language
        if targets:
            body["translate"] = targets
        if speakers:
            body["speakers"] = True
        if keep_media:
            body["keepMedia"] = True
        data, raw = await self._client._json("POST", self._PREFIX, json_body=body, spend=max_credits, idem=idempotency_key)
        return T.SubtitleJob._from(core.expect_object(data, "POST", raw.url), *core.meta(raw.headers))

    async def get(self, job_id: str) -> T.SubtitleJob:
        data, raw = await self._client._json("GET", f"{self._PREFIX}/{core.path_id(job_id)}")
        return T.SubtitleJob._from(core.expect_object(data, "GET", raw.url))

    async def list(self) -> List[T.SubtitleJob]:
        data, _ = await self._client._json("GET", self._PREFIX)
        return [T.SubtitleJob._from(item) for item in T._list(data)]

    @overload
    async def track(
        self, job_id: str, language: str = ..., *, format: Literal["json"] = ..., speakers: bool = ...
    ) -> T.SubtitleTrack: ...

    @overload
    async def track(
        self, job_id: str, language: str = ..., *, format: Literal["srt", "vtt", "txt"], speakers: bool = ...
    ) -> str: ...

    async def track(
        self, job_id: str, language: str = "original", *, format: str = "json", speakers: bool = False
    ) -> Union[T.SubtitleTrack, str]:
        """One language of a finished project.

        ``format="json"`` (default) returns a ``SubtitleTrack`` with timed cues;
        ``"srt"``, ``"vtt"`` and ``"txt"`` return the file's text. ``speakers=True`` leads
        each speaker's turn with their name in the files.
        """
        if format not in ("json", "srt", "vtt", "txt"):
            raise ValueError("format must be json, srt, vtt or txt")
        params: Dict[str, str] = {"format": format}
        if speakers:
            params["speakers"] = "true"
        path = f"{self._PREFIX}/{core.path_id(job_id)}/tracks/{core.path_id(language, 'language')}"
        if format == "json":
            data, raw = await self._client._json("GET", path, params=params)
            return T.SubtitleTrack._from(core.expect_object(data, "GET", raw.url))
        raw = await self._client._request("GET", path, params=params, cap=core.MAX_TEXT_BYTES, accept="*/*")
        return str(raw.body.decode("utf-8", "replace"))

    async def translate(
        self,
        job_id: str,
        language: str,
        *,
        max_credits: Optional[int] = None,
        idempotency_key: Optional[str] = None,
    ) -> T.SubtitleJob:
        """Translate a finished project into one more language (charged; then ``wait`` again)."""
        data, raw = await self._client._json(
            "POST",
            f"{self._PREFIX}/{core.path_id(job_id)}/translate",
            json_body={"language": language},
            spend=max_credits, idem=idempotency_key,
        )
        return T.SubtitleJob._from(core.expect_object(data, "POST", raw.url), *core.meta(raw.headers))

    async def delete(self, job_id: str) -> None:
        await self._client._json("DELETE", f"{self._PREFIX}/{core.path_id(job_id)}")

    async def wait(
        self,
        job_id: str,
        *,
        timeout: float = 3600.0,
        poll_interval: float = 2.0,
        max_poll_interval: float = 15.0,
        on_update: Optional[Callable[[T.SubtitleJob], None]] = None,
    ) -> T.SubtitleJob:
        """Poll until the project is ``done`` and no translation is still pending.

        Raises ``JobFailedError`` if the job failed (it was refunded) and
        ``JobTimeoutError`` after ``timeout`` seconds. A translation that failed on its
        own does not fail the project: check ``track.status`` on the result.
        """

        async def fetch() -> T.SubtitleJob:
            return await self.get(job_id)

        def finished(job: T.SubtitleJob) -> bool:
            return job.status == "done" and not any(t.status == "pending" for t in job.tracks)

        job: T.SubtitleJob = await self._client._wait(
            fetch, finished, "subtitle job", timeout, poll_interval, max_poll_interval, on_update
        )
        return job

    async def burn(
        self,
        job_id: str,
        language: str = "original",
        *,
        size: Optional[str] = None,
        look: Optional[str] = None,
        position: Optional[str] = None,
        speakers: Optional[bool] = None,
        idempotency_key: Optional[str] = None,
    ) -> T.SubtitleBurn:
        """Start making a video with the subtitles burned into the picture (an MP4). Free.

        Needs a video project that was started with ``keep_media=True``, not longer than
        30 minutes. ``language`` is ``"original"`` or the code of any ready track; ``size``
        is ``small`` | ``medium`` (default) | ``large``; ``look`` is ``outline`` (default) |
        ``box``; ``position`` is ``bottom`` (default) | ``top``; ``speakers=True`` leads each
        speaker's turn with their name. One burn runs at a time per organization
        (``RateLimitError`` otherwise). Returns at once — see ``wait_burn``.
        """
        if not isinstance(language, str) or not language.strip():
            raise ValueError("language is required: 'original' or the code of a ready track")
        body: Dict[str, Any] = {"language": language}
        for name, value, allowed in (
            ("size", size, ("small", "medium", "large")),
            ("look", look, ("outline", "box")),
            ("position", position, ("bottom", "top")),
        ):
            if value is None:
                continue
            if value not in allowed:
                raise ValueError(f"{name} must be one of: {', '.join(allowed)}")
            body[name] = value
        if speakers is not None:
            body["speakers"] = speakers is True
        data, raw = await self._client._json(
            "POST", f"{self._PREFIX}/{core.path_id(job_id)}/burn", json_body=body, idem=idempotency_key
        )
        return T.SubtitleBurn._from(core.expect_object(data, "POST", raw.url), core.replayed(raw.headers))

    async def get_burn(self, job_id: str) -> T.SubtitleBurn:
        """The state of a project's burned-in video (``status`` is ``none`` when none was started)."""
        data, raw = await self._client._json("GET", f"{self._PREFIX}/{core.path_id(job_id)}/burn")
        return T.SubtitleBurn._from(core.expect_object(data, "GET", raw.url))

    async def wait_burn(
        self,
        job_id: str,
        *,
        timeout: float = 3600.0,
        poll_interval: float = 2.0,
        max_poll_interval: float = 15.0,
        on_update: Optional[Callable[[T.SubtitleBurn], None]] = None,
    ) -> T.SubtitleBurn:
        """Poll until the burned-in video is ``done``.

        Raises ``JobFailedError`` if the burn failed, ``JobTimeoutError`` after ``timeout``
        seconds, and ``VekolError`` when no burn was started for the project.
        """

        async def fetch() -> T.SubtitleBurn:
            burn = await self.get_burn(job_id)
            if burn.status == "none":
                raise E.VekolError("No burned-in video was started for this project; call burn() first.")
            return burn

        def finished(burn: T.SubtitleBurn) -> bool:
            return burn.status == "done"

        burn: T.SubtitleBurn = await self._client._wait(
            fetch, finished, "burned-in video", timeout, poll_interval, max_poll_interval, on_update
        )
        return burn

    async def download_burn(
        self, job: Union[str, T.SubtitleJob], path: T.PathLike, *, overwrite: bool = True
    ) -> str:
        """Download the finished burned-in video of a project to ``path`` (a path YOU choose).

        The signed link is fetched fresh, must be https on the API's own host (or one of
        ``download_hosts``), and is requested WITHOUT the API key. The file is streamed
        to ``<path>.part`` and moved into place when complete.
        """
        job_id = job.id if isinstance(job, T.SubtitleJob) else job
        fresh = await self.get_burn(job_id)
        if fresh.status != "done" or not fresh.url:
            raise E.VekolError(
                f"The project has no burned-in video to download (status: {fresh.status or 'unknown'})."
            )
        return await self._client._download(fresh.url, path, overwrite)


# ================================================================== dubbing


class AsyncDub:
    _PREFIX = "/v1/dub"

    def __init__(self, client: AsyncVekol) -> None:
        self._client = client

    async def upload(
        self, file: FileInput, *, filename: Optional[str] = None, on_progress: Optional[ProgressCallback] = None
    ) -> str:
        """Upload a file in 8 MB pieces and return its ``upload_id`` (for ``create(upload_id=…)``)."""
        return await self._client._chunked_upload(self._PREFIX, Upload(file, filename, default_name="media"), on_progress)

    async def create(
        self,
        file: Optional[FileInput] = None,
        *,
        target: str,
        rights_accepted: bool,
        upload_id: Optional[str] = None,
        source: Optional[str] = None,
        voice: Optional[str] = None,
        filename: Optional[str] = None,
        chunked: Optional[bool] = None,
        on_progress: Optional[ProgressCallback] = None,
        max_credits: Optional[int] = None,
        idempotency_key: Optional[str] = None,
    ) -> T.DubJob:
        """Start a dub (a job — see ``wait``). Charged per started minute up front.

        ``target`` is the language to dub into; ``source`` the spoken language (default:
        detect — Kurmanji ``kmr`` and Badini ``bad`` are never detected: name them);
        ``voice`` is ``actor`` (default) or ``native``. ``rights_accepted=True`` is required: with it YOU confirm that you hold
        the rights to the content and to the voices in it.
        """
        core.max_credits(max_credits)  # fail before any upload starts
        idempotency_key = core.idempotency_key(idempotency_key)
        if rights_accepted is not True:
            raise ValueError(
                "rights_accepted=True is required: you confirm you hold the rights to the content and the voices in it"
            )
        if not isinstance(target, str) or not target.strip():
            raise ValueError("target is required")
        if voice is not None and voice not in ("actor", "native"):
            raise ValueError("voice must be 'actor' or 'native'")
        if (file is None) == (upload_id is None):
            raise ValueError("Pass exactly one of file or upload_id")
        if file is not None:
            up = Upload(file, filename, default_name="media")
            use_chunks = chunked if chunked is not None else up.size > self._client._single_upload_limit
            if not use_chunks:
                form: Dict[str, str] = {"target": target, "rightsAccepted": "true"}
                if source is not None:
                    form["source"] = source
                if voice is not None:
                    form["voice"] = voice
                if on_progress:
                    on_progress(0, up.size)
                data, raw = await self._client._json("POST", self._PREFIX, upload=up, form=form, spend=max_credits, idem=idempotency_key)
                if on_progress:
                    on_progress(up.size, up.size)
                return T.DubJob._from(core.expect_object(data, "POST", raw.url), *core.meta(raw.headers))
            upload_id = await self._client._chunked_upload(self._PREFIX, up, on_progress)
        body: Dict[str, Any] = {"uploadId": upload_id, "target": target, "rightsAccepted": True}
        if source is not None:
            body["source"] = source
        if voice is not None:
            body["voice"] = voice
        data, raw = await self._client._json("POST", self._PREFIX, json_body=body, spend=max_credits, idem=idempotency_key)
        return T.DubJob._from(core.expect_object(data, "POST", raw.url), *core.meta(raw.headers))

    async def get(self, job_id: str) -> T.DubJob:
        data, raw = await self._client._json("GET", f"{self._PREFIX}/{core.path_id(job_id)}")
        return T.DubJob._from(core.expect_object(data, "GET", raw.url))

    async def list(self) -> List[T.DubJob]:
        data, _ = await self._client._json("GET", self._PREFIX)
        return [T.DubJob._from(item) for item in T._list(data)]

    async def lines(self, job_id: str) -> T.DubLines:
        """The lines of a finished dub: speaker, timing, original and dubbed text."""
        data, raw = await self._client._json("GET", f"{self._PREFIX}/{core.path_id(job_id)}/lines")
        return T.DubLines._from(core.expect_object(data, "GET", raw.url))

    async def update_lines(
        self, job_id: str, edits: Sequence[Any], *, idempotency_key: Optional[str] = None
    ) -> T.DubJob:
        """Change what some lines say; only those are voiced again (free; then ``wait`` again).

        ``edits`` is a list of ``{"id": line_id, "text": "new text"}`` (or ``(id, text)``
        pairs, or ``DubLine`` objects whose ``text`` you changed).
        """
        clean = []
        line_id: Any
        text: Any
        for edit in edits:
            if isinstance(edit, T.DubLine):
                line_id, text = edit.id, edit.text
            elif isinstance(edit, Mapping):
                line_id, text = edit.get("id"), edit.get("text")
            else:
                line_id, text = edit
            if isinstance(line_id, bool) or not isinstance(line_id, int) or not isinstance(text, str):
                raise ValueError("Each edit needs an integer line id and its new text")
            clean.append({"id": line_id, "text": text})
        if not clean or len(clean) > 2000:
            raise ValueError("edits must hold 1 to 2000 lines")
        data, raw = await self._client._json(
            "PUT",
            f"{self._PREFIX}/{core.path_id(job_id)}/lines",
            json_body={"edits": clean},
            idem=idempotency_key,
        )
        return T.DubJob._from(core.expect_object(data, "PUT", raw.url), None, None, core.replayed(raw.headers))

    async def delete(self, job_id: str) -> None:
        await self._client._json("DELETE", f"{self._PREFIX}/{core.path_id(job_id)}")

    async def wait(
        self,
        job_id: str,
        *,
        timeout: float = 3600.0,
        poll_interval: float = 3.0,
        max_poll_interval: float = 15.0,
        on_update: Optional[Callable[[T.DubJob], None]] = None,
    ) -> T.DubJob:
        """Poll until the dub is ``done``. Raises ``JobFailedError`` / ``JobTimeoutError``."""

        async def fetch() -> T.DubJob:
            return await self.get(job_id)

        def finished(job: T.DubJob) -> bool:
            return job.status == "done"

        job: T.DubJob = await self._client._wait(
            fetch, finished, "dub", timeout, poll_interval, max_poll_interval, on_update
        )
        return job

    async def download(self, job: Union[str, T.DubJob], path: T.PathLike, *, overwrite: bool = True) -> str:
        """Download the dubbed file of a finished job to ``path`` (a path YOU choose).

        The signed link is fetched fresh, must be https on the API's own host (or one of
        ``download_hosts``), and is requested WITHOUT the API key. The file is streamed
        to ``<path>.part`` and moved into place when complete.
        """
        client = self._client
        job_id = job.id if isinstance(job, T.DubJob) else job
        fresh = await self.get(job_id)
        if fresh.status != "done" or not fresh.file_url:
            raise E.VekolError(f"The dub has no file to download (status: {fresh.status or 'unknown'}).")
        return await client._download(fresh.file_url, path, overwrite)
