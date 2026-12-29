import {
  APIConnectionError,
  APITimeoutError,
  AuthenticationError,
  BadRequestError,
  EngineWarmingError,
  IdempotencyError,
  InsufficientCreditsError,
  MaxCreditsExceededError,
  NotFoundError,
  PermissionDeniedError,
  RateLimitError,
  ServerError,
  VekolError,
} from './errors.js';

export const VERSION = '0.2.1';
export const DEFAULT_BASE_URL = 'https://api.vekol.krd';

const MAX_ERROR_BODY = 64 * 1024;
const MAX_MESSAGE = 500;
/** A 429 that asks for a longer wait than this is handed to the caller at once. */
const MAX_RETRY_AFTER_S = 60;
/** Errors that prove the request never left this machine (so nothing can have been charged). */
const NEVER_SENT = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
]);

/** The minimum of the WebSocket interface the live speech-to-text client needs. */
export interface WebSocketLike {
  readonly readyState: number;
  binaryType?: string;
  send(data: string | ArrayBufferLike | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: any) => void): void;
  removeEventListener?(type: string, listener: (event: any) => void): void;
  /** Present on the `ws` package (Node event emitter). */
  on?(event: string, listener: (...args: any[]) => void): unknown;
  terminate?(): void;
}
export type WebSocketConstructor = new (url: string, options?: any) => WebSocketLike;

export interface VekolOptions {
  /** Your API key (`vk_live_…`). Default: the `VEKOL_API_KEY` environment variable. */
  apiKey?: string;
  /** Default `https://api.vekol.krd`. Must be https (plain http only for localhost). */
  baseURL?: string;
  /** Time allowed for one attempt of one request, in ms. Default 120 000. */
  timeoutMs?: number;
  /** How many times a failed request is tried again (see the README's retry rule). Default 2. */
  maxRetries?: number;
  /**
   * How long to keep waiting, in total, while an engine reports that it is warming up
   * (503 `{warming:true}`; nothing is charged for those answers). Default 180 000; 0 = do not wait.
   */
  warmingMaxWaitMs?: number;
  /**
   * How long to keep asking, in total, while the server says the first request with the same
   * idempotency key is still running (409 `IDEMPOTENCY_IN_PROGRESS`). Default 60 000.
   */
  idempotencyMaxWaitMs?: number;
  /**
   * Extra host names a job's result file may be downloaded from. By default only the API's
   * own host is accepted, so a link in a server answer can never send the SDK elsewhere.
   */
  downloadHosts?: string[];
  /** A `fetch` to use instead of the global one. */
  fetch?: typeof fetch;
  /**
   * A WebSocket constructor for live speech-to-text. Needed on Node < 22 (no global
   * WebSocket): `import WebSocket from 'ws'; new Vekol({ WebSocket })`.
   */
  WebSocket?: WebSocketConstructor;
  /**
   * An API key in a browser is visible to every visitor of the page. The client refuses to
   * be built with a key in a browser unless this is true.
   */
  dangerouslyAllowBrowser?: boolean;
}

/** Per-call settings, accepted by every method. */
export interface RequestOptions {
  /** Time allowed for one attempt, in ms. */
  timeoutMs?: number;
  /** Cancels the call (and any wait between retries). */
  signal?: AbortSignal;
  /** Overrides the client's `maxRetries` for this call. */
  maxRetries?: number;
  /**
   * The most this call may cost, in credits (a whole number above 0). It is sent as
   * `X-Vekol-Max-Credits`: if the real price is higher the server charges nothing and the
   * call fails with `MaxCreditsExceededError`. Only calls that cost credits send it.
   */
  maxCredits?: number;
  /**
   * Your own idempotency key for this call (8–128 characters of `A-Z a-z 0-9 _ - : .`).
   * By default the SDK makes a fresh random key for every call that costs credits and sends
   * the same key with each retry of it, so a retry can never charge twice. Pass your own to
   * make a call safe to repeat across processes or restarts — and never reuse a key for a
   * different request or a different file.
   */
  idempotencyKey?: string;
}

/** The per-call settings out of a larger options object. @internal */
export function pickOptions(options: RequestOptions | undefined): RequestOptions {
  const { timeoutMs, signal, maxRetries, maxCredits, idempotencyKey } = options ?? {};
  return { timeoutMs, signal, maxRetries, maxCredits, idempotencyKey };
}

