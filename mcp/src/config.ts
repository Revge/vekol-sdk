import { realpathSync } from 'node:fs';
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
}

type Env = Record<string, string | undefined>;

export function expandHome(p: string): string {
  if (p === '~') return homedir();
  return p.startsWith('~/') || p.startsWith('~\\') ? path.join(homedir(), p.slice(2)) : p;
}

function isFilesystemRoot(dir: string): boolean {
  return path.parse(dir).root === dir;
}

function credits(env: Env, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  if (!/^\d{1,9}$/.test(raw.trim())) {
    throw new ConfigError(`${name} must be a whole number of credits (0 or more)`);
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

  const home = homedir();
  // An assistant app may start the server in "/" or in the home folder. Neither is a sensible
  // default to read from: then nothing but the output folder is readable until the user
  // names folders in VEKOL_MCP_ALLOWED_DIRS.
  const cwdIsBroad = isFilesystemRoot(cwd) || path.resolve(cwd) === path.resolve(home);

  const rawOut = env['VEKOL_MCP_OUTPUT_DIR']?.trim();
  const outputDir = path.resolve(
    cwd,
    rawOut ? expandHome(rawOut) : path.join(cwdIsBroad ? home : cwd, 'vekol-output'),
  );
  if (isFilesystemRoot(outputDir)) throw new ConfigError('VEKOL_MCP_OUTPUT_DIR cannot be the filesystem root');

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
    let real: string;
    try {
      real = realpathSync(resolved);
    } catch {
      throw new ConfigError(`VEKOL_MCP_ALLOWED_DIRS: this folder does not exist: ${dir}`);
    }
    if (isFilesystemRoot(real)) {
      throw new ConfigError('VEKOL_MCP_ALLOWED_DIRS cannot contain the filesystem root — name the folders with your media');
    }
    if (!allowedDirs.includes(real)) allowedDirs.push(real);
  }

  return {
    apiKey,
    baseURL: env['VEKOL_BASE_URL']?.trim() || undefined,
    allowedDirs,
    outputDir,
    maxCreditsPerCall: credits(env, 'VEKOL_MCP_MAX_CREDITS_PER_CALL', 500),
    maxCreditsPerSession: credits(env, 'VEKOL_MCP_MAX_CREDITS_PER_SESSION', 5000),
  };
}
