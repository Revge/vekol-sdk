import { type APIClient, type Credits, type RequestOptions, pickOptions, seg } from '../core.js';
import { VekolError } from '../errors.js';
import { type FileInput } from '../files.js';
import { type MediaUploadOptions, type WaitOptions, pollJob, sendMedia } from '../jobs.js';
import { type Download, type DownloadStream } from './dub.js';

export interface SubtitleTrackInfo {
  /** Language code of this track. */
  language: string;
  kind: 'original' | 'translation';
  status: 'pending' | 'ready' | 'failed';
  /** Number of subtitle lines. */
  lines: number;
  error: string | null;
}

export interface SubtitleJob {
  id: string;
  status: 'queued' | 'processing' | 'done' | 'failed';
  stage: string;
  /** 0 – 100. */
  progress: number;
  /** The spoken language (`auto` until it is detected). */
  language: string;
  name: string;
  kind: string;
  durationSeconds: number;
  /** What the project has cost so far. */
  credits: number;
  /** True when the project was asked to tell the speakers apart. */
  speakers: boolean;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
  /** True while the uploaded video is kept (the project was started with `keepMedia`). */
  mediaKept: boolean;
  /** When the kept video is deleted (72 hours after the upload), or `null`. */
  mediaExpiresAt: string | null;
  tracks: SubtitleTrackInfo[];
}

export interface SubtitleCue {
  /** Seconds. */
  start: number;
  end: number;
  text: string;
  /** Who says it (1 = the first person to speak) — only when speakers were detected. */
  speaker?: number;
}

export interface SubtitleTrack {
  language: string;
  kind: 'original' | 'translation';
  speakers: Array<{ id: number; name: string }>;
  cues: SubtitleCue[];
}

export interface SubtitleCreateOptions extends MediaUploadOptions {
  /**
   * The spoken language (`ckb`, `kmr`, `bad`, `ar`, `en`, `fa`, `tr` …). Default: detect.
   * Kurmanji (`kmr`) and Badini (`bad`) are never detected — name them.
   */
  language?: string;
  /** Languages to translate into (each is billed per minute). */
  translate?: string[] | string;
  /** Tell the speakers apart. */
  speakers?: boolean;
  /**
   * Keep the uploaded video for 72 hours so a video with burned-in subtitles can be made
   * from it (`burn()`). Without it the upload is deleted as soon as the subtitles are made.
   */
  keepMedia?: boolean;
}

/** The burned-in video of a project: at most one at a time. */
export interface SubtitleBurn {
  /** `none` = no burn was started for this project. */
  status: 'none' | 'queued' | 'running' | 'done' | 'failed';
  /** 0 – 100. */
  progress: number;
  /** A signed, short-lived link to the MP4 on the API host — `null` until `status` is `done`. */
  url: string | null;
  error: string | null;
}

export interface SubtitleBurnOptions extends RequestOptions {
  /** Which track to draw: `"original"` or the language code of any ready track. */
  language: string;
  /** Text size. Default `medium`. */
  size?: 'small' | 'medium' | 'large';
  /** `outline` (default) draws outlined text; `box` puts it on a dark band. */
  look?: 'outline' | 'box';
  /** Default `bottom`. */
  position?: 'bottom' | 'top';
  /** Lead each speaker's turn with their name. */
  speakers?: boolean;
}

export interface SubtitleTrackOptions extends RequestOptions {
  /** `json` (default) gives the cues; `srt`, `vtt` and `txt` give the file's text. */
  format?: 'json' | 'srt' | 'vtt' | 'txt';
  /** In srt/vtt/txt: lead each speaker's turn with their name. */
  speakers?: boolean;
}


export class Subtitles {
  constructor(private readonly client: APIClient) {}

