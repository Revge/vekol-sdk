import { type APIClient, type Credits, type RequestOptions, pickOptions, isBrowser } from '../core.js';
import { VekolError } from '../errors.js';
import { type FileInput, type FileOptions, openSource, sourceToBlob } from '../files.js';
import { SttStream } from '../realtime.js';

export interface Transcription extends Credits {
  text: string;
  /** How long the engine took, in ms. */
  durationMs: number;
}

export interface TranscribeOptions extends FileOptions, RequestOptions {
  /**
   * `ckb` (Sorani, default) | `kmr` (Kurmanji) | `bad` (Badini) | `ar` | `en`. There is no
   * auto-detect: Kurmanji and Badini in particular must be chosen.
   */
  language?: 'ckb' | 'kmr' | 'bad' | 'ar' | 'en' | (string & {});
}

export interface StreamToken {
  /** Works once, for `expiresIn` seconds. Hand it to the browser. */
  token: string;
  expiresIn: number;
  /** The WebSocket address to connect to. */
  url: string;
}

export interface SttStreamParams {
  /** `ckb` (Sorani, default) | `kmr` (Kurmanji) | `bad` (Badini) | `ar` | `en`. */
  language?: 'ckb' | 'kmr' | 'bad' | 'ar' | 'en';
  /** Send quick drafts while a phrase is being spoken. Default true. */
  partials?: boolean;
  /** The pause that ends a phrase, 300 – 2000 ms. Default 600. */
  silenceMs?: number;
  /**
   * A one-time token from `createStreamToken()`. Required in a browser. On a server, leave
   * it out: the API key is sent in the handshake's Authorization header.
   */
  token?: string;
}


export class Stt {
  constructor(private readonly client: APIClient) {}

  async #upload(
    path: string,
    file: FileInput,
    opts: TranscribeOptions,
    safeToRepeat: boolean,
  ): Promise<Transcription> {
    const source = await openSource(file, opts, 'audio');
    try {
      const blob = await sourceToBlob(source);
      const { data, credits } = await this.client._json<{ text?: unknown; durationMs?: unknown }>({
        method: 'POST',
        path,
        body: () => {
          const form = new FormData();
          form.append('audio', blob, source.name);
          if (opts.language) form.append('language', opts.language);
          return form;
        },
        safeToRepeat,
        keyed: !safeToRepeat,
        replayable: source.replayable !== false,
        paid: !safeToRepeat,
        options: pickOptions(opts),
      });
      return {
        text: typeof data?.text === 'string' ? data.text : '',
        durationMs: Number(data?.durationMs) || 0,
        ...credits,
      };
    } finally {
      await source.close?.();
    }
  }

  /**
   * Transcribe an audio file (wav, mp3, m4a, webm, ogg, flac; up to 25 MB and 10 minutes).
   * 5 credits per started minute.
   */
  transcribe(file: FileInput, opts: TranscribeOptions = {}): Promise<Transcription> {
    return this.#upload('/v1/stt', file, opts, false);
  }

  /**
   * A fast, rough transcript of a short clip (up to 8 MB) — free, for previews. Use
   * `transcribe()` for the accurate text, or `stream()` for a live microphone.
   */
  realtime(file: FileInput, opts: FileOptions & RequestOptions = {}): Promise<Transcription> {
    return this.#upload('/v1/stt/realtime', file, opts, true);
  }

  /**
   * A one-time token (valid 60 seconds) that lets a browser open a live session without
   * ever seeing the API key. Call this on your server.
   */
  async createStreamToken(opts: RequestOptions = {}): Promise<StreamToken> {
    const { data } = await this.client._json<StreamToken>({
      method: 'POST',
      path: '/v1/stt/stream/token',
      safeToRepeat: true, // free; an unused token simply expires
      options: pickOptions(opts),
    });
    if (typeof data?.token !== 'string' || !data.token) {
      throw new VekolError('The server did not return a token');
    }
    return { token: data.token, expiresIn: Number(data.expiresIn) || 0, url: String(data.url ?? '') };
  }

  /**
   * Open a live speech-to-text session (WebSocket). 5 credits per started minute of speech;
   * the first minute is charged when the session opens.
   *
   * How it authenticates: with `token` → `?token=` in the address (the browser way). Without
   * one, on a server: the API key goes in the handshake's Authorization header when you
   * passed a `WebSocket` constructor (the `ws` package); with only the runtime's built-in
   * WebSocket (which cannot set headers) the SDK first fetches a one-time token for you.
   * The API key itself is never put in an address.
   */
  async stream(params: SttStreamParams = {}): Promise<SttStream> {
    const url = new URL(this.client.baseURL.replace(/^http/, 'ws') + '/v1/stt/stream');
    if (params.language !== undefined) {
      if (!['ckb', 'kmr', 'bad', 'ar', 'en'].includes(params.language)) {
        throw new VekolError('language must be ckb, kmr, bad, ar or en');
      }
      url.searchParams.set('language', params.language);
    }
    if (params.partials !== undefined) url.searchParams.set('partials', params.partials ? 'true' : 'false');
    if (params.silenceMs !== undefined) {
      const ms = params.silenceMs;
      if (!Number.isInteger(ms) || ms < 300 || ms > 2000) {
        throw new VekolError('silenceMs must be a whole number from 300 to 2000');
      }
      url.searchParams.set('silence_ms', String(ms));
    }

    let token = params.token;
    let withKey = false;
    if (token === undefined) {
      if (isBrowser()) {
        throw new VekolError(
          'In a browser, live speech-to-text needs a token: have your server call ' +
            'stt.createStreamToken() and pass the result here as { token }',
        );
      }
      if (this.client._hasInjectedWebSocket) withKey = true;
      else if (typeof (globalThis as { WebSocket?: unknown }).WebSocket === 'function') {
        token = (await this.createStreamToken()).token;
      }
      // else: no WebSocket at all — _openSocket explains how to pass one.
    }
    if (token !== undefined) {
      if (typeof token !== 'string' || !/^[\x21-\x7e]{1,4096}$/.test(token)) {
        throw new VekolError('token is not valid');
      }
      url.searchParams.set('token', token);
    }
    return new SttStream(this.client._openSocket(url.href, withKey));
  }
}
