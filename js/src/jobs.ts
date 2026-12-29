import { type APIClient, type RequestOptions, seg } from './core.js';
import { APITimeoutError, JobFailedError, VekolError } from './errors.js';
import { type FileInput, type FileOptions, type UploadSource, asBlobPart, extensionOf, openSource, sourceToBlob } from './files.js';

/** Files larger than this are sent in pieces (one request tops out near 95 MB). */
export const CHUNKED_ABOVE_BYTES = 90 * 1024 * 1024;
const DEFAULT_CHUNK = 8 * 1024 * 1024;

export interface UploadProgress {
  /** Bytes the server has. */
  loaded: number;
  total: number;
}

export interface MediaUploadOptions extends FileOptions, RequestOptions {
  /** Called as the file goes up (after every 8 MB piece of a chunked upload). */
  onProgress?: (progress: UploadProgress) => void;
  /** Force (`true`) or forbid (`false`) the chunked upload. Default: by size (above ~90 MB). */
  chunked?: boolean;
}

export interface WaitOptions<Job> {
  /** Time between two looks, in ms. Default 3000 (minimum 500). */
  pollIntervalMs?: number;
  /** Give up after this long, in ms. Default 30 minutes. The job itself keeps running. */
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Called with every look at the job. */
  onProgress?: (job: Job) => void;
}

/**
 * Get a media file to the server: in one multipart request when it is small, else as a
 * chunked upload (start → 8 MB pieces in order → the upload id). Returns what the
 * "create" request has to carry.
 * @internal
 */
export async function sendMedia(
  client: APIClient,
  base: '/v1/subtitles' | '/v1/dub',
  input: FileInput,
  opts: MediaUploadOptions,
  fields: Record<string, string | undefined>,
): Promise<{ form: () => FormData; source: UploadSource; replayable: boolean }> {
  const source = await openSource(input, opts, 'media');
  try {
    if (!extensionOf(source.name)) {
      throw new VekolError(
        'The file needs a name with its extension (.mp4, .mp3, .wav …) — pass { filename }',
      );
    }
    if (source.size <= 0) throw new VekolError('The file is empty');
    const fill = (form: FormData): FormData => {
      for (const [k, v] of Object.entries(fields)) if (v !== undefined) form.append(k, v);
      return form;
    };
    const chunked = opts.chunked ?? source.size > CHUNKED_ABOVE_BYTES;
    if (!chunked) {
      const blob = await sourceToBlob(source);
      return {
        source,
        replayable: source.replayable !== false,
        form: () => {
          const form = fill(new FormData());
          form.append('file', blob, source.name);
          return form;
        },
      };
    }

    const request: RequestOptions = { signal: opts.signal, maxRetries: opts.maxRetries };
    const started = await client._json<{ uploadId?: unknown; chunkSize?: unknown }>({
      method: 'POST',
      path: `${base}/uploads`,
      json: { name: source.name, size: source.size },
      safeToRepeat: true, // free; a second start simply replaces the first
      options: request,
    });
    const uploadId = started.data?.uploadId;
    if (typeof uploadId !== 'string' || !uploadId) {
      throw new VekolError('The server did not return an upload id');
    }
    const asked = Number(started.data.chunkSize);
    const chunkSize =
      Number.isInteger(asked) && asked > 0 && asked <= DEFAULT_CHUNK ? asked : DEFAULT_CHUNK;

    let offset = 0;
    opts.onProgress?.({ loaded: 0, total: source.size });
    while (offset < source.size) {
      const piece = await source.read(offset, Math.min(source.size, offset + chunkSize));
      const length = piece instanceof Uint8Array ? piece.byteLength : piece.size;
      if (!length) throw new VekolError('The file ended before its stated size');
      const at = offset;
      const stored = await client._json<{ received?: unknown }>({
        method: 'POST',
        path: `${base}/uploads/${seg(uploadId)}/chunk`,
        query: { offset: at },
        body: () => asBlobPart(piece) as BodyInit,
        contentType: 'application/octet-stream',
        // The server ignores a piece it already has, so sending one again is harmless.
        safeToRepeat: true,
        options: request,
      });
      const received = Number(stored.data?.received);
      if (!Number.isInteger(received) || received <= at || received > source.size) {
        throw new VekolError('The upload went out of step with the server — start again');
      }
      offset = received;
      opts.onProgress?.({ loaded: offset, total: source.size });
    }
    return {
      source,
      replayable: true, // the create request only names the upload
      form: () => {
        const form = fill(new FormData());
        form.append('uploadId', uploadId);
        return form;
      },
    };
  } catch (err) {
    await source.close?.();
    throw err;
  }
}

/** Ask for a job again and again until it is finished. @internal */
export async function pollJob<Job extends { status: string; error?: string | null }>(
  what: string,
  look: (signal: AbortSignal | undefined) => Promise<Job>,
  finished: (job: Job) => boolean,
  opts: WaitOptions<Job> = {},
): Promise<Job> {
  const interval = Math.max(500, opts.pollIntervalMs ?? 3000);
  const deadline = Date.now() + (opts.timeoutMs ?? 30 * 60_000);
  for (;;) {
    const job = await look(opts.signal);
    opts.onProgress?.(job);
    if (job.status === 'failed') {
      throw new JobFailedError(`${what} failed: ${job.error || 'no reason given'}`, job);
    }
    if (finished(job)) return job;
    if (Date.now() + interval > deadline) {
      throw new APITimeoutError(`${what} was not finished in time (it is still running)`);
    }
    await new Promise<void>((resolve, reject) => {
      const signal = opts.signal;
      if (signal?.aborted) return reject(signal.reason);
      const onAbort = (): void => {
        clearTimeout(timer);
        reject(signal?.reason);
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, interval);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
}
