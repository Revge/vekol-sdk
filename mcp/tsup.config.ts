import { defineConfig } from 'tsup';

// Everything is compiled INTO the published files: the Vekol SDK (from ../js/src), the MCP
// SDK and zod. The package therefore has no runtime dependencies — nothing is resolved or
// downloaded at install time beyond the package itself.
export default defineConfig({
  entry: { cli: 'src/cli.ts', index: 'src/index.ts' },
  format: ['esm'],
  target: 'node20',
  platform: 'node',
  noExternal: [/.*/],
  splitting: true,
  sourcemap: false,
  dts: false,
  clean: true,
  // Some bundled modules are CommonJS and call require() for Node built-ins.
  banner: { js: "import { createRequire as __vekolCreateRequire } from 'node:module';\nconst require = __vekolCreateRequire(import.meta.url);" },
});
