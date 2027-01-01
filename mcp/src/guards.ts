import { randomBytes } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { type FileHandle, lstat, mkdir, open, realpath, unlink } from 'node:fs/promises';
import path from 'node:path';

import { type Config, expandHome, isTooBroad } from './config.js';
import { type UploadSource, sniffType } from './sdk.js';

/** A refusal by one of the server's own guards. Its message is safe to show to the model. */
export class GuardError extends Error {}

/**
 * What one run of the server remembers: the files it wrote itself (the only files in the
 * output folder a tool may read back) and how many bytes it has written.
 */
export class Session {
  readonly written = new Set<string>();
  #bytes = 0;
  constructor(readonly maxOutputBytes: number) {}

  get outputBytes(): number {
    return this.#bytes;
  }

  /** Count bytes about to be written; refuse when the budget would be passed. */
  take(bytes: number): void {
    if (this.#bytes + bytes > this.maxOutputBytes) {
      throw new GuardError(
        `Stopped: this server may write ${Math.floor(this.maxOutputBytes / MB)} MB into its output folder per session and that ` +
          'is used up. Only the user can raise it (VEKOL_MCP_MAX_OUTPUT_MB) or restart the server.',
      );
    }
    this.#bytes += bytes;
  }

  release(bytes: number): void {
    this.#bytes = Math.max(0, this.#bytes - bytes);
  }
}

// ---------------------------------------------------------------------------------------
// Reading files
// ---------------------------------------------------------------------------------------

const MB = 1024 * 1024;
const MEDIA = ['mp4', 'mov', 'm4v', 'mkv', 'webm', 'avi', 'mp3', 'wav', 'm4a', 'aac', 'ogg', 'opus', 'flac'];
type Kind = 'audio' | 'image' | 'video';

/** What each kind of tool may read: extensions, content kinds and a size limit. Nothing else is ever opened. */
export const READ_RULES = {
  audio: { what: 'audio file', exts: ['wav', 'mp3', 'm4a', 'webm', 'ogg', 'flac'], kinds: ['audio'], maxBytes: 25 * MB },
  image: { what: 'image', exts: ['png', 'jpg', 'jpeg', 'webp', 'heic', 'tif', 'tiff'], kinds: ['image'], maxBytes: 15 * MB },
  subtitleMedia: { what: 'video or audio file', exts: MEDIA, kinds: ['audio', 'video'], maxBytes: 1024 * MB },
  dubMedia: { what: 'video or audio file', exts: MEDIA, kinds: ['audio', 'video'], maxBytes: 500 * MB },
} as const;
export type ReadRule = { what: string; exts: readonly string[]; kinds: readonly Kind[]; maxBytes: number };

/**
 * What the first bytes of a file say it is — whatever its name claims. Media containers
 * shared by sound and picture (mp4, webm, ogg) count as audio here, which both media rules take.
 */
export function contentKind(head: Uint8Array): Kind | '' {
  const type = sniffType(head);
  if (type.startsWith('image/')) return 'image';
  if (type.startsWith('audio/')) return 'audio';
  const tag = (from: number): string => String.fromCharCode(...head.subarray(from, from + 4));
  if (tag(0) === 'RIFF' && tag(8) === 'AVI ') return 'video';
  if (['moov', 'mdat', 'wide', 'free', 'skip'].includes(tag(4))) return 'video'; // QuickTime without ftyp
  return '';
}

export interface OpenedFile {
  /** File name only (no folders). */
  name: string;
  size: number;
  handle: FileHandle;
  /** Reads through the already-open handle — the file cannot be swapped after the checks. */
  source: UploadSource;
  close(): Promise<void>;
}

/** One message for "outside the allowed folders" and "does not exist": no way to probe the disk. */
const NOT_READABLE =
  'That file cannot be read: it does not exist inside the folders this server may read. ' +
  'The user can allow more folders with the VEKOL_MCP_ALLOWED_DIRS environment variable.';

function inside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Open a file for a tool. Every step must pass:
 *  1. the path resolves (symlinks followed) to a place INSIDE an allowed folder — or it is a
 *     file this server wrote itself during this session (nothing else in the output folder);
 *  2. no part of it below that folder is hidden (`.git`, `.ssh`, `.env` …);
 *  3. its real name has one of the extensions this tool takes;
 *  4. opened without following links and without waiting (a pipe named x.wav cannot hang the
 *     server), it is a regular file with exactly one name (no hard link to a file elsewhere)
 *     and it is the very file that was checked (same device and inode);
 *  5. it is not empty and within the tool's size limit;
 *  6. its first bytes are the kind of content this tool takes — a text file named
 *     `secrets.env.wav` is not audio.
 * So an assistant that was talked into it still cannot upload a key file or `.env` as "audio".
 */
