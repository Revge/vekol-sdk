import { defineConfig } from 'tsup';

// The Vekol SDK is imported from ../js/src and compiled INTO this package, so the published
// server does not need the `vekol` package from npm. Only the MCP SDK and zod stay external.
export default defineConfig({
  entry: { cli: 'src/cli.ts', index: 'src/index.ts' },
  format: ['esm'],
  target: 'node20',
  platform: 'node',
  splitting: true,
  sourcemap: false,
  dts: false,
  clean: true,
});
