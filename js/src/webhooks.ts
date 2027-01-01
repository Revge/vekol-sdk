import { VekolError, WebhookVerificationError } from './errors.js';
import { type DubJob } from './resources/dub.js';
import { type SubtitleBurn, type SubtitleJob } from './resources/subtitles.js';

/** Every event type Vekol sends today. */
export type WebhookEventType =
  | 'webhook.test'
  | 'subtitles.completed'
  | 'subtitles.failed'
  | 'subtitles.translation.completed'
  | 'subtitles.translation.failed'
  | 'subtitles.burn.completed'
  | 'subtitles.burn.failed'
  | 'dub.completed'
  | 'dub.failed';

interface EventBase {
  /** `evt_…` — the same for every delivery attempt of this event. */
  id: string;
  /** ISO 8601. */
  createdAt: string;
}

/** Sent by the "Send a test" button on the developer page. */
export interface WebhookTestEvent extends EventBase {
  type: 'webhook.test';
  data: Record<string, unknown>;
}

/** A subtitle project finished or failed. `data` is the project as `subtitles.get()` returns it. */
export interface SubtitlesWebhookEvent extends EventBase {
  type: 'subtitles.completed' | 'subtitles.failed';
  data: SubtitleJob;
}

/** One translation of a project finished or failed; `data.translation` names the language. */
export interface SubtitlesTranslationWebhookEvent extends EventBase {
  type: 'subtitles.translation.completed' | 'subtitles.translation.failed';
  data: SubtitleJob & { translation: string };
}

/** A burned-in video finished or failed; `data.burn` is its state (with the track's language). */
export interface SubtitlesBurnWebhookEvent extends EventBase {
  type: 'subtitles.burn.completed' | 'subtitles.burn.failed';
  data: SubtitleJob & { burn: SubtitleBurn & { language: string } };
}

/** A dub finished or failed. `data` is the job as `dub.get()` returns it. */
export interface DubWebhookEvent extends EventBase {
  type: 'dub.completed' | 'dub.failed';
  data: DubJob;
}

/**
 * What Vekol POSTs to your webhook address. Narrow it by `type`. A type this SDK version does
 * not know yet is still returned by `verifyWebhook()` (its signature was good) — ignore what
 * you do not handle.
 */
export type WebhookEvent =
  | WebhookTestEvent
  | SubtitlesWebhookEvent
  | SubtitlesTranslationWebhookEvent
  | SubtitlesBurnWebhookEvent
  | DubWebhookEvent;

export interface VerifyWebhookOptions {
  /**
   * How far the signature's time stamp may be from now, in seconds. Default 300. Older (or
   * newer) requests are refused, so a recorded request cannot be played back later.
   */
  toleranceSeconds?: number;
  /** The current time, in ms since 1970 (for tests). Default `Date.now()`. */
  now?: number;
}

/** Bodies above this size are refused unread: no Vekol event comes close. */
const MAX_BODY_BYTES = 5 * 1024 * 1024;

