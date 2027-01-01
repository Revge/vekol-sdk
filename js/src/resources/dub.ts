import { type APIClient, type Credits, type RequestOptions, pickOptions, seg } from '../core.js';
import { VekolError } from '../errors.js';
import { type FileInput } from '../files.js';
import { type MediaUploadOptions, type WaitOptions, pollJob, sendMedia } from '../jobs.js';

export interface DubJob {
  id: string;
  status: 'queued' | 'processing' | 'done' | 'failed';
  stage: string;
  /** 0 – 100. */
  progress: number;
  sourceLanguage: string;
  targetLanguage: string;
  voice: 'actor' | 'native';
  name: string;
  kind: string;
  durationSeconds: number;
  credits: number;
  /** Number of speakers found. */
  speakers: number;
  /** Number of spoken lines. */
  lines: number;
  editable: boolean;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
  /** When the result is deleted (72 hours after it is made). */
  expiresAt: string | null;
  /** A signed, short-lived link to the dubbed file — `null` until `status` is `done`. */
  fileUrl: string | null;
}

export interface DubLine {
  id: number;
  start: number;
  end: number;
  speaker: string;
  /** What was said. */
  source: string;
  /** What the dub says. */
  text: string;
}

export interface DubLines {
  editable: boolean;
  revisionsLeft: number;
  lines: DubLine[];
}

export interface DubCreateOptions extends MediaUploadOptions {
  /** Language to dub into: `ckb`, `kmr`, `bad`, `ar`, `ar-iq`, `en`, `fa`, `tr` … */
  target: string;
  /** The spoken language. Default: detect. Kurmanji (`kmr`) and Badini (`bad`) are never detected — name them. */
  source?: string;
  /** `actor` (default) keeps each speaker's own voice; `native` uses a native voice. */
  voice?: 'actor' | 'native';
  /**
   * Must be `true`: you confirm that you hold the rights to the content and to the voices
   * in it. The API refuses the dub without it.
   */
  rightsAccepted: true;
}

export interface Download {
  data: ArrayBuffer;
  contentType: string;
}

export interface DownloadStream {
  stream: ReadableStream<Uint8Array>;
  contentType: string;
  /** From `Content-Length`, or `null`. */
  size: number | null;
}


export class Dub {
  constructor(private readonly client: APIClient) {}

  /**
   * Start a dub of a video or audio file (up to 15 minutes). Returns at once; follow it with
   * `wait()` or `get()`. 250 credits per started minute, refunded in full if the dub fails.
   * Needs a key with the `tts` scope.
   */
  async create(file: FileInput, opts: DubCreateOptions): Promise<DubJob & Credits> {
    if (typeof opts?.target !== 'string' || !opts.target.trim()) {
      throw new VekolError('"target" (the language to dub into) is required');
    }
    if (opts.rightsAccepted !== true) {
      throw new VekolError(
        'Set rightsAccepted: true to confirm you hold the rights to the content and the voices in it',
      );
    }
    const { form, source, replayable } = await sendMedia(this.client, '/v1/dub', file, opts, {
      target: opts.target,
      source: opts.source,
      voice: opts.voice,
      rightsAccepted: 'true',
    });
    try {
      const { data, credits } = await this.client._json<DubJob>({
        method: 'POST',
        path: '/v1/dub',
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

  async get(id: string, opts: RequestOptions = {}): Promise<DubJob> {
    const { data } = await this.client._json<DubJob>({
      method: 'GET',
      path: `/v1/dub/${seg(id)}`,
      safeToRepeat: true,
      options: pickOptions(opts),
    });
    return data;
  }

  async list(opts: RequestOptions = {}): Promise<DubJob[]> {
    const { data } = await this.client._json<DubJob[]>({
      method: 'GET',
      path: '/v1/dub',
      safeToRepeat: true,
      options: pickOptions(opts),
    });
    return Array.isArray(data) ? data : [];
  }

  /** The lines of a finished dub: speaker, timing, original and dubbed text. */
  async lines(id: string, opts: RequestOptions = {}): Promise<DubLines> {
    const { data } = await this.client._json<DubLines>({
      method: 'GET',
      path: `/v1/dub/${seg(id)}/lines`,
      safeToRepeat: true,
      options: pickOptions(opts),
    });
    return data;
  }

  /**
   * Change what some lines say. Only those lines are voiced again (free; a dub can be
   * revised a limited number of times). `wait()` again for the new file.
   */
  async updateLines(
    id: string,
    edits: Array<{ id: number; text: string }>,
    opts: RequestOptions = {},
  ): Promise<DubJob & { replayed: boolean }> {
    if (!Array.isArray(edits) || !edits.length) {
      throw new VekolError('"edits" must be a non-empty list of { id, text }');
    }
    const { data, credits } = await this.client._json<DubJob>({
      method: 'PUT',
      path: `/v1/dub/${seg(id)}/lines`,
      json: { edits: edits.map((e) => ({ id: e.id, text: e.text })) },
      safeToRepeat: false, // each accepted edit uses up one of the dub's revisions
      keyed: true,
      options: pickOptions(opts),
    });
    return { ...data, replayed: credits.replayed };
  }

  async delete(id: string, opts: RequestOptions = {}): Promise<void> {
    await this.client._json<null>({
      method: 'DELETE',
      path: `/v1/dub/${seg(id)}`,
      safeToRepeat: true,
      options: pickOptions(opts),
    });
  }

  /** Wait until the dub is done. Throws `JobFailedError` / `APITimeoutError`. */
  wait(id: string, opts: WaitOptions<DubJob> = {}): Promise<DubJob> {
    return pollJob('Dub', (signal) => this.get(id, { signal }), (job) => job.status === 'done', opts);
  }

  async #fileUrl(from: string | { fileUrl?: string | null }, opts: RequestOptions): Promise<string> {
    if (typeof from === 'string' && /^https?:\/\//i.test(from)) return from;
    const job = typeof from === 'string' ? await this.get(from, pickOptions(opts)) : from;
    if (typeof job?.fileUrl !== 'string' || !job.fileUrl) {
      throw new VekolError('This dub has no file yet — wait until its status is "done"');
    }
    return job.fileUrl;
  }

  /**
   * The dubbed file as a stream — pass a job, a job id, or a `fileUrl`. The link must be
   * https; the API key is sent only if the link is on the API's own origin.
   */
  async downloadStream(
    from: string | { fileUrl?: string | null },
    opts: RequestOptions = {},
  ): Promise<DownloadStream> {
    const res = await this.client._call({
      method: 'GET',
      url: await this.#fileUrl(from, opts),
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

  /** The dubbed file in memory. For large videos prefer `downloadStream()`. */
  async download(
    from: string | { fileUrl?: string | null },
    opts: RequestOptions = {},
  ): Promise<Download> {
    const res = await this.client._call({
      method: 'GET',
      url: await this.#fileUrl(from, opts),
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