  /**
   * Start a subtitle project for a video or audio file (up to 60 minutes). Returns at once;
   * follow it with `wait()` or `get()`. 5 credits per started minute, plus 6 per minute for
   * each language in `translate`; refunded if the job fails. Large files are uploaded in
   * 8 MB pieces automatically. Pass `keepMedia: true` if you want a burned-in video later.
   */
  async create(file: FileInput, opts: SubtitleCreateOptions = {}): Promise<SubtitleJob & Credits> {
    const translate = Array.isArray(opts.translate) ? opts.translate.join(',') : opts.translate;
    const { form, source, replayable } = await sendMedia(this.client, '/v1/subtitles', file, opts, {
      language: opts.language,
      translate: translate || undefined,
      speakers: opts.speakers ? 'true' : undefined,
      keepMedia: opts.keepMedia ? 'true' : undefined,
    });
    try {
      const { data, credits } = await this.client._json<SubtitleJob>({
        method: 'POST',
        path: '/v1/subtitles',
        body: form,
        safeToRepeat: false,
        keyed: true,
        replayable,
      paid: true,
        defaultTimeoutMs: 10 * 60_000,
        options: pickOptions(opts),
      });
      opts.onProgress?.({ loaded: source.size, total: source.size });
      return { ...data, ...credits };
    } finally {
      await source.close?.();
    }
  }

  /** The state of one project. */
  async get(id: string, opts: RequestOptions = {}): Promise<SubtitleJob> {
    const { data } = await this.client._json<SubtitleJob>({
      method: 'GET',
      path: `/v1/subtitles/${seg(id)}`,
      safeToRepeat: true,
      options: pickOptions(opts),
    });
    return data;
  }

  /** The most recent projects of your organization. */
  async list(opts: RequestOptions = {}): Promise<SubtitleJob[]> {
    const { data } = await this.client._json<SubtitleJob[]>({
      method: 'GET',
      path: '/v1/subtitles',
      safeToRepeat: true,
      options: pickOptions(opts),
    });
    return Array.isArray(data) ? data : [];
  }

  /** One language of a project (`"original"` works as the language). */
  track(id: string, language: string, opts?: SubtitleTrackOptions & { format?: 'json' }): Promise<SubtitleTrack>;
  track(id: string, language: string, opts: SubtitleTrackOptions & { format: 'srt' | 'vtt' | 'txt' }): Promise<string>;
  async track(id: string, language: string, opts: SubtitleTrackOptions = {}): Promise<SubtitleTrack | string> {
    const format = opts.format ?? 'json';
    if (!['json', 'srt', 'vtt', 'txt'].includes(format)) {
      throw new VekolError('format must be json, srt, vtt or txt');
    }
    const spec = {
      method: 'GET' as const,
      path: `/v1/subtitles/${seg(id)}/tracks/${seg(language)}`,
      query: { format, speakers: opts.speakers ? 'true' : undefined },
      safeToRepeat: true,
      options: pickOptions(opts),
    };
    if (format === 'json') return (await this.client._json<SubtitleTrack>(spec)).data;
    const res = await this.client._call({ ...spec, accept: '*/*' });
    return new TextDecoder().decode(res.bytes);
  }

  /** Translate a finished project into one more language. 6 credits per started minute. */
  async translate(id: string, language: string, opts: RequestOptions = {}): Promise<SubtitleJob & Credits> {
    if (typeof language !== 'string' || !language.trim()) {
      throw new VekolError('A translation language is required');
    }
    const { data, credits } = await this.client._json<SubtitleJob>({
      method: 'POST',
      path: `/v1/subtitles/${seg(id)}/translate`,
      json: { language },
      safeToRepeat: false,
      keyed: true,
      paid: true,
      options: pickOptions(opts),
    });
    return { ...data, ...credits };
  }

  async delete(id: string, opts: RequestOptions = {}): Promise<void> {
    await this.client._json<null>({
      method: 'DELETE',
      path: `/v1/subtitles/${seg(id)}`,
      safeToRepeat: true,
      options: pickOptions(opts),
    });
  }

  /**
   * Wait until the project is done and no translation is still pending. Throws
   * `JobFailedError` if it failed and `APITimeoutError` if `timeoutMs` passes first. A single
   * failed translation does not throw — look at `tracks[].status`.
   */
  wait(id: string, opts: WaitOptions<SubtitleJob> = {}): Promise<SubtitleJob> {
    return pollJob(
      'Subtitle project',
      (signal) => this.get(id, { signal }),
      (job) => job.status === 'done' && !job.tracks?.some((t) => t.status === 'pending'),
      opts,
    );
  }

