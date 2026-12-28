import { type WebSocketLike } from './core.js';
import {
  APIConnectionError,
  AuthenticationError,
  BadRequestError,
  EngineWarmingError,
  InsufficientCreditsError,
  PermissionDeniedError,
  RateLimitError,
  ServerError,
  VekolError,
} from './errors.js';

/** The server is ready: send audio now. */
export interface SttReady {
  type: 'ready';
  sessionId: string;
  sampleRate: number;
  language: string;
  maxSeconds: number;
}
/** The phrase so far — replaces the previous partial of the same `utterance`. */
export interface SttPartial {
  type: 'partial';
  utterance: number;
  text: string;
}
/** The finished phrase (the accurate text); times in seconds since the session began. */
export interface SttFinal {
  type: 'final';
  utterance: number;
  text: string;
  start: number;
  end: number;
}
/** Sent each time credits are charged. `charged` is the session total. */
export interface SttCredits {
  type: 'credits';
  charged: number;
  balance: number;
}
/** Last message of a session that ended with `end()`. */
export interface SttClosed {
  type: 'closed';
  seconds: number;
  credits: number;
}
/** An error the session survived (`transcription_failed`: one phrase was lost). */
export interface SttErrorMessage {
  type: 'error';
  code: string;
  message: string;
}
export type SttStreamMessage =
  | SttReady
  | SttPartial
  | SttFinal
  | SttCredits
  | SttClosed
  | SttErrorMessage;

export interface SttStreamEvents {
  ready: (event: SttReady) => void;
  partial: (event: SttPartial) => void;
  final: (event: SttFinal) => void;
  credits: (event: SttCredits) => void;
  /** Every error: server `error` messages (see `.code`) and connection failures. */
  error: (error: VekolError) => void;
  /** The server's summary after `end()`. */
  closed: (event: SttClosed) => void;
  /** The socket is closed (always the last event). */
  close: (info: { code: number; reason: string }) => void;
}

/** Larger text messages than this are not parsed: the session is closed instead. */
const MAX_MESSAGE_CHARS = 1_000_000;
/** One binary message carries at most this much audio (the server's limit is 64 KB). */
const MAX_AUDIO_MESSAGE = 32 * 1024;
/** Audio handed in before `ready` is kept up to this size (about a minute). */
const MAX_PENDING_BYTES = 2 * 1024 * 1024;
const LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
const str = (v: unknown, max = 100_000): string | undefined =>
  typeof v === 'string' ? v.slice(0, max) : undefined;
const num = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined;

/**
 * Check a server message: it must be a JSON object with a known `type` and fields of the
 * right kinds. Anything else is dropped (returns `undefined`) — it is never acted on.
 */
export function parseServerMessage(raw: string): SttStreamMessage | undefined {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isObject(data)) return undefined;
  switch (data['type']) {
    case 'ready': {
      const sessionId = str(data['sessionId'], 200);
      if (sessionId === undefined) return undefined;
      return {
        type: 'ready',
        sessionId,
        sampleRate: num(data['sampleRate']) ?? 16000,
        language: str(data['language'], 40) ?? '',
        maxSeconds: num(data['maxSeconds']) ?? 0,
      };
    }
    case 'partial': {
      const text = str(data['text']);
      const utterance = num(data['utterance']);
      if (text === undefined || utterance === undefined) return undefined;
      return { type: 'partial', utterance, text };
    }
    case 'final': {
      const text = str(data['text']);
      const utterance = num(data['utterance']);
      if (text === undefined || utterance === undefined) return undefined;
      return {
        type: 'final',
        utterance,
        text,
        start: num(data['start']) ?? 0,
        end: num(data['end']) ?? 0,
      };
    }
    case 'credits': {
      const charged = num(data['charged']);
      const balance = num(data['balance']);
      if (charged === undefined || balance === undefined) return undefined;
      return { type: 'credits', charged, balance };
    }
    case 'error': {
      const code = str(data['code'], 64);
      if (code === undefined) return undefined;
      return { type: 'error', code, message: str(data['message'], 500) ?? code };
    }
    case 'closed':
      return { type: 'closed', seconds: num(data['seconds']) ?? 0, credits: num(data['credits']) ?? 0 };
    default:
      return undefined;
  }
}

function errorForCode(code: string, message: string): VekolError {
  const init = { code };
  switch (code) {
    case 'insufficient_credits':
      return new InsufficientCreditsError(message, init);
    case 'warming':
      return new EngineWarmingError(message, init);
    case 'too_fast':
    case 'busy':
      return new RateLimitError(message, init);
    case 'bad_message':
      return new BadRequestError(message, init);
    case 'server_error':
    case 'shutting_down':
      return new ServerError(message, init);
    default:
      return new VekolError(message, init);
  }
}

