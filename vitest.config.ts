import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: false,
    environment: 'node',
    include: ['src/**/*.{test,spec}.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html', 'lcov'],
      include: ['src/**/*.ts'],
      exclude: [
        'src/**/*.{test,spec}.ts',
        'src/__tests__/**',
        // Pure re-export barrel and type-only declarations have no runtime
        // statements to cover.
        'src/index.ts',
        'src/core/types.ts',
        // CLI entry: thin wiring layer between Node IO and runUpgrade();
        // exercised end to end on the packed tarball by `npm run smoke`
        // (scripts/smoke.mjs), which CI runs.
        'src/cli/index.ts',
      ],
      // Set just below the measured values (97.3 / 95.3 / 98.8 / 98.3) so a
      // coverage regression fails `npm run test:coverage` in CI.
      thresholds: {
        statements: 95,
        branches: 92,
        functions: 96,
        lines: 96,
      },
    },
  },
});
