---
'@pasblin/versioned-json': patch
---

Fix package resolution and tighten the supported peer range.

- `exports` now nests `types` per condition, so CommonJS consumers using `module: node16` / `nodenext` resolve the `.d.cts` declarations instead of failing with TS1479, for both `@pasblin/versioned-json` and `@pasblin/versioned-json/zod`.
- The optional `zod` peer range is now `^3.20.0 || ^4.0.0` (3.20 is the first zod 3 minor the adapter supports); CI verifies the floor.
- The published tarball is now smoke-tested in CI (ESM and CJS entry points, TypeScript consumers, zod 3 type inference and the CLI binary), and CI runs on Windows and macOS.
