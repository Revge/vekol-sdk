"""Exceptions raised by the Vekol SDK.

Every exception carries ``status``, ``message``, ``error_code`` and the request's
``method`` and ``url`` (never the API key, never a signed token).
"""

from __future__ import annotations

from typing import Any, Optional

__all__ = [
    "VekolError",
    "APIConnectionError",
    "APITimeoutError",
    "APIStatusError",
    "BadRequestError",
    "AuthenticationError",
    "InsufficientCreditsError",
    "MaxCreditsExceededError",
    "IdempotencyError",
    "PermissionDeniedError",
    "NotFoundError",
    "RateLimitError",
    "EngineWarmingError",
    "ServerError",
    "UnexpectedRedirectError",
    "APIResponseValidationError",
    "JobFailedError",
    "JobTimeoutError",
    "MissingDependencyError",
    "WebhookVerificationError",
]


class VekolError(Exception):
    """Base class of every error the SDK raises."""

    def __init__(
        self,
        message: str,
        *,
        status: Optional[int] = None,
        error_code: Optional[str] = None,
        method: Optional[str] = None,
        url: Optional[str] = None,
    ) -> None:
        super().__init__(message)
        self.message = message
        self.status = status
        self.error_code = error_code
        self.method = method
        self.url = url
        #: The ``Idempotency-Key`` the failed call was sent with (``None`` for calls that
        #: carry none). Pass it as ``idempotency_key=`` to ask again without a second charge.
        self.idempotency_key: Optional[str] = None

    def __str__(self) -> str:
        parts = []
        if self.status is not None:
            parts.append(str(self.status))
        if self.error_code:
            parts.append(self.error_code)
        head = " ".join(parts)
        text = f"{head}: {self.message}" if head else self.message
        if self.method and self.url:
            text += f" ({self.method} {self.url})"
        return text

    def __repr__(self) -> str:
        return f"{type(self).__name__}({str(self)!r})"


class APIConnectionError(VekolError):
    """The API could not be reached, or the connection broke."""

    def __init__(self, message: str, *, request_sent: bool = True, **kwargs: Any) -> None:
        super().__init__(message, **kwargs)
        #: False when the failure happened before any byte of the request left
        #: (so the call cannot have been charged).
        self.request_sent = request_sent


class APITimeoutError(APIConnectionError):
    """The request timed out."""


class APIStatusError(VekolError):
    """The API answered with an error status."""

    def __init__(self, message: str, *, body: Any = None, **kwargs: Any) -> None:
        super().__init__(message, **kwargs)
        #: The decoded JSON error body, when there was one.
        self.body = body


class BadRequestError(APIStatusError):
    """400 / 409 / 413 / 422 — the request itself is wrong."""


class IdempotencyError(BadRequestError):
    """The server refused the call because of its ``Idempotency-Key``. Never retried.

    ``error_code`` says why: ``IDEMPOTENCY_KEY_REUSED`` (422 — the key was already used for
    a different request), ``IDEMPOTENCY_NOT_REPLAYABLE`` (409 — the request with this key
    already completed and was charged, and its answer — audio, or a very large result — cannot
    be sent again; nothing was charged now) or ``IDEMPOTENCY_IN_PROGRESS`` (409 — the first
    request with the key was still running when the SDK stopped waiting).
    """

    def __init__(self, message: str, *, retry_after: Optional[float] = None, **kwargs: Any) -> None:
        super().__init__(message, **kwargs)
        self.retry_after = retry_after


class AuthenticationError(APIStatusError):
    """401 — missing or invalid API key."""


class InsufficientCreditsError(APIStatusError):
    """402 — the organization's wallet cannot pay for this call."""


class MaxCreditsExceededError(APIStatusError):
    """402 with ``MAX_CREDITS_EXCEEDED`` — the call would cost more than your ``max_credits``.

    Nothing was charged. ``credits`` is what the call would have cost. This is a sibling of
    ``InsufficientCreditsError``, not a subclass: the wallet may be full, the limit is yours.
    """

    def __init__(self, message: str, *, credits: Optional[int] = None, **kwargs: Any) -> None:
        super().__init__(message, **kwargs)
        self.credits = credits


class PermissionDeniedError(APIStatusError):
    """403 — the key lacks the scope, or the caller's IP is not allowed."""


class NotFoundError(APIStatusError):
    """404 — no such job, upload or track."""


class RateLimitError(APIStatusError):
    """429 — too many requests. ``retry_after`` is the wait in seconds, if the server said."""

    def __init__(self, message: str, *, retry_after: Optional[float] = None, **kwargs: Any) -> None:
        super().__init__(message, **kwargs)
        self.retry_after = retry_after


class EngineWarmingError(APIStatusError):
    """503 with ``warming: true`` — an engine is starting. Nothing was charged."""


class ServerError(APIStatusError):
    """Any other 5xx answer."""


class UnexpectedRedirectError(APIStatusError):
    """The server answered with a redirect. The SDK never follows redirects."""


class APIResponseValidationError(VekolError):
    """The server's answer did not have the expected shape."""


class JobFailedError(VekolError):
    """A subtitle or dubbing job ended with ``status: failed`` (it was refunded)."""

    def __init__(self, message: str, *, job: Any = None, **kwargs: Any) -> None:
        super().__init__(message, **kwargs)
        self.job = job


class JobTimeoutError(VekolError):
    """``wait()`` gave up before the job finished. The job itself keeps running."""

    def __init__(self, message: str, *, job: Any = None, **kwargs: Any) -> None:
        super().__init__(message, **kwargs)
        self.job = job


class MissingDependencyError(VekolError, ImportError):
    """An optional dependency is not installed (``pip install 'vekol[realtime]'``)."""


class WebhookVerificationError(VekolError):
    """A webhook request did not pass ``verify_webhook()``.

    The signature is missing, malformed or wrong, its time stamp is outside the tolerance,
    or the body is not an event. Answer such a request with 400 and do nothing else with it.
    """