/** What a call cost and what is left — from the `X-Vekol-Credits-*` headers. */
export interface Credits {
  /**
   * True when the server recognised the idempotency key and answered from the first request
   * (`Idempotent-Replayed: true`): nothing was done or charged a second time.
   */
  replayed: boolean;
  /** Credits billed for this request (`null` when the server sent no header). */
  creditsCharged: number | null;
  /** Credits left after it. */
  creditsBalance: number | null;
}

/** @internal */
export interface CallSpec {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  /** Path under the base URL (already percent-encoded where needed). */
  path?: string;
  /** An absolute URL instead of `path` (signed download links). */
  url?: string;
  query?: Record<string, string | number | boolean | undefined>;
  json?: unknown;
  /** Makes the body; called once per attempt so a retry sends a fresh one. */
  body?: () => BodyInit;
  contentType?: string;
  accept?: string;
  /**
   * True when sending this request twice can never charge twice or change anything twice
   * (reads, deletes, upload pieces, free calls). False for every call that spends credits.
   */
  safeToRepeat: boolean;
  /**
   * A call that spends credits or changes something: it carries an `Idempotency-Key`, the
   * same one on every attempt, which is what makes retrying it safe.
   */
  keyed?: boolean;
  /**
   * False when the body cannot be sent a second time with the very same bytes (a one-shot
   * source). Such a request is sent once and never retried.
   */
  replayable?: boolean;
  /** This call costs credits: it carries `X-Vekol-Max-Credits` when `maxCredits` is set. */
  paid?: boolean;
  /** Hand back the body as a stream instead of reading it. */
  stream?: boolean;
  defaultTimeoutMs?: number;
  options?: RequestOptions;
}

/** @internal */
export interface RawResponse {
  status: number;
  headers: Headers;
  bytes: ArrayBuffer;
  stream: ReadableStream<Uint8Array> | null;
}

export function isBrowser(): boolean {
  const g = globalThis as { window?: { document?: unknown }; document?: unknown };
  return typeof g.window === 'object' && g.window !== null && typeof g.window.document === 'object';
}

function isLocalHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

/** https everywhere; http only towards this machine. Returns the parsed URL. */
export function assertSecureUrl(raw: string, what: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new VekolError(`${what} is not a valid URL`);
  }
  const ok = url.protocol === 'https:' || (url.protocol === 'http:' && isLocalHost(url.hostname));
  if (!ok) throw new VekolError(`${what} must use https (http is allowed for localhost only)`);
  if (url.username || url.password) throw new VekolError(`${what} must not contain credentials`);
  return url;
}

/** `vk_live_…abcd` — enough to tell keys apart, useless to an attacker. */
export function maskKey(key: string | undefined): string {
  if (!key) return '(none)';
  const prefix = /^[a-z]{2,6}_[a-z]{2,8}_/i.exec(key)?.[0] ?? '';
  if (key.length < prefix.length + 12) return `${prefix}…`;
  return `${prefix}…${key.slice(-4)}`;
}

export function creditsFrom(headers: Headers): Credits {
  const num = (name: string): number | null => {
    const raw = headers.get(name);
    if (raw === null || raw.trim() === '') return null;
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  };
  return {
    replayed: headers.get('idempotent-replayed')?.trim().toLowerCase() === 'true',
    creditsCharged: num('x-vekol-credits-charged'),
    creditsBalance: num('x-vekol-credits-balance'),
  };
}

