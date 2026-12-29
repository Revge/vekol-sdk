import { type APIClient, type Credits, type RequestOptions, pickOptions, seg } from '../core.js';
import { VekolError } from '../errors.js';
import { type FileInput } from '../files.js';
import { type MediaUploadOptions, type WaitOptions, pollJob, sendMedia } from '../jobs.js';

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
  /** The spoken language (`ckb`, `ar`, `en`, `fa`, `tr` …). Default: detect. */
  language?: string;
  /** Languages to translate into (each is billed per minute). */
  translate?: string[] | string;
  /** Tell the speakers apart. */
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
   * follow it with `wait()` or `get()`. 5 credits per started minute, plus 3 per minute for
   * each language in `translate`; refunded if the job fails. Large files are uploaded in
   * 8 MB pieces automatically.
   */
  async create(file: FileInput, opts: SubtitleCreateOptions = {}): Promise<SubtitleJob & Credits> {
    const translate = Array.isArray(opts.translate) ? opts.translate.join(',') : opts.translate;
    const { form, source, replayable } = await sendMedia(this.client, '/v1/subtitles', file, opts, {
      language: opts.language,
      translate: translate || undefined,
      speakers: opts.speakers ? 'true' : undefined,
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

  /** Translate a finished project into one more language. 3 credits per started minute. */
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
}
