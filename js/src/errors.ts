/** Base class of every error this SDK throws. */
export class VekolError extends Error {
  /** HTTP status, when the error came from an HTTP answer. */
  readonly status: number | undefined;
  /** The API's `errorCode` (or the live-STT error `code`), when there is one. */
  readonly code: string | undefined;

  constructor(message: string, init: { status?: number; code?: string; cause?: unknown } = {}) {
    super(message, init.cause === undefined ? undefined : { cause: init.cause });
    this.name = new.target.name;
    this.status = init.status;
    this.code = init.code;
  }
}

/** 401 — the API key is missing, wrong or revoked. */
export class AuthenticationError extends VekolError {}

/** 403 — the key lacks the scope for this endpoint, or the IP is not on its allow-list. */
export class PermissionDeniedError extends VekolError {}

/** 402 — the organization does not have enough credits. */
export class InsufficientCreditsError extends VekolError {}

/**
 * 402 `MAX_CREDITS_EXCEEDED` — the call would cost more than the `maxCredits` you set.
 * Nothing was charged. `credits` is what it would have cost.
 */
export class MaxCreditsExceededError extends VekolError {
  readonly credits: number | undefined;
  constructor(
    message: string,
    init: { status?: number; code?: string; credits?: number; cause?: unknown } = {},
  ) {
    super(message, init);
    this.credits = init.credits;
  }
}

/**
 * A problem with an `Idempotency-Key`. `code` says which:
 * - `IDEMPOTENCY_IN_PROGRESS` (409) — the first request with this key is still running;
 * - `IDEMPOTENCY_KEY_REUSED` (422) — the key was already used for a different request;
 * - `IDEMPOTENCY_NOT_REPLAYABLE` (409) — this exact request already ran and was charged, but
 *   its answer (audio, or a very large result) is not kept and cannot be sent again. Nothing
 *   was charged now. Send a new request (a new key) to get the answer.
 */
export class IdempotencyError extends VekolError {
  readonly retryAfter: number | undefined;
  constructor(
    message: string,
    init: { status?: number; code?: string; retryAfter?: number; cause?: unknown } = {},
  ) {
    super(message, init);
    this.retryAfter = init.retryAfter;
  }
}

/** 429 — too many requests. `retryAfter` is in seconds when the server said so. */
export class RateLimitError extends VekolError {
  readonly retryAfter: number | undefined;
  constructor(
    message: string,
    init: { status?: number; code?: string; retryAfter?: number; cause?: unknown } = {},
  ) {
    super(message, init);
    this.retryAfter = init.retryAfter;
  }
}

/** 503 `{warming:true}` — an engine is starting. Nothing was charged; retry shortly. */
export class EngineWarmingError extends VekolError {}

/** 400 / 409 / 413 / 422 — the request itself is wrong (or too large). */
export class BadRequestError extends VekolError {}

/** 404 — no such job, upload or track for this key's organization. */
export class NotFoundError extends VekolError {}

/** Any other 5xx answer. A charged call that ends this way is NOT retried automatically. */
export class ServerError extends VekolError {}

/** No usable answer: DNS, refused connection, reset, a refused redirect, a cut stream. */
export class APIConnectionError extends VekolError {}

/** The request (or a `wait()`) ran out of time. */
export class APITimeoutError extends APIConnectionError {}

/** A subtitle or dubbing job ended with `status: "failed"` (the API refunds it). */
export class JobFailedError extends VekolError {
  readonly job: unknown;
  constructor(message: string, job: unknown) {
    super(message);
    this.job = job;
  }
}

/**
 * A webhook request did not pass `verifyWebhook()`: the signature is missing, malformed or
 * wrong, its time stamp is outside the tolerance, or the body is not an event. Answer such a
 * request with 400 and do nothing else with it.
 */
export class WebhookVerificationError extends VekolError {}