  /**
   * Start making a video with the subtitles burned into the picture (an MP4). Free. Needs a
   * video project that was started with `keepMedia: true`, not longer than 30 minutes, and
   * a ready track; one burn runs at a time per organization (429 otherwise). Returns at
   * once; follow it with `waitBurn()` or `getBurn()`.
   */
  async burn(id: string, opts: SubtitleBurnOptions): Promise<SubtitleBurn & { replayed: boolean }> {
    if (typeof opts?.language !== 'string' || !opts.language.trim()) {
      throw new VekolError('"language" is required: "original" or the code of a ready track');
    }
    check('size', opts.size, ['small', 'medium', 'large']);
    check('look', opts.look, ['outline', 'box']);
    check('position', opts.position, ['bottom', 'top']);
    const { data, credits } = await this.client._json<SubtitleBurn>({
      method: 'POST',
      path: `/v1/subtitles/${seg(id)}/burn`,
      json: {
        language: opts.language,
        size: opts.size,
        look: opts.look,
        position: opts.position,
        speakers: opts.speakers === undefined ? undefined : opts.speakers === true,
      },
      safeToRepeat: false, // a second start is refused while the first is running
      keyed: true,
      options: pickOptions(opts),
    });
    return { ...data, replayed: credits.replayed };
  }

  /** The state of a project's burned-in video (`status: "none"` when none was started). */
  async getBurn(id: string, opts: RequestOptions = {}): Promise<SubtitleBurn> {
    const { data } = await this.client._json<SubtitleBurn>({
      method: 'GET',
      path: `/v1/subtitles/${seg(id)}/burn`,
      safeToRepeat: true,
      options: pickOptions(opts),
    });
    return data;
  }

  /**
   * Wait until the burned-in video is done. Throws `JobFailedError` if the burn failed,
   * `APITimeoutError` if `timeoutMs` passes first, and a `VekolError` when no burn was started.
   */
  waitBurn(id: string, opts: WaitOptions<SubtitleBurn> = {}): Promise<SubtitleBurn> {
    return pollJob(
      'Burned-in video',
      async (signal) => {
        const burn = await this.getBurn(id, { signal });
        if (burn?.status === 'none') {
          throw new VekolError('No burned-in video was started for this project — call burn() first');
        }
        return burn;
      },
      (burn) => burn.status === 'done',
      opts,
    );
  }

  async #burnUrl(from: string | { url?: string | null }, opts: RequestOptions): Promise<string> {
    if (typeof from === 'string' && /^https?:\/\//i.test(from)) return from;
    const burn = typeof from === 'string' ? await this.getBurn(from, pickOptions(opts)) : from;
    if (typeof burn?.url !== 'string' || !burn.url) {
      throw new VekolError('This project has no burned-in video yet — wait until the burn\'s status is "done"');
    }
    return burn.url;
  }

  /**
   * The burned-in video as a stream — pass a project id, a burn (from `waitBurn()`) or its
   * `url`. The link must be https and on the API's own host (or one of `downloadHosts`); the
   * API key is sent only if the link is on the API's own origin.
   */
  async downloadBurnStream(
    from: string | { url?: string | null },
    opts: RequestOptions = {},
  ): Promise<DownloadStream> {
    const res = await this.client._call({
      method: 'GET',
      url: await this.#burnUrl(from, opts),
      accept: '*/*',
      safeToRepeat: true,
      stream: true,
      options: pickOptions(opts),
    });
    const length = Number(res.headers.get('content-length') ?? NaN);
    return {
      stream: res.stream as ReadableStream<Uint8Array>,
      contentType: res.headers.get('content-type') ?? 'application/octet-stream',
      size: Number.isFinite(length) ? length : null,
    };
  }

  /** The burned-in video in memory. For large videos prefer `downloadBurnStream()`. */
  async downloadBurn(
    from: string | { url?: string | null },
    opts: RequestOptions = {},
  ): Promise<Download> {
    const res = await this.client._call({
      method: 'GET',
      url: await this.#burnUrl(from, opts),
      accept: '*/*',
      safeToRepeat: true,
      defaultTimeoutMs: 10 * 60_000,
      options: pickOptions(opts),
    });
    return {
      data: res.bytes,
      contentType: res.headers.get('content-type') ?? 'application/octet-stream',
    };
  }
}

function check(name: string, value: unknown, allowed: readonly string[]): void {
  if (value !== undefined && !allowed.includes(value as string)) {
    throw new VekolError(`${name} must be ${allowed.slice(0, -1).join(', ')} or ${allowed.at(-1)}`);
  }
}