function errorForHandshake(status: number): VekolError {
  const init = { status };
  const text = `The live speech-to-text connection was refused (HTTP ${status})`;
  if (status === 401) return new AuthenticationError(text, init);
  if (status === 402) return new InsufficientCreditsError(text, init);
  if (status === 403) return new PermissionDeniedError(text, init);
  if (status === 429) return new RateLimitError(text, init);
  if (status === 503) return new EngineWarmingError(text, init);
  return new APIConnectionError(text, init);
}

function errorForClose(code: number): VekolError | undefined {
  switch (code) {
    case 1000:
    case 1005:
      return undefined;
    case 1001:
      return new APIConnectionError('The server is restarting — connect again', { code: 'restarting' });
    case 1008:
      return new BadRequestError('The session was closed: a limit was reached or a message was not accepted', { code: 'policy' });
    case 1011:
      return new ServerError('The session was closed by a server error', { code: 'server_error' });
    case 4402:
      return new InsufficientCreditsError('Not enough credits', { code: 'insufficient_credits' });
    case 4503:
      return new EngineWarmingError('The speech engine is warming up — connect again in a few seconds', { code: 'warming' });
    default:
      return new APIConnectionError(`The live speech-to-text connection was lost (code ${code})`);
  }
}

/**
 * One live speech-to-text session. Send 16 kHz mono 16-bit PCM at the speed of speech;
 * listen with `on(...)` or `for await (const message of session)`.
 */
export class SttStream implements AsyncIterable<SttStreamMessage> {
  /** Resolves when the server is ready for audio; rejects if the connection fails first. */
  readonly ready: Promise<SttReady>;

  readonly #ws: WebSocketLike;
  readonly #listeners = new Map<string, Set<(arg: any) => void>>();
  readonly #pending: Array<string | Uint8Array> = [];
  readonly #queue: SttStreamMessage[] = [];
  #waiters: Array<() => void> = [];
  #pendingBytes = 0;
  #isReady = false;
  #over = false;
  #closing = false;
  #failure: VekolError | undefined;
  #handshakeStatus = 0;
  #summary: SttClosed | undefined;
  #settleReady!: { resolve: (v: SttReady) => void; reject: (e: unknown) => void };
  #ended: Promise<SttClosed | undefined>;
  #settleEnded!: { resolve: (v: SttClosed | undefined) => void; reject: (e: unknown) => void };

