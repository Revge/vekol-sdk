#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

import { ConfigError, loadConfig } from './config.js';
import { maskKey } from './sdk.js';
import { SERVER_VERSION, createServer } from './server.js';

// stdout carries the protocol. Nothing else may ever be written to it.
const say = (line: string): void => void process.stderr.write(`[vekol-mcp] ${line}\n`);
console.log = console.info = console.debug = (...args: unknown[]) => say(args.map(String).join(' '));

const arg = process.argv[2];
if (arg === '--version' || arg === '-v') {
  say(SERVER_VERSION);
  process.exit(0);
}
if (arg === '--help' || arg === '-h') {
  say(
    'MCP server for the Vekol API (stdio). Environment: VEKOL_API_KEY (required), VEKOL_MCP_ALLOWED_DIRS, ' +
      'VEKOL_MCP_OUTPUT_DIR, VEKOL_MCP_MAX_CREDITS_PER_CALL, VEKOL_MCP_MAX_CREDITS_PER_SESSION. See the README.',
  );
  process.exit(0);
}

try {
  const config = loadConfig();
  const server = createServer(config);
  await server.connect(new StdioServerTransport());
  say(
    `ready — key ${maskKey(config.apiKey)}; reads from: ${config.allowedDirs.join(', ') || '(output folder only)'}; ` +
      `writes to: ${config.outputDir}; limits: ${config.maxCreditsPerCall} credits per call, ${config.maxCreditsPerSession} per session`,
  );
} catch (err) {
  const key = process.env['VEKOL_API_KEY']?.trim();
  let message = err instanceof Error ? err.message : String(err);
  if (key) message = message.split(key).join(maskKey(key));
  say(err instanceof ConfigError ? message : `could not start: ${message}`);
  process.exit(1);
}