export async function openForRead(
  config: Config,
  session: Session,
  inputPath: unknown,
  rule: ReadRule,
  cwd = process.cwd(),
): Promise<OpenedFile> {
  if (typeof inputPath !== 'string' || !inputPath || inputPath.length > 4096 || inputPath.includes('\0')) {
    throw new GuardError('A file path is required');
  }
  let real: string;
  try {
    real = await realpath(path.resolve(cwd, expandHome(inputPath)));
  } catch {
    throw new GuardError(NOT_READABLE);
  }
  const root = config.allowedDirs.find((r) => inside(r, real)) ?? (session.written.has(real) ? path.dirname(real) : undefined);
  if (!root) throw new GuardError(NOT_READABLE);
  if (path.relative(root, real).split(path.sep).some((part) => part.startsWith('.'))) {
    throw new GuardError('Hidden files and folders (names starting with a dot) are never read');
  }
  const ext = path.extname(real).slice(1).toLowerCase();
  if (!rule.exts.includes(ext)) {
    throw new GuardError(`Not a supported ${rule.what}. Allowed types: ${rule.exts.join(', ')}`);
  }

  let handle: FileHandle;
  let checked: Stats;
  try {
    checked = await lstat(real);
    if (!checked.isFile()) throw new GuardError('Not a regular file');
    // O_NOFOLLOW: a name swapped for a link after the checks does not open.
    // O_NONBLOCK: a name swapped for a pipe or device does not make the server wait.
    handle = await open(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (err) {
    throw err instanceof GuardError ? err : new GuardError(NOT_READABLE);
  }
  try {
    const stat: Stats = await handle.stat();
    if (!stat.isFile()) throw new GuardError('Not a regular file');
    if (stat.dev !== checked.dev || stat.ino !== checked.ino) throw new GuardError(NOT_READABLE); // swapped between check and open
    if (stat.nlink !== 1) {
      throw new GuardError('That file has more than one name on disk (a hard link), so it is not read. Make a plain copy of it instead.');
    }
    if (stat.size === 0) throw new GuardError('The file is empty');
    if (stat.size > rule.maxBytes) {
      throw new GuardError(`The file is too large for this tool (limit ${Math.round(rule.maxBytes / MB)} MB)`);
    }
    const head = new Uint8Array(16);
    const { bytesRead } = await handle.read(head, 0, 16, 0);
    const kind = contentKind(head.subarray(0, bytesRead));
    if (!kind || !rule.kinds.includes(kind)) {
      throw new GuardError(`The content of that file is not a supported ${rule.what}, whatever its name says`);
    }
    const size = stat.size;
    const name = path.basename(real);
    return {
      name,
      size,
      handle,
      source: {
        name,
        size,
        async read(start, end) {
          const out = new Uint8Array(Math.max(0, Math.min(end, size) - start));
          let done = 0;
          while (done < out.length) {
            const { bytesRead } = await handle.read(out, done, out.length - done, start + done);
            if (!bytesRead) break;
            done += bytesRead;
          }
          return done === out.length ? out : out.subarray(0, done);
        },
      },
      close: () => handle.close().catch(() => undefined),
    };
  } catch (err) {
    await handle.close().catch(() => undefined);
    throw err;
  }
}

// ---------------------------------------------------------------------------------------
// Writing files
// ---------------------------------------------------------------------------------------

const OUTPUT_EXTS = new Set(['wav', 'mp3', 'srt', 'vtt', 'txt', 'json', 'mp4', 'webm', 'm4a', 'mkv', 'bin']);
export type OutputKind = 'speech' | 'subtitles' | 'burn' | 'dub';

export interface OutputFile {
  path: string;
  handle: FileHandle;
  /** Bytes written so far. */
  readonly bytes: number;
  /** Write through the session's byte budget. */
  write(data: Uint8Array | string): Promise<void>;
  close(): Promise<void>;
  /** Close, delete the file and give its bytes back to the budget. */
  discard(): Promise<void>;
}

/**
 * Create a new file in the output folder. The name is made here — a fixed word, the time and
 * random characters, with an extension from a fixed list — never from a tool argument or from
 * anything the API sent. `wx` means an existing file is never overwritten. Every byte goes
 * through the session's output budget.
 */
export async function createOutput(config: Config, session: Session, kind: OutputKind, ext: string): Promise<OutputFile> {
  if (!OUTPUT_EXTS.has(ext)) throw new GuardError('Unsupported output type');
  session.take(0);
  await mkdir(config.outputDir, { recursive: true, mode: 0o700 });
  const dir = await realpath(config.outputDir);
  if (isTooBroad(dir)) throw new GuardError('The output folder is not usable (VEKOL_MCP_OUTPUT_DIR)');
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  for (let attempt = 0; attempt < 5; attempt++) {
    const file = path.join(dir, `vekol-${kind}-${stamp}-${randomBytes(4).toString('hex')}.${ext}`);
    let handle: FileHandle;
    try {
      handle = await open(file, 'wx+', 0o600);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw new GuardError('Could not create a file in the output folder (VEKOL_MCP_OUTPUT_DIR)');
    }
    session.written.add(file);
    let bytes = 0;
    return {
      path: file,
      handle,
      get bytes() {
        return bytes;
      },
      async write(data) {
        const chunk = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
        session.take(chunk.byteLength);
        bytes += chunk.byteLength;
        await handle.write(chunk);
      },
      close: () => handle.close(),
      async discard() {
        await handle.close().catch(() => undefined);
        await unlink(file).catch(() => undefined);
        session.written.delete(file);
        session.release(bytes);
        bytes = 0;
      },
    };
  }
  throw new GuardError('Could not create a file in the output folder');
}

// ---------------------------------------------------------------------------------------
// Spending
// ---------------------------------------------------------------------------------------

/** Public list prices (credits). An organization's real prices come back with every call. */
export const PRICES = {
  ttsCharsPerCredit: 150,
  translateCharsPerCredit: 150,
  grammarSpellCharsPerCredit: 200,
  textMinCredits: 2,
  sttPerMinute: 5,
  subtitlePerMinute: 5,
  subtitleTranslatePerMinute: 6,
  dubPerMinute: 250,
  ocrMax: 6,
} as const;

export const byChars = (chars: number, perCredit: number, min = 1): number =>
  Math.max(1, min, Math.ceil(chars / perCredit));
export const byMinutes = (seconds: number, perMinute: number): number => Math.max(1, Math.ceil(seconds / 60)) * perMinute;

/**
 * Two limits on what the assistant can spend: one per call (checked against an estimate made
 * BEFORE the call) and one for the whole life of this server process (counted from the credits
 * the API really charged).
 */
export class SpendGuard {
  #spent = 0;
  #reserved = 0;
  constructor(
    readonly perCall: number,
    readonly perSession: number,
  ) {}

  get spent(): number {
    return this.#spent;
  }

  /** What is left of the session budget, not counting calls that are still running. */
  get left(): number {
    return Math.max(0, this.perSession - this.#spent - this.#reserved);
  }

  /**
   * Refuse, or set the estimate aside. Returns:
   *  - `allowance`: the most the call may really cost — the smaller of the per-call limit and
   *    what is left of the session. It is sent to the API (`X-Vekol-Max-Credits`), which
   *    measures the real price and charges nothing above it. The local estimate is only the
   *    early refusal; a file whose header understates its length cannot get past the server.
   *  - `settle(charged)`: books the real cost (`null` = unknown: the estimate is booked;
   *    `0` = nothing was charged).
   */
  reserve(estimate: number, what: string): { allowance: number; settle: (charged: number | null) => void } {
    if (estimate > this.perCall) {
      throw new GuardError(
        `Refused: ${what} would cost about ${estimate} credits, above this server's limit of ${this.perCall} ` +
          'credits per call. Only the user can raise it, with the VEKOL_MCP_MAX_CREDITS_PER_CALL environment variable.',
      );
    }
    if (estimate > this.left) {
      throw new GuardError(
        `Refused: ${what} would cost about ${estimate} credits, and this session has already used ${this.#spent} of its ` +
          `${this.perSession}-credit budget. Only the user can raise it (VEKOL_MCP_MAX_CREDITS_PER_SESSION) or restart the server.`,
      );
    }
    const allowance = Math.min(this.perCall, this.left);
    this.#reserved += estimate;
    let settled = false;
    return {
      allowance,
      settle: (charged) => {
        if (settled) return;
        settled = true;
        this.#reserved -= estimate;
        this.#spent += charged === null ? estimate : Math.max(0, charged);
      },
    };
  }
}
