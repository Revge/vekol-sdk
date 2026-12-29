import { VekolError } from './errors.js';

/**
 * A file the SDK can upload without holding it in memory: it is read piece by piece.
 * Implement this to upload from anywhere (an open file handle, object storage, …).
 */
export interface UploadSource {
  /** File name with its extension (the API picks the decoder from it). */
  name: string;
  /** Total size in bytes. */
  size: number;
  /** MIME type, when known. */
  type?: string;
  /** Bytes `start` (inclusive) to `end` (exclusive). */
  read(start: number, end: number): Promise<Uint8Array | Blob>;
  /**
   * Set to `false` when `read` cannot return the same bytes a second time (for example it
   * drains a stream). The request that carries this file is then sent once and never retried.
   */
  replayable?: boolean;
  /** Called once when the SDK is done with the file. */
  close?(): Promise<void> | void;
}

/**
 * Anything accepted as a file: a `Blob`/`File`, raw bytes, an {@link UploadSource},
 * or — on Node, Bun and Deno — a path string.
 */
export type FileInput = Blob | ArrayBuffer | Uint8Array | string | UploadSource;

export interface FileOptions {
  /** File name to send (needed for raw bytes when the endpoint decides by extension). */
  filename?: string;
  /** MIME type to send. */
  contentType?: string;
}

const MIME_BY_EXT: Record<string, string> = {
  wav: 'audio/wav',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  aac: 'audio/mp4',
  webm: 'audio/webm',
  ogg: 'audio/ogg',
  opus: 'audio/ogg',
  flac: 'audio/flac',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  heic: 'image/heic',
  tif: 'image/tiff',
  tiff: 'image/tiff',
};

export function extensionOf(name: string): string {
  const base = name.slice(Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\')) + 1);
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

function baseName(path: string): string {
  return path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1) || 'file';
}

/** MIME type from the first bytes of an image or audio file ('' when unknown). */
export function sniffType(head: Uint8Array): string {
  const at = (i: number): number => head[i] ?? -1;
  const ascii = (from: number, text: string): boolean =>
    [...text].every((ch, i) => at(from + i) === ch.charCodeAt(0));
  if (at(0) === 0x89 && ascii(1, 'PNG')) return 'image/png';
  if (at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return 'image/jpeg';
  if (ascii(0, 'RIFF') && ascii(8, 'WEBP')) return 'image/webp';
  if (ascii(0, 'RIFF') && ascii(8, 'WAVE')) return 'audio/wav';
  if (ascii(0, 'II*\0') || ascii(0, 'MM\0*')) return 'image/tiff';
  if (ascii(4, 'ftyp')) {
    return ascii(8, 'heic') || ascii(8, 'heix') || ascii(8, 'mif1') ? 'image/heic' : 'audio/mp4';
  }
  if (ascii(0, 'fLaC')) return 'audio/flac';
  if (ascii(0, 'OggS')) return 'audio/ogg';
  if (at(0) === 0x1a && at(1) === 0x45 && at(2) === 0xdf && at(3) === 0xa3) return 'audio/webm';
  if (ascii(0, 'ID3') || (at(0) === 0xff && (at(1) & 0xe0) === 0xe0)) return 'audio/mpeg';
  return '';
}

function isUploadSource(value: unknown): value is UploadSource {
  const v = value as UploadSource | null;
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof v.read === 'function' &&
    typeof v.size === 'number' &&
    typeof v.name === 'string'
  );
}

async function openPath(path: string, options: FileOptions): Promise<UploadSource> {
  let fs: {
    open(p: string, flags: string): Promise<{
      stat(): Promise<{ size: number; isFile(): boolean }>;
      read(
        buffer: Uint8Array,
        offset: number,
        length: number,
        position: number,
      ): Promise<{ bytesRead: number }>;
      close(): Promise<void>;
    }>;
  };
  try {
    // A fixed module name, held in a variable so browser bundlers do not try to resolve it.
    const moduleName = 'node:fs/promises';
    fs = await import(/* webpackIgnore: true */ /* @vite-ignore */ moduleName);
  } catch (cause) {
    throw new VekolError(
      'File paths are only supported on Node.js, Bun and Deno — pass a Blob, File or bytes instead',
      { cause },
    );
  }
  const handle = await fs.open(path, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new VekolError('Not a regular file');
    const name = options.filename ?? baseName(path);
    return {
      name,
      size: stat.size,
      type: options.contentType ?? MIME_BY_EXT[extensionOf(name)],
      async read(start, end) {
        const out = new Uint8Array(Math.max(0, end - start));
        let done = 0;
        while (done < out.length) {
          const { bytesRead } = await handle.read(out, done, out.length - done, start + done);
          if (!bytesRead) break;
          done += bytesRead;
        }
        return done === out.length ? out : out.subarray(0, done);
      },
      close: () => handle.close(),
    };
  } catch (err) {
    await handle.close();
    throw err;
  }
}

/** Turn any accepted input into one thing that can be read in pieces. */
export async function openSource(
  input: FileInput,
  options: FileOptions = {},
  fallbackName = 'file',
): Promise<UploadSource> {
  if (typeof input === 'string') return openPath(input, options);
  if (typeof Blob !== 'undefined' && input instanceof Blob) {
    const name = options.filename ?? (input as File).name ?? fallbackName;
    const type = options.contentType ?? (input.type || MIME_BY_EXT[extensionOf(name)]);
    return {
      name,
      size: input.size,
      type,
      read: (start, end) => Promise.resolve(input.slice(start, end)),
    };
  }
  if (input instanceof ArrayBuffer || ArrayBuffer.isView(input)) {
    const bytes =
      input instanceof ArrayBuffer
        ? new Uint8Array(input)
        : new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    const name = options.filename ?? fallbackName;
    return {
      name,
      size: bytes.byteLength,
      type: options.contentType ?? MIME_BY_EXT[extensionOf(name)],
      read: (start, end) => Promise.resolve(bytes.subarray(start, end)),
    };
  }
  if (isUploadSource(input)) {
    if (!Number.isInteger(input.size) || input.size < 0) {
      throw new VekolError('UploadSource.size must be a whole number of bytes');
    }
    const name = options.filename ?? input.name;
    return {
      name,
      size: input.size,
      type: options.contentType ?? input.type ?? MIME_BY_EXT[extensionOf(name)],
      read: (start, end) => input.read(start, end),
      replayable: input.replayable,
      close: input.close ? () => input.close?.() : undefined,
    };
  }
  throw new VekolError('Unsupported file input — pass a Blob, File, bytes, UploadSource or a path');
}

export function asBlobPart(piece: Uint8Array | Blob): BlobPart {
  return piece as BlobPart;
}

/** The whole file as one Blob (for a multipart field). */
export async function sourceToBlob(source: UploadSource): Promise<Blob> {
  const data = await source.read(0, source.size);
  let type = source.type ?? '';
  if (!type) {
    const head = data instanceof Uint8Array ? data : new Uint8Array(await data.slice(0, 16).arrayBuffer());
    type = sniffType(head.subarray(0, 16));
  }
  return new Blob([asBlobPart(data)], type ? { type } : undefined);
}