function retryAfterSeconds(headers: Headers): number | undefined {
  const raw = headers.get('retry-after');
  if (!raw) return undefined;
  const n = Number(raw);
  if (Number.isFinite(n) && n >= 0) return n;
  const at = Date.parse(raw);
  return Number.isNaN(at) ? undefined : Math.max(0, (at - Date.now()) / 1000);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Exponential backoff with jitter: 0.5 s, 1 s, 2 s … capped at 8 s, each ×(0.5–1). */
function backoffMs(attempt: number): number {
  return Math.min(8000, 500 * 2 ** attempt) * (0.5 + Math.random() / 2);
}

function errorCodeOf(err: unknown): string {
  let e = err as { code?: unknown; cause?: unknown } | undefined;
  for (let depth = 0; e && depth < 5; depth++) {
    if (typeof e.code === 'string') return e.code;
    e = e.cause as typeof e;
  }
  return '';
}

function causeText(err: unknown): string {
  const parts: string[] = [];
  let e = err as { message?: unknown; cause?: unknown } | undefined;
  for (let depth = 0; e && depth < 5; depth++) {
    if (typeof e.message === 'string' && e.message) parts.push(e.message);
    e = e.cause as typeof e;
  }
  return parts.join(': ');
}

const warmingRetryAfter = new WeakMap<VekolError, number>();
const KEY_SHAPE = /^[A-Za-z0-9_\-:.]{8,128}$/;

/** A fresh random idempotency key, or `undefined` where the runtime has no secure randomness. */
function randomKey(): string | undefined {
  const c = (globalThis as { crypto?: { randomUUID?: () => string; getRandomValues?: <T extends Uint8Array>(a: T) => T } }).crypto;
  try {
    if (typeof c?.randomUUID === 'function') return c.randomUUID();
    if (typeof c?.getRandomValues === 'function') {
      return [...c.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
    }
  } catch {
    // fall through: no key, and then no automatic retry either
  }
  return undefined;
}

const sentHint = new WeakMap<VekolError, 'never-sent' | 'redirect'>();

/**
 * The HTTP heart of the SDK: authentication, timeouts, retries, error mapping. The API
 * key lives in a private field of this class and is only ever written into the
 * `Authorization` header of requests to the configured base URL.
 */
export class APIClient {
  readonly #apiKey: string | undefined;
  readonly #fetch: typeof fetch;
  readonly #WebSocket: WebSocketConstructor | undefined;
  readonly #origin: string;
  readonly #host: string;
  readonly #local: boolean;
  readonly #downloadHosts: Set<string>;
  readonly baseURL: string;
  readonly timeoutMs: number;
  readonly maxRetries: number;
  readonly warmingMaxWaitMs: number;
  readonly idempotencyMaxWaitMs: number;

  constructor(options: VekolOptions = {}) {
    if (options === null || typeof options !== 'object') {
      throw new VekolError('Pass an options object: new Vekol({ apiKey })');
    }
    let key = options.apiKey;
    if (key === undefined) {
      try {
        const env = (globalThis as { process?: { env?: Record<string, string | undefined> } })
          .process?.env;
        key = env?.['VEKOL_API_KEY'] || undefined;
      } catch {
        key = undefined;
      }
    }
    if (key !== undefined) {
      if (typeof key !== 'string') throw new VekolError('apiKey must be a string');
      key = key.trim();
      // Printable ASCII only: a key with a line break could smuggle a second header.
      if (!/^[\x21-\x7e]{8,512}$/.test(key)) throw new VekolError('apiKey is not a valid key');
    }
    if (isBrowser()) {
      if (key !== undefined && options.dangerouslyAllowBrowser !== true) {
        throw new VekolError(
          'Refusing to use an API key in a browser: every visitor could read it. Keep the key ' +
            'on your server (for live speech-to-text, give the browser a one-time token from ' +
            'stt.createStreamToken()). To override, pass dangerouslyAllowBrowser: true.',
        );
      }
    } else if (key === undefined) {
      throw new AuthenticationError(
        'No API key: pass new Vekol({ apiKey }) or set the VEKOL_API_KEY environment variable',
      );
    }
    this.#apiKey = key;

    const base = assertSecureUrl(options.baseURL ?? DEFAULT_BASE_URL, 'baseURL');
    if (base.search || base.hash) throw new VekolError('baseURL must not have a query or fragment');
    this.#origin = base.origin;
    this.#host = base.hostname.toLowerCase();
    this.#local = isLocalHost(base.hostname);
    const extra = options.downloadHosts ?? [];
    if (!Array.isArray(extra) || extra.some((h) => typeof h !== 'string' || !/^[A-Za-z0-9.-]{1,253}$/.test(h))) {
      throw new VekolError('downloadHosts must be a list of host names (no scheme, port or path)');
    }
    this.#downloadHosts = new Set(extra.map((h) => h.toLowerCase()));
    this.baseURL = base.origin + base.pathname.replace(/\/+$/, '');

    const fetchImpl = options.fetch ?? (globalThis as { fetch?: typeof fetch }).fetch;
    if (typeof fetchImpl !== 'function') {
      throw new VekolError('No global fetch in this runtime — pass one as the `fetch` option');
    }
    this.#fetch = options.fetch ? fetchImpl : fetchImpl.bind(globalThis);
    this.#WebSocket = options.WebSocket;
    this.timeoutMs = positive(options.timeoutMs, 120_000, 'timeoutMs');
    this.maxRetries = Math.floor(positive(options.maxRetries, 2, 'maxRetries', true));
    this.warmingMaxWaitMs = positive(options.warmingMaxWaitMs, 180_000, 'warmingMaxWaitMs', true);
    this.idempotencyMaxWaitMs = positive(options.idempotencyMaxWaitMs, 60_000, 'idempotencyMaxWaitMs', true);
  }

  /** The key, masked: `vk_live_…abcd`. */
  get maskedApiKey(): string {
    return maskKey(this.#apiKey);
  }

  /** @internal */
  get _hasApiKey(): boolean {
    return this.#apiKey !== undefined;
  }

  /** @internal */
  get _hasInjectedWebSocket(): boolean {
    return this.#WebSocket !== undefined;
  }

  toString(): string {
    return `Vekol(apiKey=${this.maskedApiKey}, baseURL=${this.baseURL})`;
  }

  toJSON(): { apiKey: string; baseURL: string } {
    return { apiKey: this.maskedApiKey, baseURL: this.baseURL };
  }

  /** What Node's `console.log` / `util.inspect` shows — never the key. */
  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return this.toString();
  }

  /** Remove the key from any text that is about to leave the SDK. @internal */
  _redact(text: string): string {
    const key = this.#apiKey;
    if (!key || !text.includes(key)) return text;
    return text.split(key).join(maskKey(key));
  }

  /**
   * Open the live speech-to-text socket. With `withKey` the key travels in the handshake's
   * `Authorization` header (needs the injected `ws` constructor); it never goes in the URL.
   * @internal
   */
  _openSocket(url: string, withKey: boolean): WebSocketLike {
    const key = this.#apiKey;
    if (key && url.includes(key)) throw new VekolError('Refusing to put the API key in a URL');
    const target = new URL(url);
    const secure = target.protocol === 'wss:' || (target.protocol === 'ws:' && isLocalHost(target.hostname));
    if (!secure) throw new VekolError('The live speech-to-text URL must use wss');
    if (withKey) {
      if (!this.#WebSocket || !key) {
        throw new VekolError('Header authentication needs an API key and the `WebSocket` option');
      }
      return new this.#WebSocket(url, { headers: { Authorization: `Bearer ${key}` } });
    }
    const Ctor =
      this.#WebSocket ?? (globalThis as { WebSocket?: WebSocketConstructor }).WebSocket;
    if (typeof Ctor !== 'function') {
      throw new VekolError(
        'This runtime has no global WebSocket (Node.js < 22). Install the "ws" package and ' +
          "pass it in: import WebSocket from 'ws'; new Vekol({ WebSocket })",
      );
    }
    return new Ctor(url);
  }

  #urlFor(spec: CallSpec): { url: string; auth: boolean; label: string } {
    if (spec.url !== undefined) {
      const url = this.#downloadUrl(spec.url);
      // Only the API's own origin ever sees the API key.
      return { url: url.href, auth: url.origin === this.#origin, label: url.origin + url.pathname };
    }
    const url = new URL(this.baseURL + (spec.path ?? ''));
    for (const [k, v] of Object.entries(spec.query ?? {})) {
      if (v !== undefined) url.searchParams.set(k, String(v));
    }
    return { url: url.href, auth: true, label: spec.path ?? '' };
  }

  /**
   * Check a file link that came from a server answer before fetching it: only the API's own
   * host (or one named in `downloadHosts`), no credentials in it, https — plain http only
   * when the base URL itself is a local test server and the link is local too.
   */
  #downloadUrl(raw: unknown): URL {
    if (typeof raw !== 'string' || !raw) throw new VekolError('There is no file link to download');
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new VekolError('The file link is not a valid URL');
    }
    const host = url.hostname.toLowerCase();
    if (!host || (host !== this.#host && !this.#downloadHosts.has(host))) {
      throw new VekolError(
        `Refusing to download from an unexpected host (${host || 'none'}). ` +
          'Pass downloadHosts: [...] to the client to allow it.',
      );
    }
    if (url.username || url.password) {
      throw new VekolError('Refusing a file link that carries a user name or password');
    }
    const plainOk = url.protocol === 'http:' && isLocalHost(url.hostname) && this.#local;
    if (url.protocol !== 'https:' && !plainOk) {
      throw new VekolError('Refusing to download over an unencrypted connection');
    }
    return url;
  }

  /** One request with the retry rule applied. Throws a VekolError for every failure. @internal */
  async _call(spec: CallSpec): Promise<RawResponse> {
    const opts = spec.options ?? {};
    const maxRetries = Math.floor(positive(opts.maxRetries, this.maxRetries, 'maxRetries', true));
    const timeoutMs = positive(opts.timeoutMs, spec.defaultTimeoutMs ?? this.timeoutMs, 'timeoutMs');
    const target = this.#urlFor(spec);
    if (opts.maxCredits !== undefined && (!Number.isSafeInteger(opts.maxCredits) || opts.maxCredits < 1)) {
      throw new VekolError('maxCredits must be a whole number above 0');
    }
    // One key per logical call, made here — outside the loop — so every attempt carries it.
    let key: string | undefined;
    if (spec.keyed) {
      if (opts.idempotencyKey !== undefined) {
        if (typeof opts.idempotencyKey !== 'string' || !KEY_SHAPE.test(opts.idempotencyKey)) {
          throw new VekolError('idempotencyKey must be 8–128 characters of A-Z a-z 0-9 _ - : .');
        }
        key = opts.idempotencyKey;
      } else {
        key = randomKey();
      }
    }
    // Sending it again is safe when the call changes nothing, or when it carries a key AND
    // the second send would be byte for byte the same request.
    const repeatable = spec.safeToRepeat || (key !== undefined && spec.replayable !== false);
    const warmingDeadline = Date.now() + this.warmingMaxWaitMs;
    const inProgressDeadline = Date.now() + this.idempotencyMaxWaitMs;
    let retries = 0;
    let warmingWaits = 0;

    for (;;) {
      if (opts.signal?.aborted) throw opts.signal.reason;
      try {
        return await this.#attempt(target, spec, timeoutMs, opts.signal, key);
      } catch (err) {
        if (!(err instanceof VekolError)) throw err; // the caller's own abort
        let waitMs: number;
        if (err instanceof IdempotencyError && err.code === 'IDEMPOTENCY_IN_PROGRESS') {
          // An earlier attempt with this key is still being worked on. Ask again until it is
          // done (the answer is then the stored one); bounded by time, not by maxRetries.
          waitMs = Math.max(250, (err.retryAfter ?? 5) * 1000);
          if (!repeatable || Date.now() + waitMs > inProgressDeadline) {
            throw new IdempotencyError(
              'The first request with this idempotency key is still running on the server. ' +
                'Nothing was done twice; ask again later with the same key to get its answer.',
              { status: err.status, code: err.code, retryAfter: err.retryAfter, cause: err },
            );
          }
        } else if (err instanceof EngineWarmingError) {
          // Answered before anything was charged or started, so it is always safe to ask
          // again; bounded by time, not by maxRetries.
          waitMs = Math.min(15_000, 5000 * 1.5 ** warmingWaits++);
          const asked = warmingRetryAfter.get(err);
          if (asked !== undefined) waitMs = Math.min(30_000, asked * 1000);
          if (Date.now() + waitMs > warmingDeadline) throw err;
        } else {
          if (retries >= maxRetries || !this.#mayRetry(err, repeatable)) throw err;
          waitMs = backoffMs(retries);
          if (err instanceof RateLimitError && err.retryAfter !== undefined) {
            if (err.retryAfter > MAX_RETRY_AFTER_S) throw err;
            waitMs = err.retryAfter * 1000 + Math.random() * 250;
          }
          retries++;
        }
        await sleep(waitMs, opts.signal);
      }
    }
  }

  /**
   * THE RETRY RULE.
   * A request is "repeatable" when sending it twice cannot do anything twice:
   *  (a) it changes nothing or is free (reads, deletes, upload pieces, token, previews), or
   *  (b) it carries an `Idempotency-Key` — every call that spends credits does, one fresh key
   *      per logical call, the same on each attempt — AND its body can be sent again byte
   *      for byte. The server then answers a repeat from the first request: no second job,
   *      no second charge. (An answer the server does not keep — audio — cannot be sent
   *      again: the repeat then gets 409 `IDEMPOTENCY_NOT_REPLAYABLE`, still without a
   *      second charge, and the caller is told to ask anew.)
   *
   * - 429: always retried — the rate limiter answers before any work or charge.
   * - 503 `{warming:true}`: retried (handled in `_call`) — the engine check also comes first.
   * - The request provably never left this machine (DNS failure, connection refused, connect
   *   timeout): always retried.
   * - A reset or dropped connection, our own timeout, any other 5xx: retried when the request
   *   is repeatable. Not repeatable — and so handed to the caller after one attempt — are
   *   only a keyed call whose upload source says it cannot be read twice, and a keyed call on
   *   a runtime without secure randomness (no key could be made).
   * - 409 `IDEMPOTENCY_IN_PROGRESS`: the earlier attempt is still running; asked again after
   *   `Retry-After`, for up to `idempotencyMaxWaitMs` (handled in `_call`).
   * - 422 `IDEMPOTENCY_KEY_REUSED`, 409 `IDEMPOTENCY_NOT_REPLAYABLE`, 400 / 401 / 402 /
   *   403 / 404 / 413 and refused redirects: never.
   * - A streamed answer (tts.stream) is only ever retried before its first byte: once the
   *   stream has been handed to the caller, a break goes to the caller.
   *
   * Note: a server that does not know `Idempotency-Key` ignores it; against such a server a
   * retried charged call could be charged twice. Set `maxRetries: 0` if you must talk to one.
   */
  #mayRetry(err: VekolError, repeatable: boolean): boolean {
    if (err instanceof RateLimitError) return true;
    const hint = sentHint.get(err);
    if (hint === 'redirect') return false;
    if (err instanceof APITimeoutError) return repeatable;
    if (err instanceof APIConnectionError) return repeatable || hint === 'never-sent';
    if (err instanceof ServerError) return repeatable;
    return false;
  }

  async #attempt(
    target: { url: string; auth: boolean; label: string },
    spec: CallSpec,
    timeoutMs: number,
    signal: AbortSignal | undefined,
    idempotencyKey: string | undefined,
  ): Promise<RawResponse> {
    const headers: Record<string, string> = { Accept: spec.accept ?? 'application/json' };
    if (!isBrowser()) headers['User-Agent'] = `vekol-js/${VERSION}`;
    if (target.auth) {
      if (!this.#apiKey) {
        throw new AuthenticationError(
          'This call needs an API key — make it from your server, not from the browser',
        );
      }
      headers['Authorization'] = `Bearer ${this.#apiKey}`;
    }
    if (idempotencyKey !== undefined && target.auth) headers['Idempotency-Key'] = idempotencyKey;
    if (spec.paid && spec.options?.maxCredits !== undefined) {
      headers['X-Vekol-Max-Credits'] = String(spec.options.maxCredits);
    }
    let body: BodyInit | undefined;
    if (spec.json !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(spec.json);
    } else if (spec.body) {
      body = spec.body();
      if (spec.contentType) headers['Content-Type'] = spec.contentType;
    }

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const onAbort = (): void => controller.abort(signal?.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    let keepListening = false;
    try {
      const res = await this.#fetch(target.url, {
        method: spec.method,
        headers,
        body,
        // Never follow a redirect: it could carry the Authorization header to another host.
        redirect: 'error',
        signal: controller.signal,
      });
      if (!res.ok) throw await this.#errorFrom(res);
      if (spec.stream) {
        if (!res.body) throw new APIConnectionError('The server sent no body to stream');
        keepListening = true; // the caller's signal keeps cancelling the stream
        return { status: res.status, headers: res.headers, bytes: new ArrayBuffer(0), stream: guardStream(res.body) };
      }
      return { status: res.status, headers: res.headers, bytes: await res.arrayBuffer(), stream: null };
    } catch (err) {
      if (err instanceof VekolError) throw err;
      if (timedOut) {
        throw new APITimeoutError(`${spec.method} ${target.label} timed out after ${timeoutMs} ms`, {
          cause: err,
        });
      }
      if (signal?.aborted) throw signal.reason ?? err;
      const text = this._redact(causeText(err)).slice(0, MAX_MESSAGE);
      const redirect = /redirect/i.test(text);
      const failure = new APIConnectionError(
        redirect
          ? `${spec.method} ${target.label}: the server answered with a redirect, which is refused`
          : `Could not reach the Vekol API (${spec.method} ${target.label}): ${text || 'network error'}`,
        { cause: err },
      );
      if (redirect) sentHint.set(failure, 'redirect');
      else if (NEVER_SENT.has(errorCodeOf(err))) sentHint.set(failure, 'never-sent');
      throw failure;
    } finally {
      clearTimeout(timer);
      if (!keepListening) signal?.removeEventListener('abort', onAbort);
    }
  }

  async #errorFrom(res: Response): Promise<VekolError> {
    let message = '';
    let code: string | undefined;
    let warming = false;
    let wouldCost: number | undefined;
    try {
      const text = (await res.text()).slice(0, MAX_ERROR_BODY);
      const parsed: unknown = JSON.parse(text);
      if (parsed !== null && typeof parsed === 'object') {
        const body = parsed as { message?: unknown; errorCode?: unknown; warming?: unknown; credits?: unknown };
        if (typeof body.credits === 'number' && Number.isFinite(body.credits)) wouldCost = body.credits;
        if (typeof body.message === 'string') message = body.message;
        if (typeof body.errorCode === 'string') code = body.errorCode.slice(0, 64);
        warming = body.warming === true;
      }
    } catch {
      // Not JSON (a proxy's HTML error page, a cut connection): the status says enough.
    }
    message = this._redact(message || `HTTP ${res.status}`).slice(0, MAX_MESSAGE);
    const init = { status: res.status, code };
    switch (res.status) {
      case 401:
        return new AuthenticationError(message, init);
      case 402:
        return code === 'MAX_CREDITS_EXCEEDED'
          ? new MaxCreditsExceededError(message, { ...init, credits: wouldCost })
          : new InsufficientCreditsError(message, init);
      case 403:
        return new PermissionDeniedError(message, init);
      case 404:
        return new NotFoundError(message, init);
      case 409:
      case 422:
        if (code === 'IDEMPOTENCY_NOT_REPLAYABLE') {
          return new IdempotencyError(
            'The first attempt of this call completed on the server and was charged, but its answer ' +
              '(audio, or a very large result) was lost with the connection and is not kept, so it cannot ' +
              'be sent again. Nothing was charged now. Send a new request (a new idempotency key) to get it.',
            init,
          );
        }
        if (code?.startsWith('IDEMPOTENCY_')) {
          return new IdempotencyError(message, { ...init, retryAfter: retryAfterSeconds(res.headers) });
        }
        return new BadRequestError(message, init);
      case 429:
        return new RateLimitError(message, { ...init, retryAfter: retryAfterSeconds(res.headers) });
      default:
        if (res.status === 503 && warming) {
          const error = new EngineWarmingError(message, init);
          const after = retryAfterSeconds(res.headers);
          if (after !== undefined) warmingRetryAfter.set(error, after);
          return error;
        }
        return res.status >= 500 ? new ServerError(message, init) : new BadRequestError(message, init);
    }
  }

  /** A JSON call: unwraps the `{success, message, data}` envelope. @internal */
  async _json<T>(spec: CallSpec): Promise<{ data: T; credits: Credits }> {
    const res = await this._call(spec);
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(res.bytes));
    } catch (cause) {
      throw new VekolError('The server answered with something that is not JSON', {
        status: res.status,
        cause,
      });
    }
    const envelope = parsed as { success?: unknown; data?: unknown } | null;
    if (envelope === null || typeof envelope !== 'object' || envelope.success !== true || !('data' in envelope)) {
      throw new VekolError('The server answered in an unexpected shape', { status: res.status });
    }
    return { data: envelope.data as T, credits: creditsFrom(res.headers) };
  }
}

function positive(value: number | undefined, fallback: number, name: string, zeroOk = false): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || (!zeroOk && value === 0)) {
    throw new VekolError(`${name} must be a ${zeroOk ? 'non-negative' : 'positive'} number`);
  }
  return value;
}

/** A body stream whose failures surface as APIConnectionError instead of a bare TypeError. */
function guardStream(source: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (cause) {
        const aborted = (cause as { name?: string } | null)?.name === 'AbortError';
        controller.error(
          aborted
            ? cause
            : new APIConnectionError('The stream was cut before it finished', { cause }),
        );
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}

/** Percent-encode one path segment (job ids, upload ids, language codes). @internal */
export function seg(value: string | number): string {
  const text = String(value);
  if (!text || text === '.' || text === '..') throw new VekolError('Invalid id');
  return encodeURIComponent(text);
}
