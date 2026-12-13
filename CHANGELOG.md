# Changelog

## 0.4.0

### Minor Changes

- 00d077d: Make the registry pipeline order and error reporting precise. Behaviour changes:
  
  - **Deprecation warnings are produced on raw data and carry a `stage`.** The source schema's deprecations are walked on the raw input (`stage: 'source'`), before validation, so validator defaults and transforms never create or hide warnings and a field a strict validator strips is still reported. The latest schema's deprecations are walked on the raw migrated output (`stage: 'migrated'`) and only when at least one migration ran. When the source is already at `latest`, only the source walk runs. Previously warnings had no `stage`, the latest walk ran on validated data, and it only ran when the whole run succeeded.
  - **Deprecation warnings are deduplicated.** The latest walk skips any concrete path the source walk already reported.
  - **Warnings are returned in the order they were produced, also on failure.** A migrated ok run returns: source deprecations, source validator warnings, latest deprecations, latest validator warnings. Warnings produced before a failure are part of the failed result.
  - **Hooks fire when their event happens.** `onDeprecation` fires once per returned warning as soon as it is produced; `onMigration` fires once per applied step right after the chain completes, even if the output check or the latest validation then fails (never when no step ran or the chain throws).
  - **New output version check.** After at least one migration, the output must declare the latest version (read with `resolveVersion` if configured, else the own `versionField`, with no `assumeVersion` fallback). Otherwise the run fails with a single `MIGRATION_OUTPUT_INVALID` error (`meta: { expected, actual }`, `actual` is `null` when the output declares none) and the latest walk and validation do not run. Migrations that did not stamp the new version now fail loudly. `resolveVersion` is also called on the migrated output, so a resolver that ignores the document (a version taken only from a filename or an HTTP header) now fails this check; read the document first and fall back to the external value: `(doc) => readVersion(doc) ?? external`.
  - **`strictSource: false` attribution.** When the latest validation fails after a migration and the raw input is itself invalid for its source schema, only the source errors are returned (stage `source`); otherwise `MIGRATION_OUTPUT_INVALID` plus the migrated-stage errors, as before.
  - **`processOrThrow` errors.** It still throws an `instanceof ValidationFailedError`, now carrying `errors`, `warnings` and `meta`, with a message naming the first issue's code and message. Version-detection failures throw the matching subclass: `MissingVersionError`, `UnknownVersionError`, `FutureVersionError`, `UnsupportedLegacyVersionError`, which now extend `ValidationFailedError` (their constructors stay compatible). For those failures `error.code` is now the version code (`MISSING_VERSION`, …) and `error.name` the subclass name, where both used to be `VALIDATION_FAILED` / `ValidationFailedError`; code that branched on `code === 'VALIDATION_FAILED'` for every failure must also match the version codes.
  - **`defineMigration` overload.** `defineMigration({ from: schemaV1, to: schemaV2, up })` infers the types of `up` and `down` from the schemas; the `{ from: 1, to: 2, up }` form keeps working.
  - **Types.** `ProcessMeta`, `ProcessOk`, `ProcessErr` and `ProcessResult` take an optional version type parameter; registries now return `meta.detectedVersion` / `meta.targetVersion` typed as the registered versions instead of `number | string`, so a hand-written `Registry` test double must return the narrowed `ProcessResult<T, V>`. The declarations use `NoInfer`: TypeScript 5.4 or later is required.
- 57f4fc6: Deprecation paths: quoted keys (`["a.b"]`) address keys containing `.`, `[`, `]`, `"`, edge whitespace, `*` or the empty string; issue and warning paths render such keys quoted so every reported path parses back. **Breaking:** the parser now rejects ambiguous input it used to read loosely: `a[0]b` (read as `a[0].b`), a bare key with whitespace at an edge and a bare `*` key (both looked up literally). Such deprecation paths now throw `InvalidPathError` when the schema is defined; write `a[0].b`, `[" name"]` or `["*"]` instead. `formatPath`, `parsePath`, `InvalidPathError` and `PathSegment` are exported.

### Patch Changes

