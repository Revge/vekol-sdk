import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

/** A problem with the environment the server was started in. */
export class ConfigError extends Error {}

export interface Config {
  /** Only ever handed to the SDK client. Never logged, never returned by a tool. */
  apiKey: string;
  baseURL: string | undefined;
  /** Real (symlink-free) directories files may be READ from. */
  allowedDirs: string[];
  /** The one directory files are WRITTEN to (also readable). */
  outputDir: string;
  maxCreditsPerCall: number;
  maxCreditsPerSession: number;
  /** Total bytes this run of the server may write into the output folder. */
  maxOutputBytes: number;
  /** Dubbing clones the voices of real people: off unless the USER turns it on. */
  allowDub: boolean;
}

type Env = Record<string, string | undefined>;

export function expandHome(p: string): string {
  if (p === '~') return homedir();
  return p.startsWith('~/') || p.startsWith('~\\') ? path.join(homedir(), p.slice(2)) : p;
}

function isFilesystemRoot(dir: string): boolean {
  return path.parse(dir).root === dir;
}

function real(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
}

/** The deepest part of `dir` that exists, resolved, plus the rest — so links cannot hide where it is. */
function realEvenIfMissing(dir: string): string {
  let existing = path.resolve(dir);
  const rest: string[] = [];
  while (!existsSync(existing) && path.dirname(existing) !== existing) {
    rest.unshift(path.basename(existing));
    existing = path.dirname(existing);
  }
  return path.join(real(existing), ...rest);
}

/**
 * Too broad to hand to an assistant: the filesystem root, the user's home folder, and
 * every folder above the home folder (each of them contains the whole home).
 */
export function isTooBroad(dir: string): boolean {
  if (isFilesystemRoot(dir)) return true;
  const rel = path.relative(dir, real(homedir()));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function credits(env: Env, name: string, fallback: number, unit = 'credits'): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  if (!/^\d{1,9}$/.test(raw.trim())) {
    throw new ConfigError(`${name} must be a whole number of ${unit} (0 or more)`);
  }
  return Number(raw.trim());
}

export function loadConfig(env: Env = process.env, cwd: string = process.cwd()): Config {
  const apiKey = env['VEKOL_API_KEY']?.trim();
  if (!apiKey) {
    throw new ConfigError(
      'VEKOL_API_KEY is not set. Create a key at https://vekol.krd/developer and pass it in the ' +
        'environment of this server (never as a tool argument).',
    );
  }

  const home = real(homedir());
  // An assistant app may start the server in "/" or in the home folder. Neither is a sensible
  // default to read from: then nothing but the output folder is readable until the user
  // names folders in VEKOL_MCP_ALLOWED_DIRS.
  const cwdIsBroad = isTooBroad(real(cwd));

  const rawOut = env['VEKOL_MCP_OUTPUT_DIR']?.trim();
  const outputDir = path.resolve(
    cwd,
    rawOut ? expandHome(rawOut) : path.join(cwdIsBroad ? home : cwd, 'vekol-output'),
  );
  if (isTooBroad(realEvenIfMissing(outputDir))) {
    throw new ConfigError(
      'VEKOL_MCP_OUTPUT_DIR cannot be the filesystem root, your home folder or a folder above it — name a folder of its own',
    );
  }

  const rawDirs = env['VEKOL_MCP_ALLOWED_DIRS'];
  const asked =
    rawDirs !== undefined && rawDirs.trim() !== ''
      ? rawDirs.split(path.delimiter).map((d) => d.trim()).filter(Boolean)
      : cwdIsBroad
        ? []
        : [cwd];
  const allowedDirs: string[] = [];
  for (const dir of asked) {
    const resolved = path.resolve(cwd, expandHome(dir));
    let actual: string;
    try {
      actual = realpathSync(resolved);
    } catch {
      throw new ConfigError(`VEKOL_MCP_ALLOWED_DIRS: this folder does not exist: ${dir}`);
    }
    if (isTooBroad(actual)) {
      throw new ConfigError(
        'VEKOL_MCP_ALLOWED_DIRS cannot contain the filesystem root, your home folder or a folder above it — ' +
          'name the folders that hold your media (for example ~/Movies/vekol)',
      );
    }
    if (!allowedDirs.includes(actual)) allowedDirs.push(actual);
  }

  return {
    apiKey,
    baseURL: env['VEKOL_BASE_URL']?.trim() || undefined,
    allowedDirs,
    outputDir,
    maxCreditsPerCall: credits(env, 'VEKOL_MCP_MAX_CREDITS_PER_CALL', 500),
    maxCreditsPerSession: credits(env, 'VEKOL_MCP_MAX_CREDITS_PER_SESSION', 5000),
    maxOutputBytes: credits(env, 'VEKOL_MCP_MAX_OUTPUT_MB', 2048, 'megabytes') * 1024 * 1024,
    allowDub: env['VEKOL_MCP_ALLOW_DUB']?.trim() === '1',
  };
}