function fromHex(hex: string): Uint8Array<ArrayBuffer> | undefined {
  if (hex.length === 0 || hex.length % 2 !== 0 || hex.length > 256 || !/^[0-9a-fA-F]+$/.test(hex)) return undefined;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/**
 * Check that a webhook request really came from Vekol, and return its event.
 *
 * Needs no client and no API key. Works on Node.js 20+, Bun, Deno, edge runtimes and
 * browsers (Web Crypto), which is why it is asynchronous.
 *
 * @param body The RAW request body, exactly as it arrived (a string, a `Uint8Array` / `Buffer`
 *   or an `ArrayBuffer`). Do not pass a parsed-and-stringified object: the signature is over
 *   the bytes that were sent.
 * @param signature The `X-Vekol-Signature` header: `t=<unix seconds>,v1=<hex>`.
 * @param secret Your webhook signing secret (`whsec_…`, from the developer page).
 * @throws {WebhookVerificationError} when the signature is missing, malformed or wrong, its
 *   time stamp is outside the tolerance, or the body is not a JSON event.
 */
export async function verifyWebhook(
  body: string | Uint8Array | ArrayBuffer,
  signature: string | null | undefined,
  secret: string,
  options: VerifyWebhookOptions = {},
): Promise<WebhookEvent> {
  if (typeof secret !== 'string' || !secret) {
    throw new VekolError('verifyWebhook needs your webhook signing secret (whsec_…)');
  }
  const tolerance = options.toleranceSeconds ?? 300;
  if (typeof tolerance !== 'number' || !Number.isFinite(tolerance) || tolerance <= 0) {
    throw new VekolError('toleranceSeconds must be a positive number');
  }
  const encoder = new TextEncoder();
  let raw: Uint8Array;
  if (typeof body === 'string') raw = encoder.encode(body);
  else if (body instanceof Uint8Array) raw = body;
  else if (body instanceof ArrayBuffer) raw = new Uint8Array(body);
  else {
    throw new VekolError(
      'verifyWebhook needs the RAW request body (a string, Uint8Array / Buffer or ArrayBuffer), not a parsed object',
    );
  }
  if (raw.byteLength > MAX_BODY_BYTES) throw new WebhookVerificationError('The webhook body is too large');
  if (typeof signature !== 'string' || !signature || signature.length > 1024) {
    throw new WebhookVerificationError('The X-Vekol-Signature header is missing');
  }

  let stamp: string | undefined;
  const candidates: Uint8Array<ArrayBuffer>[] = [];
  for (const part of signature.split(',')) {
    const at = part.indexOf('=');
    if (at < 0) continue;
    const name = part.slice(0, at).trim();
    const value = part.slice(at + 1).trim();
    if (name === 't' && stamp === undefined) stamp = value;
    else if (name === 'v1') {
      const bytes = fromHex(value);
      if (bytes && candidates.length < 8) candidates.push(bytes);
    }
  }
  if (stamp === undefined || !/^\d{1,12}$/.test(stamp) || candidates.length === 0) {
    throw new WebhookVerificationError('The X-Vekol-Signature header is malformed (expected t=<seconds>,v1=<hex>)');
  }

  const subtle = (globalThis as { crypto?: { subtle?: SubtleCrypto } }).crypto?.subtle;
  if (!subtle) throw new VekolError('This runtime has no Web Crypto (crypto.subtle), which verifyWebhook needs');
  const head = encoder.encode(`${stamp}.`);
  const signed = new Uint8Array(head.byteLength + raw.byteLength);
  signed.set(head, 0);
  signed.set(raw, head.byteLength);
  const key = await subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  // subtle.verify compares in constant time. Every candidate is checked (no early exit).
  let good = false;
  for (const candidate of candidates) {
    if (await subtle.verify('HMAC', key, candidate, signed)) good = true;
  }
  if (!good) throw new WebhookVerificationError('The webhook signature does not match');

  // Only now — the signature is good — does the time stamp mean anything.
  const age = Math.abs((options.now ?? Date.now()) / 1000 - Number(stamp));
  if (!(age <= tolerance)) {
    throw new WebhookVerificationError(
      `The webhook time stamp is outside the tolerance of ${tolerance} seconds (an old request played back, or a wrong clock)`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
  } catch (cause) {
    throw new WebhookVerificationError('The webhook body is not JSON', { cause });
  }
  const event = parsed as { id?: unknown; type?: unknown; createdAt?: unknown; data?: unknown } | null;
  if (
    event === null ||
    typeof event !== 'object' ||
    typeof event.id !== 'string' ||
    typeof event.type !== 'string' ||
    typeof event.createdAt !== 'string' ||
    event.data === null ||
    typeof event.data !== 'object'
  ) {
    throw new WebhookVerificationError('The webhook body is not a Vekol event');
  }
  return event as WebhookEvent;
}
