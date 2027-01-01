import { type APIClient, type Credits, type RequestOptions, pickOptions, creditsFrom } from '../core.js';
import { VekolError } from '../errors.js';
import { VOICES, type BuiltInVoice } from '../voices-catalog.js';

export interface TtsParams extends RequestOptions {
  /** The script, up to 20,000 characters. May hold `[happy]…[/happy]` and `[pause 1s]` tags. */
  text: string;
  /** A voice name (`aryan`, `shilan`, `baran`, `grace`, …) or the id of one of your custom voices. */
  voice?: string | number;
  /**
   * `ckb` (Sorani, default) | `kmr` (Kurmanji; Latin letters — text in Arabic letters is
   * converted) | `bad` (Badini; Arabic letters) | `ar` | `en` | `auto`. A named voice sets the
   * language itself, with one exception: the Kurmanji voices (`baran`, `serhad`, `renas`,
   * `welat`, `ciwan`, `berfin`, `zelal`) speak Badini when `language` is `bad`.
   */
  language?: 'ckb' | 'kmr' | 'bad' | 'ar' | 'en' | 'auto' | (string & {});
  quality?: 'fast' | 'balanced' | 'high';
  /** 0.5 – 2.0 (1 = normal). */
  speed?: number;
}

export interface TtsResult extends Credits {
  /** The whole audio file. */
  audio: ArrayBuffer;
  /** `audio/wav`. */
  contentType: string;
  /** How long the engine took to make it, in ms (`X-Duration-Ms`), or `null`. */
  durationMs: number | null;
}

export interface TtsStreamParams extends TtsParams {
  /** `mp3` (default) | `pcm` (raw 16-bit little-endian mono) | `wav`. */
  format?: 'mp3' | 'pcm' | 'wav';
}

export interface TtsStreamResult extends Credits {
  /** The audio, arriving sentence by sentence. Cancel it to stop the synthesis. */
  stream: ReadableStream<Uint8Array>;
  contentType: string;
  /** Sample rate in Hz (`X-Vekol-Sample-Rate`), or `null`. */
  sampleRate: number | null;
}

function body(params: TtsParams & { format?: string }): Record<string, unknown> {
  if (typeof params?.text !== 'string' || !params.text.trim()) {
    throw new VekolError('"text" is required');
  }
  return {
    text: params.text,
    voice: params.voice === undefined ? undefined : String(params.voice),
    language: params.language,
    quality: params.quality,
    speed: params.speed,
    format: params.format,
  };
}


export class Tts {
  constructor(private readonly client: APIClient) {}

  /** Text → one finished WAV file. Costs 1 credit per 150 characters. */
  async create(params: TtsParams): Promise<TtsResult> {
    const res = await this.client._call({
      method: 'POST',
      path: '/v1/tts',
      json: body(params),
      accept: 'audio/wav, application/json',
      safeToRepeat: false,
      keyed: true,
      paid: true,
      options: pickOptions(params),
    });
    const ms = Number(res.headers.get('x-duration-ms') ?? NaN);
    return {
      audio: res.bytes,
      contentType: res.headers.get('content-type') ?? 'audio/wav',
      durationMs: Number.isFinite(ms) ? ms : null,
      ...creditsFrom(res.headers),
    };
  }

  /**
   * Text → audio that starts arriving after about a second. Same price as `create`, charged
   * once when the stream starts. If the stream breaks midway (reading it throws), the API
   * refunds the charge; cancelling it yourself stops the synthesis and keeps the charge.
   * `timeoutMs` covers the time until the stream starts, not the stream itself.
   */
  async stream(params: TtsStreamParams): Promise<TtsStreamResult> {
    const res = await this.client._call({
      method: 'POST',
      path: '/v1/tts/stream',
      json: body(params),
      accept: 'audio/*, application/json',
      safeToRepeat: false,
      keyed: true,
      paid: true,
      stream: true,
      options: pickOptions(params),
    });
    const rate = Number(res.headers.get('x-vekol-sample-rate') ?? NaN);
    return {
      stream: res.stream as ReadableStream<Uint8Array>,
      contentType: res.headers.get('content-type') ?? 'application/octet-stream',
      sampleRate: Number.isFinite(rate) ? rate : null,
      ...creditsFrom(res.headers),
    };
  }
}

export interface VoiceCreateParams extends RequestOptions {
  name: string;
  gender?: 'female' | 'male';
  age?: 'child' | 'young adult' | 'middle-aged' | 'elderly';
  pitch?: 'low' | 'medium' | 'high';
  /** An accent word, e.g. "Kurdish". */
  accent?: string;
}

export interface CustomVoice extends Credits {
  /** Use it as `voice` in text-to-speech. */
  id: number;
  name: string;
  type: 'design' | 'clone' | (string & {});
}

export class Voices {
  constructor(private readonly client: APIClient) {}

  /** Design a voice from attributes for your organization. 20 credits, once. */
  async create(params: VoiceCreateParams): Promise<CustomVoice> {
    if (typeof params?.name !== 'string' || !params.name.trim()) {
      throw new VekolError('A voice name is required');
    }
    const { name, gender, age, pitch, accent } = params;
    const { data, credits } = await this.client._json<Omit<CustomVoice, keyof Credits>>({
      method: 'POST',
      path: '/v1/voices',
      json: { name, gender, age, pitch, accent },
      safeToRepeat: false,
      keyed: true,
      paid: true,
      options: pickOptions(params),
    });
    return { ...data, ...credits };
  }

  /** The built-in voices known to this SDK version. No request is made. */
  list(filter: { language?: BuiltInVoice['language'] } = {}): BuiltInVoice[] {
    return VOICES.filter((v) => !filter.language || v.language === filter.language);
  }
}