- 99cdc57: Harden the `versioned-json upgrade` CLI. Registries compiled to CommonJS by `tsc` (`exports.default = registry`) now load, and `--registry` also accepts `file://` URLs. A registry that throws while processing a document (a hook, `resolveVersion` or a validator) is reported as `registry threw while processing <input>: <message>` with exit code 2 instead of crashing, and non-`Error` throws print a real message instead of `undefined`. A leading UTF-8 BOM in the input is ignored, a closed pipe on stdout (`| head`) exits quietly with the run's exit code, and an existing regular `--out` file is replaced atomically (temporary file + rename, keeping its permission bits), so a failed run never leaves it truncated. `--out` follows symbolic links, and targets that replacing would alter (devices such as `/dev/stdout`, named pipes, files with other hard links, files owned by another user, read-only files) are written directly, as before, without that guarantee. `--allow-failed` is now documented precisely: a failed document exits 0, writes nothing to stdout or `--out`, and still reports the issues on stderr.
- d6a30f9: Fix correctness and robustness bugs in the registry pipeline.
  
  - A document already at the latest version is validated once, not twice: validator warnings are no longer duplicated and a non-idempotent validator (for example a zod `.transform()`) no longer rejects a valid latest document.
  - An invalid `deprecated[].path` now fails when the schema is defined (`defineSchema` throws `InvalidRegistryError` including the path error), or at `createRegistry` for hand-built schemas, instead of throwing from inside `process`.
  - `process()` no longer throws on hostile input: values `JSON.stringify` cannot handle (bigint, circular) are rendered safely and length-capped in messages, `meta.rawValue` is always JSON-serialisable, a non-`Error` thrown by a migration always produces a string `meta.cause` (an `Error`'s text is kept up to 10,000 characters, and a throwing `message` getter reads as `<unreadable>`), and validators or deprecation walks producing hundreds of thousands of issues no longer overflow the stack.
  - Version detection reads only own properties of the document: an inherited `version` is not a version.
  - `assumeVersion` is validated at build: it must be a registered version at or below `latest` (below `minSupportedVersion` is still allowed). Otherwise `createRegistry` throws `InvalidRegistryError`.
  - A validator answering `{ ok: false, errors: [] }` now yields one `VALIDATION_FAILED` issue (`Validator returned ok: false without any issues.`), so `errors` is never empty on failure. A JavaScript validator that omits `errors` or `warnings` is treated the same way instead of throwing a `TypeError`.
  - A hand-built schema without a `deprecated` array, or a `deprecated` entry that is not an object with a string `path`, fails with `InvalidRegistryError` when the schema is defined (or at `createRegistry`) instead of throwing a `TypeError` or silently warning on path `""`.
  - Migrations are hardened: a non-version `from`/`to` throws `InvalidRegistryError` instead of `TypeError`, a migration touching an unregistered version (for example a stray `7 -> 9`) is rejected at build, a chain overshoot is detected before running `up`, and an `up` returning a thenable fails with `MIGRATION_FAILED` ("migrations must be synchronous").
  - Schema descriptors are copied and frozen by `defineSchema`, so mutating the original `deprecated` objects afterwards can no longer make cached paths stale.
- 4adc388: Fix package resolution and tighten the supported peer range.
  
  - `exports` now nests `types` per condition, so CommonJS consumers using `module: node16` / `nodenext` resolve the `.d.cts` declarations instead of failing with TS1479, for both `@pasblin/versioned-json` and `@pasblin/versioned-json/zod`.
  - The optional `zod` peer range is now `^3.20.0 || ^4.0.0` (3.20 is the first zod 3 minor the adapter supports); CI verifies the floor.
  - The published tarball is now smoke-tested in CI (ESM and CJS entry points, TypeScript consumers, zod 3 type inference and the CLI binary), and CI runs on Windows and macOS.
- ed759c5: Fix the `@pasblin/versioned-json/zod` adapter. `zodAdapter`, `collectUndeclaredPaths` and `assertWriterExact` now take a structural `{ safeParse }` schema type (exported as `ZodLikeSchema`), so the schema OUTPUT type is inferred on zod 3 (`.default()` fields are defined, `.transform()` yields the transformed type, an explicit `zodAdapter<Out>(schema)` compiles), on the `zod/v4` subpath of zod 3.25, on zod 4 and on `zod/mini`. Issue paths now use the library's shared formatter (`[0]` for indices, `["a.b"]` for ambiguous keys), so a symbol path segment on zod 4 no longer throws. The issue code suffix is zod's own code and differs per major (`ZOD_invalid_literal` / `ZOD_invalid_enum_value` / `ZOD_invalid_string` on zod 3, `ZOD_invalid_value` / `ZOD_invalid_format` on zod 4); this is now documented and tested on both.
  
  Writer exactness no longer goes blind: it sees through zod 3 refinements (`.refine()`, `.superRefine()`), zod 3 `.brand()`, `z.lazy()` on both majors (recursive schemas and circular values are safe), zod 4 `nonoptional` and `prefault`, nested discriminated unions, and `zod/mini` schemas. A root schema that cannot be introspected (a tuple, an intersection, a `.transform()`/`.pipe()`, or an object without zod internals) now throws the new `UnsupportedSchemaError` instead of silently reporting an exact writer; nested opaque nodes still produce no findings. The documentation no longer claims that keys under `z.record(...)` produce no findings: undeclared keys inside record values are reported.

## 0.3.0

### Minor Changes

- 164b6a2: Drop support for Node.js 20, which reached end of life in April 2026. `engines.node` is now `>=22`, and CI tests Node.js 22, 24 and 26. The runtime code is unchanged; the floor moves because the build and test toolchain no longer runs on Node.js 20, so that version can no longer be verified.

## 0.2.0

### Minor Changes

- 4fb107b: Distinguish migration-output validation failures from source-document failures. Issues emitted by schema validators now carry a `stage: 'source' | 'migrated'` discriminator, and when the migrated output fails latest-schema validation the errors are prefixed with a synthetic `MIGRATION_OUTPUT_INVALID` issue pointing at the migration chain as the fix site. Additive only: existing error codes and result shapes are unchanged, and issues not tied to a validation stage (version detection, migration failures, deprecation warnings) remain unstaged.
- 0ad51b0: Add first-class writer-exactness utilities to the `/zod` sub-entry: `collectUndeclaredPaths(schema, value)` returns the dot/bracket path of every key the schema does not declare, and `assertWriterExact(schema, value, context, devMode?)` turns that into a dev-mode guard for serialization points (throwing the new `WriterExactnessError`). Loose-object tolerance is not treated as declaration, substantive `.catchall` schemas are, wrappers unwrap to their carrier, arrays and discriminated-union variants recurse, and `undefined`-valued keys are skipped. Works with both zod 3 and zod 4.

## 0.1.0

### Minor Changes

- c60c0b3: Initial public release.

  Provides a framework-agnostic lifecycle toolkit for versioned JSON
  documents, including:
  - A typed `Schema` model with declarative deprecation paths and a tiny
    `dot.bracket[*]` path grammar.
  - A pure forward `Migration` model and a strict pairwise migrator with
    build-time chain validation.
  - A `createRegistry` orchestrator that wires gating, source/latest
    validation, source-schema deprecation walking, the migration chain and
    latest-schema deprecation reporting into one entry point.
  - A pluggable `resolveVersion(input)` strategy for non-trivial version
    detection (nested keys, `$schema` URLs, externally supplied versions).
  - Soft-retirement via `minSupportedVersion` and adoption support via
    `assumeVersion` for legacy documents without a version field.
  - Observability hooks `onMigration` and `onDeprecation` for streaming
    pipeline events into logs, metrics or telemetry.
  - A `ValidatorAdapter` interface with `fromValidateFn` and an optional
    Zod adapter exposed at `@pasblin/versioned-json/zod`.
  - Pluggable `VersionComparator` (default: integer; alternative:
    lexicographic) for arbitrary version identifier shapes.
  - A `versioned-json` CLI binary for one-off document upgrades (stdin,
    files, `--pretty`, `--quiet`, stable exit codes).

All notable changes to `@pasblin/versioned-json` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Public sub-path export `@pasblin/versioned-json/zod` so consumers can import
  the Zod adapter under modern Node `exports`-aware resolvers.
- `zod` declared as an **optional** peer dependency
  (`peerDependencies` + `peerDependenciesMeta`), matching the README claim.
  Consumers that import the adapter must install `zod` themselves; consumers
  that use only the core API do not pay the dependency cost.
- Source-version deprecation walking: `Registry.process` now walks the
  source schema's `deprecated` list against the source document **in
  addition to** walking the latest schema's deprecations against the
  migrated document. Fields declared deprecated in the source schema now
  produce warnings even when forward migrations remove or rename them
  before reaching the latest shape. The walk is skipped when source ===
  latest to avoid duplicate warnings on already-latest inputs.

### Fixed

- `package.json` `exports` map previously did not list `./zod`, which
  caused `import { zodAdapter } from '@pasblin/versioned-json/zod'` to fail
  with `ERR_PACKAGE_PATH_NOT_EXPORTED` under modern Node resolvers despite
  the build emitting the correct artefacts. The map now lists `./zod`
  explicitly with `types`, `import` and `require` conditions.

### Changed

- README clarifies the deprecation walking semantics: warnings are emitted
  for fields present at the source version (using source-schema
  deprecations) and for fields present at the latest version (using
  latest-schema deprecations).
