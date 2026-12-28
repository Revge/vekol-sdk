import { randomBytes } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { type FileHandle, mkdir, open, realpath } from 'node:fs/promises';
import path from 'node:path';

import { type Config, expandHome } from './config.js';
import { type UploadSource } from './sdk.js';

/** A refusal by one of the server's own guards. Its message is safe to show to the model. */
export class GuardError extends Error {}

// ---------------------------------------------------------------------------------------
// Reading files
// ---------------------------------------------------------------------------------------

const MB = 1024 * 1024;
const MEDIA = ['mp4', 'mov', 'm4v', 'mkv', 'webm', 'avi', 'mp3', 'wav', 'm4a', 'aac', 'ogg', 'opus', 'flac'];

/** What each kind of tool may read: extensions and a size limit. Nothing else is ever opened. */
export const READ_RULES = {
  audio: { what: 'audio file', exts: ['wav', 'mp3', 'm4a', 'webm', 'ogg', 'flac'], maxBytes: 25 * MB },
  image: { what: 'image', exts: ['png', 'jpg', 'jpeg', 'webp', 'heic', 'tif', 'tiff'], maxBytes: 15 * MB },
  subtitleMedia: { what: 'video or audio file', exts: MEDIA, maxBytes: 1024 * MB },
  dubMedia: { what: 'video or audio file', exts: MEDIA, maxBytes: 500 * MB },
} as const;
export type ReadRule = { what: string; exts: readonly string[]; maxBytes: number };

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

async function readRoots(config: Config): Promise<string[]> {
  const roots = [...config.allowedDirs];
  try {
    roots.push(await realpath(config.outputDir)); // files this server made can be read back
  } catch {
    // the output folder is created on the first write
  }
  return roots;
}

/**
 * Open a file for a tool. Every step must pass:
 *  1. the path resolves (symlinks followed) to a place INSIDE an allowed folder;
 *  2. no part of it below that folder is hidden (`.git`, `.ssh`, `.env` …);
 *  3. its real name has one of the extensions this tool takes;
 *  4. it is a regular file, not empty, and within the tool's size limit.
 * So an assistant that was talked into it still cannot upload a key file or `.env` as "audio".
 */
export async function openForRead(config: Config, inputPath: unknown, rule: ReadRule, cwd = process.cwd()): Promise<OpenedFile> {
  if (typeof inputPath !== 'string' || !inputPath || inputPath.length > 4096 || inputPath.includes('\0')) {
    throw new GuardError('A file path is required');
  }
  let real: string;
  try {
    real = await realpath(path.resolve(cwd, expandHome(inputPath)));
  } catch {
    throw new GuardError(NOT_READABLE);
  }
  const root = (await readRoots(config)).find((r) => inside(r, real));
  if (!root) throw new GuardError(NOT_READABLE);
  if (path.relative(root, real).split(path.sep).some((part) => part.startsWith('.'))) {
    throw new GuardError('Hidden files and folders (names starting with a dot) are never read');
  }
  const ext = path.extname(real).slice(1).toLowerCase();
  if (!rule.exts.includes(ext)) {
    throw new GuardError(`Not a supported ${rule.what}. Allowed types: ${rule.exts.join(', ')}`);
  }

  let handle: FileHandle;
  try {
    // O_NOFOLLOW: if the name was swapped for a link after the check above, the open fails.
    handle = await open(real, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    throw new GuardError(NOT_READABLE);
  }
  try {
    const stat: Stats = await handle.stat();
    if (!stat.isFile()) throw new GuardError('Not a regular file');
    if (stat.size === 0) throw new GuardError('The file is empty');
    if (stat.size > rule.maxBytes) {
      throw new GuardError(`The file is too large for this tool (limit ${Math.round(rule.maxBytes / MB)} MB)`);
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
export type OutputKind = 'speech' | 'subtitles' | 'dub';

/**
 * Create a new file in the output folder. The name is made here — a fixed word, the time and
 * random characters, with an extension from a fixed list — never from a tool argument or from
 * anything the API sent. `wx` means an existing file is never overwritten.
 */
export async function createOutput(config: Config, kind: OutputKind, ext: string): Promise<{ path: string; handle: FileHandle }> {
  if (!OUTPUT_EXTS.has(ext)) throw new GuardError('Unsupported output type');
  await mkdir(config.outputDir, { recursive: true, mode: 0o700 });
  const dir = await realpath(config.outputDir);
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  for (let attempt = 0; attempt < 5; attempt++) {
    const file = path.join(dir, `vekol-${kind}-${stamp}-${randomBytes(4).toString('hex')}.${ext}`);
    try {
      return { path: file, handle: await open(file, 'wx+', 0o600) };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw new GuardError('Could not create a file in the output folder (VEKOL_MCP_OUTPUT_DIR)');
      }
    }
  }
  throw new GuardError('Could not create a file in the output folder');
}

// ---------------------------------------------------------------------------------------
// Spending
// ---------------------------------------------------------------------------------------

/** Public list prices (credits). An organization's real prices come back with every call. */
export const PRICES = {
  ttsCharsPerCredit: 150,
  translateCharsPerCredit: 400,
  grammarSpellCharsPerCredit: 500,
  sttPerMinute: 5,
  subtitlePerMinute: 5,
  subtitleTranslatePerMinute: 3,
  dubPerMinute: 150,
  ocrMax: 6,
} as const;

export const byChars = (chars: number, perCredit: number): number => Math.max(1, Math.ceil(chars / perCredit));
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

  /**
   * Refuse, or set the estimate aside and return the function that books the real cost
   * (`null` = the API did not say: the estimate is booked; `0` = nothing was charged).
   */
  reserve(estimate: number, what: string): (charged: number | null) => void {
    if (estimate > this.perCall) {
      throw new GuardError(
        `Refused: ${what} would cost about ${estimate} credits, above this server's limit of ${this.perCall} ` +
          'credits per call. Only the user can raise it, with the VEKOL_MCP_MAX_CREDITS_PER_CALL environment variable.',
      );
    }
    if (this.#spent + this.#reserved + estimate > this.perSession) {
      throw new GuardError(
        `Refused: ${what} would cost about ${estimate} credits, and this session has already used ${this.#spent} of its ` +
          `${this.perSession}-credit budget. Only the user can raise it (VEKOL_MCP_MAX_CREDITS_PER_SESSION) or restart the server.`,
      );
    }
    this.#reserved += estimate;
    let settled = false;
    return (charged) => {
      if (settled) return;
      settled = true;
      this.#reserved -= estimate;
      this.#spent += charged === null ? estimate : Math.max(0, charged);
    };
  }
}