  /** @internal — use `vekol.stt.stream()`. */
  constructor(ws: WebSocketLike) {
    this.#ws = ws;
    this.ready = new Promise((resolve, reject) => (this.#settleReady = { resolve, reject }));
    this.#ended = new Promise((resolve, reject) => (this.#settleEnded = { resolve, reject }));
    // Failures are reported through events and iteration too; never as an unhandled rejection.
    this.ready.catch(() => undefined);
    this.#ended.catch(() => undefined);
    try {
      ws.binaryType = 'arraybuffer';
    } catch {
      // read-only in some implementations — the server only sends text anyway
    }
    ws.addEventListener('message', (event: { data?: unknown }) => this.#onMessage(event?.data));
    ws.addEventListener('error', () => undefined); // the close that follows carries the outcome
    ws.addEventListener('close', (event: { code?: number; reason?: string }) =>
      this.#onClose(Number(event?.code) || 1006, typeof event?.reason === 'string' ? event.reason : ''),
    );
    // The `ws` package tells us the HTTP status of a refused handshake (401, 403, 429, 503).
    if (typeof ws.on === 'function') {
      ws.on('unexpected-response', (_req: unknown, res: { statusCode?: number } | undefined) => {
        this.#handshakeStatus = Number(res?.statusCode) || 0;
        try {
          ws.terminate?.();
        } catch {
          // already gone
        }
      });
    }
  }

  /** True until the socket has closed. */
  get open(): boolean {
    return !this.#over;
  }

  /** Listen for an event. Returns a function that removes the listener. */
  on<E extends keyof SttStreamEvents>(event: E, listener: SttStreamEvents[E]): () => void {
    let set = this.#listeners.get(event);
    if (!set) this.#listeners.set(event, (set = new Set()));
    set.add(listener);
    return () => this.off(event, listener);
  }

  off<E extends keyof SttStreamEvents>(event: E, listener: SttStreamEvents[E]): void {
    this.#listeners.get(event)?.delete(listener);
  }

  #emit(event: string, arg: unknown): void {
    for (const listener of [...(this.#listeners.get(event) ?? [])]) {
      try {
        listener(arg);
      } catch {
        // a listener's own bug must not break the session
      }
    }
  }

  #push(message: SttStreamMessage): void {
    this.#queue.push(message);
    this.#wake();
  }

  #wake(): void {
    const waiters = this.#waiters;
    this.#waiters = [];
    for (const w of waiters) w();
  }

  #onMessage(data: unknown): void {
    if (this.#over || typeof data !== 'string') return; // the server speaks JSON text only
    if (data.length > MAX_MESSAGE_CHARS) {
      this.#failure ??= new VekolError('The server sent an oversized message; the session was closed');
      this.#emit('error', this.#failure);
      this.close(1009);
      return;
    }
    const message = parseServerMessage(data);
    if (!message) return;
    switch (message.type) {
      case 'ready':
        this.#isReady = true;
        this.#settleReady.resolve(message);
        this.#emit('ready', message);
        this.#push(message);
        for (const item of this.#pending.splice(0)) this.#ws.send(item);
        this.#pendingBytes = 0;
        break;
      case 'error': {
        const error = errorForCode(message.code, message.message);
        if (message.code === 'transcription_failed') this.#push(message);
        else this.#failure ??= error;
        this.#emit('error', error);
        break;
      }
      case 'closed':
        this.#summary = message;
        this.#emit('closed', message);
        this.#push(message);
        break;
      default:
        this.#emit(message.type, message);
        this.#push(message);
    }
  }

  #onClose(code: number, reason: string): void {
    if (this.#over) return;
    this.#over = true;
    if (!this.#failure && !this.#closing && !this.#summary) {
      const failure = this.#handshakeStatus ? errorForHandshake(this.#handshakeStatus) : errorForClose(code);
      if (failure) {
        this.#failure = failure;
        this.#emit('error', failure);
      }
    }
    const failure = this.#failure;
    if (!this.#isReady) {
      this.#settleReady.reject(failure ?? new APIConnectionError('The session was closed before it was ready'));
    }
    if (failure) this.#settleEnded.reject(failure);
    else this.#settleEnded.resolve(this.#summary);
    this.#emit('close', { code, reason: reason.slice(0, 200) });
    this.#wake();
  }

  #send(item: string | Uint8Array): void {
    if (this.#over || this.#closing) throw new VekolError('The session is closed');
    if (this.#isReady) {
      this.#ws.send(item);
      return;
    }
    const size = typeof item === 'string' ? item.length : item.byteLength;
    if (this.#pendingBytes + size > MAX_PENDING_BYTES) {
      throw new VekolError('Too much audio sent before the session was ready — await session.ready first');
    }
    this.#pendingBytes += size;
    // Copy: the caller may reuse its buffer before the session is ready.
    this.#pending.push(typeof item === 'string' ? item : item.slice());
  }

  /**
   * Send audio: raw PCM, signed 16-bit little-endian, 16,000 Hz, mono — at the speed of
   * speech. Any size; it is cut into messages the server accepts.
   */
  sendAudio(audio: Int16Array | ArrayBuffer | Uint8Array): void {
    let bytes: Uint8Array;
    if (audio instanceof Int16Array) {
      bytes = new Uint8Array(audio.buffer, audio.byteOffset, audio.byteLength);
      if (!LITTLE_ENDIAN) {
        bytes = bytes.slice();
        for (let i = 0; i + 1 < bytes.length; i += 2) {
          const hi = bytes[i] as number;
          bytes[i] = bytes[i + 1] as number;
          bytes[i + 1] = hi;
        }
      }
    } else if (audio instanceof ArrayBuffer) {
      bytes = new Uint8Array(audio);
    } else if (audio instanceof Uint8Array) {
      bytes = audio;
    } else {
      throw new VekolError('sendAudio takes an Int16Array, ArrayBuffer or Uint8Array');
    }
    for (let at = 0; at < bytes.byteLength; at += MAX_AUDIO_MESSAGE) {
      this.#send(bytes.subarray(at, Math.min(bytes.byteLength, at + MAX_AUDIO_MESSAGE)));
    }
  }

  /** End the current phrase now (do not wait for a pause). */
  commit(): void {
    this.#send('{"type":"commit"}');
  }

  /**
   * No more audio: the server finishes the open phrase, sends the last results and closes.
   * Resolves with the server's summary once the socket has closed.
   */
  end(): Promise<SttClosed | undefined> {
    if (!this.#over && !this.#closing) this.#send('{"type":"end"}');
    return this.#ended;
  }

  /** Close at once, without waiting for the last results. */
  close(code = 1000): void {
    if (this.#over || this.#closing) return;
    this.#closing = true;
    try {
      this.#ws.close(code);
    } catch {
      try {
        this.#ws.terminate?.();
      } catch {
        // nothing left to close
      }
    }
  }

  /**
   * Every server message in order. Ends when the socket closes; throws the session's error
   * if it ended badly (out of credits, engine warming, connection lost …).
   */
  async *[Symbol.asyncIterator](): AsyncIterator<SttStreamMessage> {
    for (;;) {
      const next = this.#queue.shift();
      if (next) {
        yield next;
        continue;
      }
      if (this.#over) {
        if (this.#failure) throw this.#failure;
        return;
      }
      await new Promise<void>((resolve) => this.#waiters.push(resolve));
    }
  }
}
