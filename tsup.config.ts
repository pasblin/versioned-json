import { defineConfig } from 'tsup';

// `dist/` is wiped once by the `build` script (`rimraf dist && tsup`). Per-config
// `clean` would race: both configs share `outDir` and tsup runs them in parallel,
// so one config's clean could delete the other's fresh output.
export default defineConfig([
  // Library bundles: ESM + CJS, full d.ts, never inlines the optional Zod
  // peer dependency.
  {
    entry: {
      index: 'src/index.ts',
      'adapters/zod/index': 'src/adapters/zod/index.ts',
    },
    format: ['esm', 'cjs'],
    dts: true,
    sourcemap: true,
    clean: false,
    treeshake: true,
    minify: false,
    target: 'es2022',
    outDir: 'dist',
    external: ['zod'],
  },
  // CLI: ESM only. The shebang in src/cli/index.ts is preserved verbatim by
  // tsup so the published bin is directly executable.
  {
    entry: { 'cli/index': 'src/cli/index.ts' },
    format: ['esm'],
    sourcemap: true,
    clean: false,
    treeshake: true,
    minify: false,
    target: 'es2022',
    outDir: 'dist',
    external: ['zod'],
  },
]);
