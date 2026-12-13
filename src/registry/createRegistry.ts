/**
 * Orchestrates schemas, migrations and validation into a single, ergonomic
 * entry point.
 *
 * A registry is built once per document family and used to {@link Registry.process | process}
 * incoming JSON. The build step performs eager sanity checks so that bugs in
 * the configuration surface at module load, not at runtime when a document
 * arrives.
 *
 * Pipeline of {@link Registry.process | process(input)}. Every walk runs on
 * unvalidated data as soon as that data exists, every hook fires when its
 * event happens (not conditionally on final success), and warnings are
 * returned in the order they were produced; once produced they are part of
 * every later outcome, ok or not.
 *
 * 1. Detect the version via `resolveVersion(input)` if provided, else read
 *    the own `versionField` property of `input`. Fall back to `assumeVersion`
 *    when nothing matches. Gate it against `minSupportedVersion` and `latest`.
 * 2. Walk the source schema's deprecations on the RAW input (warnings stamped
 *    `stage: 'source'`; `onDeprecation` fires per warning). Validator
 *    defaults and transforms never create or hide warnings, and a field a
 *    validator strips is still reported. When source equals latest this is
 *    the only deprecation walk.
 * 3. (`strictSource`, default) Validate the input against its source schema
 *    (warnings and errors stamped `stage: 'source'`); on failure return its
 *    errors.
 * 4. Run the migrator from the detected version up to `latest`. Its input is
 *    the validated data when `strictSource` is on, the raw input otherwise.
 * 5. `onMigration` fires once per applied step, right after the chain
 *    completes (even if the checks below then fail); never when no step ran
 *    or when the chain throws.
 * 6. (only when at least one step ran) Output version check: the output's
 *    version, read like the input's (without the `assumeVersion` fallback),
 *    must equal `latest`; otherwise one `MIGRATION_OUTPUT_INVALID` error
 *    (`meta: { expected, actual }`) is returned and nothing below runs.
 * 7. (only when at least one step ran) Walk the latest schema's deprecations
 *    on the RAW migrated output (`stage: 'migrated'`), skipping concrete
 *    paths already reported in step 2; `onDeprecation` fires per warning.
 * 8. Validate the latest document against the latest schema. Skipped when
 *    source equals latest and step 3 ran: its result is reused, so the
 *    validator runs once. Stage is `migrated` when a step ran, else `source`.
 * 9. On a latest-validation failure with `strictSource: false` after at least
 *    one step, the raw input is validated against its source schema: if that
 *    fails its errors are returned alone (stage `source`), otherwise
 *    `MIGRATION_OUTPUT_INVALID` plus the migrated-stage errors.
 *
 * Warning order of a migrated ok run: source deprecations, source validator
 * warnings, latest deprecations, latest validator warnings.
 *
 * Every recoverable failure is surfaced as a {@link ValidationIssue} on the
 * returned {@link ProcessResult}, whatever the input (bigint or circular
 * values included); only programmer mistakes (missing migrations in the
 * chain, comparator misuse, etc.) throw. When the source is already at
 * `latest` and `strictSource` is on, the validator runs once and its result
 * is reused as the latest validation.
 *
 * @packageDocumentation
 */

import {
  ErrorCode,
  FutureVersionError,
  InvalidRegistryError,
  MigrationFailedError,
  MigrationGapError,
  MissingVersionError,
  UnknownVersionError,
  UnsupportedLegacyVersionError,
  ValidationFailedError,
} from '../core/errors.js';
import { isPlainObject } from '../core/guards.js';
import { invariant } from '../core/invariant.js';
import { renderValue, toJsonSafe, truncate } from '../core/render.js';
import type {
  AppliedMigration,
  ProcessErr,
  ProcessResult,
  ValidationIssue,
  ValidationResult,
  ValidationStage,
  Version,
} from '../core/types.js';
import { integerVersionComparator, type VersionComparator } from '../core/versionComparator.js';
import {
  createMigrator,
  indexByFrom,
  type AnyMigration,
  type Migrator,
} from '../migration/migrator.js';
import { collectDeprecationWarnings, parseDeprecatedPaths } from '../schema/deprecationWalker.js';
import type { Schema } from '../schema/schema.js';
import type { ValidatorAdapter } from '../validation/validatorAdapter.js';

/** Default key used to read the version from a raw document. */
const DEFAULT_VERSION_FIELD = 'version';

/**
 * Structural shape required by the registry for the schemas array. Each
 * schema in the list may have a different `T` (validated shape); the registry
 * only needs uniform access to `version`, `validator.validate` and
 * `deprecated`.
 *
 * @public
 */
export type AnySchema<V extends Version> = Schema<V, unknown>;

/**
 * User-supplied configuration for {@link createRegistry}.
 *
 * @typeParam V       - Concrete version identifier type.
 * @typeParam TLatest - Validated shape of the document at `latest.version`.
 * @public
 */
export interface RegistryConfig<V extends Version, TLatest> {
  /**
   * Every schema known to this registry, including the latest one.
   *
   * Order is irrelevant; duplicate versions are rejected.
   */
  readonly schemas: readonly AnySchema<V>[];

  /**
   * Every migration known to this registry. The migrator validates
   * valid endpoints, forward-only direction and unique `from` values; the
   * registry adds that both endpoints are registered schema versions and gap
   * detection between `minSupportedVersion` and `latest.version`. Migrations
   * are synchronous: an `up` that returns a thenable fails with
   * `MIGRATION_FAILED`.
   */
  readonly migrations: readonly AnyMigration<V>[];

  /**
   * Typed reference to the latest schema. Must also be present in
   * `schemas` (same `version`). Passing the schema rather than only the
   * version lets TypeScript infer `TLatest` automatically.
   */
  readonly latest: Schema<V, TLatest>;

  /**
   * Comparator used to order versions. Defaults to
   * {@link integerVersionComparator}.
   */
  readonly comparator?: VersionComparator<V>;

  /**
   * Property name on the raw JSON that carries the version. Defaults to
   * `'version'`.
   *
   * Ignored when {@link RegistryConfig.resolveVersion | resolveVersion} is
   * also provided.
   */
  readonly versionField?: string;

  /**
   * Pluggable strategy to extract the version from a raw input. When provided,
   * it takes precedence over {@link RegistryConfig.versionField | versionField}
   * and gives full control over how the version is detected.
   *
   * Useful when the version lives in a non-root location (e.g. `meta.schema`),
   * is encoded in a `$schema` URL, or must be derived from the document
   * content.
   *
   * It is called twice when migrations run: on the input, and on the
   * migrated output for the output version check (which expects the latest
   * version). So it must read the version from the document it receives. A
   * version known only from outside (filename, HTTP header) can be a fallback
   * for documents that declare none: `(doc) => readVersion(doc) ?? external`;
   * the migrations stamp the version on their output, so the check reads it.
   *
   * Return `undefined` to signal "no version detected" — the registry then
   * falls back to {@link RegistryConfig.assumeVersion | assumeVersion} or
   * surfaces a `MISSING_VERSION` error.
   *
   * Return any other value to mean "this is the version"; the registry
   * validates it through the comparator and rejects unsupported values with
   * `UNKNOWN_VERSION` (the offending value is rendered safely, length-capped,
   * in the message; `meta.rawValue` is JSON-serialisable).
   *
   * The function must be pure: same input ⇒ same output, no side effects.
   *
   * @example
   * ```ts
   * createRegistry({
   *   // ...
   *   resolveVersion: (input) => {
   *     if (typeof input !== 'object' || input === null) return undefined;
   *     return (input as { meta?: { schemaVersion?: number } }).meta?.schemaVersion;
   *   },
   * });
   * ```
   */
  readonly resolveVersion?: (input: unknown) => V | undefined;

  /**
   * Minimum version still accepted by the registry. Defaults to the smallest
   * registered schema version.
   *
   * When set above the smallest registered version, documents declaring a
   * version below this bound are rejected with
   * {@link UnsupportedLegacyVersionError | UNSUPPORTED_LEGACY_VERSION}, even
   * if the relevant migrations are still wired. Used to drive the
   * "soft-retirement -> hard-retirement" lifecycle.
   */
  readonly minSupportedVersion?: V;

  /**
   * Fallback version used when the raw JSON has no `versionField`.
   *
   * Without this option, missing-version inputs are rejected. It is the
   * version of documents written before versioning was introduced, so it is
   * validated at build: it must be a registered version `<= latest`
   * (a value below `minSupportedVersion` is legitimate: those documents are
   * then rejected as retired). Otherwise {@link InvalidRegistryError} is
   * thrown.
   */
  readonly assumeVersion?: V;

  /**
   * When `true` (default), the input is validated against its source schema
   * *before* migrating, and the migrations receive the validated data. When
   * `false`, the migrations receive the raw input and only the final document
   * (post-migration) is validated against the latest schema. The strict mode
   * catches malformed legacy documents earlier.
   *
   * With `false`, a latest-validation failure after a migration may be the
   * input's fault, not the migration's: the registry then validates the raw
   * input against its source schema and, if that fails, reports those errors
   * alone (stage `source`) instead of `MIGRATION_OUTPUT_INVALID`.
   */
  readonly strictSource?: boolean;

  /**
   * Observability hook. Invoked once per migration step actually applied,
   * in pipeline order, as soon as the migrator finishes successfully, that
   * is *before* the output version check and the latest validation: it fires
   * even when one of those then fails.
   *
   * Use it to wire migration traces into your logger, metrics, or telemetry
   * pipeline. The hook is non-blocking and its return value is ignored;
   * it is *not* called when no migration is applied (source already at
   * `latest`) or when a migration throws.
   *
   * The hook should not throw. Thrown errors propagate and abort
   * `process(...)` — wrap with try/catch in user code if needed.
   */
  readonly onMigration?: (step: AppliedMigration) => void;

  /**
   * Observability hook. Invoked exactly once per deprecation warning returned
   * in `result.warnings`, at the moment it is produced: the source-schema
   * walk (stage `source`, over the raw input) fires before source validation,
   * the latest-schema walk (stage `migrated`, over the raw migrated output;
   * skipping paths the source walk reported) after the migration chain.
   * Warnings are reported even when the run later fails.
   *
   * Use it to surface deprecations in real time (e.g. send to Sentry,
   * write a structured log line) without iterating `result.warnings`
   * yourself.
   *
   * The hook should not throw. Thrown errors propagate and abort
   * `process(...)` — wrap with try/catch in user code if needed.
   */
  readonly onDeprecation?: (issue: ValidationIssue) => void;
}

/**
 * Public surface of a built registry.
 *
 * @public
 */
export interface Registry<V extends Version, TLatest> {
  readonly latest: V;
  readonly minSupportedVersion: V;
  readonly versionField: string;
  readonly comparator: VersionComparator<V>;

  /**
   * Runs the full pipeline on `input` and returns a {@link ProcessResult}.
   * Never throws for recoverable problems (invalid version, validation
   * failures, migration failures) — they are surfaced as errors on the
   * result.
   */
  readonly process: (input: unknown) => ProcessResult<TLatest, V>;

  /**
   * Convenience variant of {@link Registry.process | process} that throws
   * when the result is not `ok`. Use only when a throwing API fits the call
   * site better than a `Result` API.
   *
   * The error is always an `instanceof` {@link ValidationFailedError}
   * carrying `errors`, `warnings` and `meta` of the failed result, with a
   * message naming the first issue's code and message. For version-detection
   * failures it is the matching subclass: {@link MissingVersionError},
   * {@link UnknownVersionError}, {@link FutureVersionError} or
   * {@link UnsupportedLegacyVersionError}.
   */
  readonly processOrThrow: (input: unknown) => TLatest;
}

const issue = (
  severity: ValidationIssue['severity'],
  code: string,
  message: string,
  meta?: Readonly<Record<string, unknown>>,
): ValidationIssue =>
  meta === undefined
    ? { severity, code, message, path: '' }
    : { severity, code, message, path: '', meta };

/**
 * Reads an own property of `object`. An inherited one (prototype pollution,
 * class instances) is not something the document declared.
 */
const readOwn = (object: Record<string, unknown>, key: string): unknown =>
  Object.prototype.hasOwnProperty.call(object, key) ? object[key] : undefined;

/** A detected version inside a message: `String()`, length-capped. */
const describeVersion = (version: Version): string => truncate(String(version));

const withStage = (
  issues: readonly ValidationIssue[],
  stage: ValidationStage,
): readonly ValidationIssue[] => issues.map((i) => ({ ...i, stage }));

/**
 * Builds the failed branch of a {@link ProcessResult}. Every failure exit of
 * the pipeline goes through here so the `ProcessErr` shape lives in one place.
 *
 * @internal
 */
export const failure = <V extends Version>(
  errors: readonly ValidationIssue[],
  warnings: readonly ValidationIssue[],
  meta: ProcessErr<V>['meta'],
): ProcessErr<V> => ({ ok: false, errors, warnings, meta });

const sortVersions = <V extends Version>(
  versions: readonly V[],
  comparator: VersionComparator<V>,
): readonly V[] => [...versions].sort(comparator.compare);

const assertContiguousChain = <V extends Version>(
  ordered: readonly V[],
  byFrom: ReadonlyMap<V, AnyMigration<V>>,
  comparator: VersionComparator<V>,
): void => {
  for (let i = 0; i < ordered.length - 1; i += 1) {
    const from = invariant(ordered[i], 'assertContiguousChain: ordered[i]');
    const to = invariant(ordered[i + 1], 'assertContiguousChain: ordered[i + 1]');
    const migration = byFrom.get(from);
    if (migration === undefined) {
      throw new MigrationGapError(from, to);
    }
    if (comparator.compare(migration.to, to) !== 0) {
      // The migration exists but its target is not the next registered
      // version; the chain is broken.
      throw new MigrationGapError(from, to);
    }
  }
};

/**
 * Everything {@link createRegistry} derives from its configuration once, at
 * build time. The per-document steps ({@link detectVersion},
 * {@link gateVersion}, {@link runPipeline}) read only from this plan.
 *
 * @internal
 */
export interface RegistryPlan<V extends Version, TLatest> {
  readonly comparator: VersionComparator<V>;
  readonly versionField: string;
  readonly strictSource: boolean;
  readonly schemaByVersion: ReadonlyMap<V, AnySchema<V>>;
  readonly latestSchema: Schema<V, TLatest>;
  readonly latestVersion: V;
  readonly minSupportedVersion: V;
  readonly migrator: Migrator<V>;
  readonly resolveVersion: RegistryConfig<V, TLatest>['resolveVersion'];
  readonly assumeVersion: V | undefined;
  readonly onMigration: RegistryConfig<V, TLatest>['onMigration'];
  readonly onDeprecation: RegistryConfig<V, TLatest>['onDeprecation'];
}

/**
 * Validates `config` and derives the {@link RegistryPlan}. Every
 * misconfiguration throws here, in a fixed order, so bugs surface at module
 * load rather than when a document arrives.
 *
 * @internal
 */
export const buildPlan = <V extends Version, TLatest>(
  config: RegistryConfig<V, TLatest>,
): RegistryPlan<V, TLatest> => {
  const comparator =
    config.comparator ?? (integerVersionComparator as unknown as VersionComparator<V>);

  if (config.schemas.length === 0) {
    throw new InvalidRegistryError('At least one schema must be registered.');
  }

  // Index schemas by version, rejecting duplicates.
  const schemaByVersion = new Map<V, AnySchema<V>>();
  for (const schema of config.schemas) {
    if (!comparator.isVersion(schema.version)) {
      throw new InvalidRegistryError(
        `Schema version ${String(schema.version)} is not accepted by the comparator.`,
      );
    }
    if (schemaByVersion.has(schema.version)) {
      throw new InvalidRegistryError(`Duplicate schema for version ${String(schema.version)}.`);
    }
    schemaByVersion.set(schema.version, schema);
  }

  const latestVersion = config.latest.version;
  if (!schemaByVersion.has(latestVersion)) {
    throw new InvalidRegistryError(
      `Latest schema (version ${String(latestVersion)}) is not present in "schemas".`,
    );
  }
  if (schemaByVersion.get(latestVersion) !== config.latest) {
    throw new InvalidRegistryError(
      `Latest schema reference does not match the schema registered for version ${String(latestVersion)}.`,
    );
  }

  const orderedVersions = sortVersions([...schemaByVersion.keys()], comparator);
  // schemas.length > 0 was checked earlier, so the sorted list is non-empty.
  const lowestVersion = invariant(orderedVersions[0], 'sorted versions must be non-empty');

  const minSupportedVersion: V = config.minSupportedVersion ?? lowestVersion;

  if (!comparator.isVersion(minSupportedVersion)) {
    throw new InvalidRegistryError(
      `minSupportedVersion ${String(minSupportedVersion)} is not accepted by the comparator.`,
    );
  }
  if (!schemaByVersion.has(minSupportedVersion)) {
    throw new InvalidRegistryError(
      `minSupportedVersion ${String(minSupportedVersion)} is not registered in "schemas".`,
    );
  }
  if (comparator.compare(minSupportedVersion, latestVersion) > 0) {
    throw new InvalidRegistryError(
      `minSupportedVersion (${String(minSupportedVersion)}) cannot be greater than latest (${String(latestVersion)}).`,
    );
  }

  // Deprecated paths are parsed now (hand-built schemas bypass defineSchema),
  // so an invalid path never surfaces inside `process`.
  for (const schema of schemaByVersion.values()) {
    if (!Array.isArray(schema.deprecated)) {
      throw new InvalidRegistryError(
        `Schema version ${String(schema.version)} must declare "deprecated" as an array.`,
      );
    }
    parseDeprecatedPaths(schema.version, schema.deprecated);
  }

  // Build the migrator (validates per-migration invariants, including
  // endpoint validity and duplicate `from` values).
  const migrator = createMigrator({
    migrations: config.migrations,
    comparator,
  });

  // Every migration must connect registered versions: a stray step is a
  // configuration mistake, not something to ignore silently.
  for (const m of config.migrations) {
    for (const endpoint of [m.from, m.to]) {
      if (!schemaByVersion.has(endpoint)) {
        throw new InvalidRegistryError(
          `Migration from ${String(m.from)} to ${String(m.to)} refers to version ${String(endpoint)}, which is not registered in "schemas".`,
        );
      }
    }
  }

  // Enforce strict pairwise contiguity from minSupportedVersion to latest.
  const contiguousWindow = orderedVersions.filter(
    (v) =>
      comparator.compare(v, minSupportedVersion) >= 0 && comparator.compare(v, latestVersion) <= 0,
  );
  assertContiguousChain(contiguousWindow, indexByFrom(config.migrations), comparator);

  if (config.assumeVersion !== undefined) {
    if (!comparator.isVersion(config.assumeVersion)) {
      throw new InvalidRegistryError(
        `assumeVersion ${String(config.assumeVersion)} is not accepted by the comparator.`,
      );
    }
    if (!schemaByVersion.has(config.assumeVersion)) {
      throw new InvalidRegistryError(
        `assumeVersion ${String(config.assumeVersion)} is not registered in "schemas".`,
      );
    }
    // Below minSupportedVersion is legitimate (retirement); above latest is not.
    if (comparator.compare(config.assumeVersion, latestVersion) > 0) {
      throw new InvalidRegistryError(
        `assumeVersion (${String(config.assumeVersion)}) cannot be greater than latest (${String(latestVersion)}).`,
      );
    }
  }

  return {
    comparator,
    versionField: config.versionField ?? DEFAULT_VERSION_FIELD,
    strictSource: config.strictSource ?? true,
    schemaByVersion,
    latestSchema: config.latest,
    latestVersion,
    minSupportedVersion,
    migrator,
    resolveVersion: config.resolveVersion,
    assumeVersion: config.assumeVersion,
    onMigration: config.onMigration,
    onDeprecation: config.onDeprecation,
  };
};

type Detection<V extends Version> =
  | { readonly ok: true; readonly version: V }
  | { readonly ok: false; readonly issue: ValidationIssue };

/**
 * Detects the version of a raw `input`: `resolveVersion` when configured,
 * else the root `versionField`; `assumeVersion` fills in when nothing is
 * found.
 *
 * @internal
 */
export const detectVersion = <V extends Version, TLatest>(
  plan: RegistryPlan<V, TLatest>,
  input: unknown,
): Detection<V> => {
  const { comparator, versionField, assumeVersion } = plan;

  // Strategy 1: user-supplied resolveVersion takes precedence.
  if (plan.resolveVersion !== undefined) {
    const resolved = plan.resolveVersion(input);
    if (resolved === undefined) {
      if (assumeVersion !== undefined) {
        return { ok: true, version: assumeVersion };
      }
      return {
        ok: false,
        issue: issue(
          'error',
          ErrorCode.MissingVersion,
          'resolveVersion returned undefined and no assumeVersion is configured.',
        ),
      };
    }
    if (!comparator.isVersion(resolved)) {
      return {
        ok: false,
        issue: issue(
          'error',
          ErrorCode.UnknownVersion,
          `resolveVersion returned an unsupported value: ${renderValue(resolved)}.`,
          { rawValue: toJsonSafe(resolved) },
        ),
      };
    }
    return { ok: true, version: resolved };
  }

  // Strategy 2: read the configured (or default) version field on the root.
  if (!isPlainObject(input)) {
    if (assumeVersion !== undefined) {
      return { ok: true, version: assumeVersion };
    }
    return {
      ok: false,
      issue: issue(
        'error',
        ErrorCode.MissingVersion,
        'Input is not a plain object; cannot read the version field.',
      ),
    };
  }
  // Own properties only: an inherited `version` (prototype pollution, class
  // instances) is not a version declared by the document.
  const raw = readOwn(input, versionField);
  if (raw === undefined) {
    if (assumeVersion !== undefined) {
      return { ok: true, version: assumeVersion };
    }
    return {
      ok: false,
      issue: issue(
        'error',
        ErrorCode.MissingVersion,
        `Missing required version field "${versionField}".`,
        { versionField },
      ),
    };
  }
  if (!comparator.isVersion(raw)) {
    return {
      ok: false,
      issue: issue(
        'error',
        ErrorCode.UnknownVersion,
        `Field "${versionField}" carries an unsupported value: ${renderValue(raw)}.`,
        { versionField, rawValue: toJsonSafe(raw) },
      ),
    };
  }
  return { ok: true, version: raw };
};

/**
 * Checks a detected version against `latest`, `minSupportedVersion` and the
 * registered schemas.
 *
 * @internal
 */
export const gateVersion = <V extends Version, TLatest>(
  plan: RegistryPlan<V, TLatest>,
  detected: V,
): { readonly ok: true } | { readonly ok: false; readonly issue: ValidationIssue } => {
  const { comparator, latestVersion, minSupportedVersion } = plan;
  if (comparator.compare(detected, latestVersion) > 0) {
    return {
      ok: false,
      issue: issue(
        'error',
        ErrorCode.FutureVersion,
        `Detected version ${describeVersion(detected)} is newer than the latest supported version ${String(latestVersion)}.`,
        { detectedVersion: detected, latestVersion },
      ),
    };
  }
  if (comparator.compare(detected, minSupportedVersion) < 0) {
    return {
      ok: false,
      issue: issue(
        'error',
        ErrorCode.UnsupportedLegacyVersion,
        `Detected version ${describeVersion(detected)} has been retired; minimum supported version is ${String(minSupportedVersion)}.`,
        { detectedVersion: detected, minSupportedVersion },
      ),
    };
  }
  if (!plan.schemaByVersion.has(detected)) {
    return {
      ok: false,
      issue: issue(
        'error',
        ErrorCode.UnknownVersion,
        `Detected version ${describeVersion(detected)} is not registered.`,
        { detectedVersion: detected },
      ),
    };
  }
  return { ok: true };
};

/**
 * Appends `items` to `target` one by one. `target.push(...items)` passes every
 * item as a call argument and overflows the stack for arrays above ~100k.
 */
const appendAll = <T>(target: T[], items: readonly T[]): void => {
  for (const item of items) {
    target.push(item);
  }
};

/**
 * Runs a validator and guarantees the contract {@link ProcessErr.errors}
 * promises: a failure always carries at least one issue. A validator that
 * answers `ok: false` with no errors gets one synthesized issue. A validator
 * written in JavaScript may omit `errors` or `warnings`; both count as empty.
 */
const validateWith = <T>(validator: ValidatorAdapter<T>, input: unknown): ValidationResult<T> => {
  const result = validator.validate(input);
  const loose = result as Partial<Record<'errors' | 'warnings', readonly ValidationIssue[]>>;
  const warnings = loose.warnings ?? [];
  if (result.ok) return loose.warnings === undefined ? { ...result, warnings } : result;
  if (loose.errors !== undefined && loose.errors.length > 0) {
    return loose.warnings === undefined ? { ...result, warnings } : result;
  }
  return {
    ok: false,
    errors: [
      issue(
        'error',
        ErrorCode.ValidationFailed,
        'Validator returned ok: false without any issues.',
      ),
    ],
    warnings,
  };
};

/**
 * Walks `deprecated` over `doc` (raw, unvalidated data), stamps every warning
 * with `stage`, appends them to `warnings` and fires `onDeprecation` once per
 * warning. Concrete paths in `skip` are not reported again. Returns the
 * concrete paths reported by this walk.
 */
const reportDeprecations = (
  doc: unknown,
  deprecated: Schema<Version, unknown>['deprecated'],
  stage: ValidationStage,
  warnings: ValidationIssue[],
  onDeprecation: ((issue: ValidationIssue) => void) | undefined,
  skip?: ReadonlySet<string>,
): ReadonlySet<string> => {
  const reported = new Set<string>();
  if (deprecated.length === 0) return reported;
  const found = withStage(collectDeprecationWarnings(doc, deprecated), stage).filter(
    (w) => skip?.has(w.path) !== true,
  );
  appendAll(warnings, found);
  for (const w of found) {
    reported.add(w.path);
    onDeprecation?.(w);
  }
  return reported;
};

/**
 * Reads the version a migration chain left on its output, with the same
 * detection as for the input (`resolveVersion` if configured, else the own
 * `versionField` property) but without the `assumeVersion` fallback.
 */
const readOutputVersion = <V extends Version, TLatest>(
  plan: RegistryPlan<V, TLatest>,
  output: unknown,
): unknown => {
  if (plan.resolveVersion !== undefined) return plan.resolveVersion(output);
  if (!isPlainObject(output)) return undefined;
  return readOwn(output, plan.versionField);
};

/**
 * Runs the document pipeline (see the module docs) for an input whose
 * version was already detected and gated.
 *
 * Every walk runs on unvalidated data as soon as that data exists, every hook
 * fires when its event happens, and warnings are returned in the order they
 * were produced (once produced, they are part of every later outcome).
 *
 * @internal
 */
export const runPipeline = <V extends Version, TLatest>(
  plan: RegistryPlan<V, TLatest>,
  input: unknown,
  detectedVersion: V,
): ProcessResult<TLatest, V> => {
  const { comparator, latestVersion, latestSchema } = plan;
  const warnings: ValidationIssue[] = [];

  // gateVersion() already ensured detectedVersion is registered.
  const sourceSchema = invariant(
    plan.schemaByVersion.get(detectedVersion),
    `schemaByVersion.get(${String(detectedVersion)}) after gating`,
  );
  const isSourceLatest = comparator.compare(detectedVersion, latestVersion) === 0;

  // 2. Source deprecations, on the RAW input: validator defaults and
  // transforms never create or hide warnings, and a field a validator strips
  // is still reported. Runs even when source === latest (the only walk then).
  const sourceReported = reportDeprecations(
    input,
    sourceSchema.deprecated,
    'source',
    warnings,
    plan.onDeprecation,
  );

  // 3. Strict source validation.
  let currentDoc: unknown = input;
  let sourceResult: ValidationResult<unknown> | undefined;
  if (plan.strictSource) {
    sourceResult = validateWith(sourceSchema.validator, input);
    appendAll(warnings, withStage(sourceResult.warnings, 'source'));
    if (!sourceResult.ok) {
      return failure(withStage(sourceResult.errors, 'source'), warnings, {
        detectedVersion,
        targetVersion: latestVersion,
      });
    }
    currentDoc = sourceResult.data;
  }

  // 4. Migration chain (input: validated data when strict, raw otherwise).
  let migrated;
  try {
    migrated = plan.migrator.migrate(currentDoc, detectedVersion, latestVersion);
  } catch (e) {
    if (e instanceof MigrationFailedError) {
      return failure(
        [
          issue('error', ErrorCode.MigrationFailed, e.message, {
            from: e.from,
            to: e.to,
            cause: stringifyCause(e.cause),
          }),
        ],
        warnings,
        { detectedVersion, targetVersion: latestVersion },
      );
    }
    // Defensive: MigrationGapError can only fire from `migrator.migrate`
    // when the chain is incomplete, but `assertContiguousChain` at build
    // time ruled that out. Any other exception is a programmer bug.
    // Re-throw so it surfaces loudly. Intentionally NOT covered by
    // tests — exercising this branch would require constructing a
    // self-inconsistent registry, which the same checks forbid.
    throw e;
  }

  const ranMigrations = migrated.applied.length > 0;
  const failureMeta = {
    detectedVersion,
    targetVersion: latestVersion,
    appliedMigrations: migrated.applied,
  };

  // 5. onMigration, once per applied step, as soon as the chain completed:
  // even if the output check or the latest validation then fails.
  if (plan.onMigration !== undefined) {
    for (const step of migrated.applied) {
      plan.onMigration(step);
    }
  }

  if (ranMigrations) {
    // 6. Output version check: the chain must leave the latest version on
    // its output.
    const actual = readOutputVersion(plan, migrated.data);
    if (!comparator.isVersion(actual) || comparator.compare(actual, latestVersion) !== 0) {
      const expected = renderValue(latestVersion);
      const declared =
        actual === undefined ? 'declares no version' : `declares version ${renderValue(actual)}`;
      return failure(
        [
          {
            severity: 'error',
            code: ErrorCode.MigrationOutputInvalid,
            message: `Migrated output ${declared}; expected latest version ${expected}. The migration chain must set the version.`,
            path: '',
            stage: 'migrated',
            meta: {
              expected: latestVersion,
              actual: actual === undefined ? null : toJsonSafe(actual),
            },
          },
        ],
        warnings,
        failureMeta,
      );
    }

    // 7. Latest deprecations, on the RAW migrated output, skipping concrete
    // paths the source walk already reported.
    reportDeprecations(
      migrated.data,
      latestSchema.deprecated,
      'migrated',
      warnings,
      plan.onDeprecation,
      sourceReported,
    );
  }

  // 8. Latest validation. When source === latest and the source was already
  // validated, that result *is* the latest validation: running the validator
  // again would validate its own output (breaking non-idempotent validators
  // such as zod `.transform()`) and report its warnings twice. The source and
  // latest schemas are the same object here (buildPlan checks `latest`
  // against the registered schema), so the result type is TLatest.
  const latestStage: ValidationStage = ranMigrations ? 'migrated' : 'source';
  const reuseSourceResult = isSourceLatest && sourceResult !== undefined;
  const latestResult = reuseSourceResult
    ? (sourceResult as ValidationResult<TLatest>)
    : validateWith(latestSchema.validator, migrated.data);
  if (!reuseSourceResult) {
    appendAll(warnings, withStage(latestResult.warnings, latestStage));
  }

  if (!latestResult.ok) {
    // 9. Attribution. Without strictSource the chain ran on unvalidated
    // input, so a latest failure may be the input's fault: if the raw input
    // is itself invalid for its own schema, report that alone.
    if (!plan.strictSource && ranMigrations) {
      const rawSource = validateWith(sourceSchema.validator, input);
      if (!rawSource.ok) {
        appendAll(warnings, withStage(rawSource.warnings, 'source'));
        return failure(withStage(rawSource.errors, 'source'), warnings, failureMeta);
      }
    }
    const staged = withStage(latestResult.errors, latestStage);
    const errors = ranMigrations
      ? [
          {
            severity: 'error' as const,
            code: ErrorCode.MigrationOutputInvalid,
            message:
              `Migrated output (${String(detectedVersion)} → ${String(latestVersion)}) ` +
              'failed validation against the latest schema; the migration chain must ' +
              'normalize the reported fields — fix the migration, not the input document.',
            path: '',
            stage: 'migrated' as const,
            meta: Object.freeze({ ...failureMeta }),
          },
          ...staged,
        ]
      : staged;
    return failure(errors, warnings, failureMeta);
  }

  return {
    ok: true,
    data: latestResult.data,
    warnings,
    meta: failureMeta,
  };
};

/**
 * Maps a failed result to the error `processOrThrow` throws: the specific
 * subclass for a version-detection code, else a plain
 * {@link ValidationFailedError}. Every one is an `instanceof
 * ValidationFailedError` carrying `errors`, `warnings` and `meta`.
 *
 * @internal
 */
export const toThrowable = <V extends Version, TLatest>(
  plan: RegistryPlan<V, TLatest>,
  result: ProcessErr<V>,
): ValidationFailedError => {
  const options = { issues: result.errors, warnings: result.warnings, meta: result.meta };
  const first = result.errors[0];
  const detected = result.meta.detectedVersion;
  // Version detection and gating issues carry no `stage`; a validator issue
  // that happens to reuse a version code is a plain validation failure.
  switch (first?.stage === undefined ? first?.code : undefined) {
    case ErrorCode.MissingVersion:
      return new MissingVersionError(plan.versionField, options);
    case ErrorCode.UnknownVersion:
      // Unsupported raw values carry no `detectedVersion`; surface the
      // (JSON-safe) raw value instead.
      return new UnknownVersionError(detected ?? (first?.meta?.['rawValue'] as Version), options);
    case ErrorCode.FutureVersion:
      return new FutureVersionError(detected ?? plan.latestVersion, plan.latestVersion, options);
    case ErrorCode.UnsupportedLegacyVersion:
      return new UnsupportedLegacyVersionError(
        detected ?? plan.minSupportedVersion,
        plan.minSupportedVersion,
        options,
      );
    default:
      return new ValidationFailedError(result.errors, {
        warnings: result.warnings,
        meta: result.meta,
      });
  }
};

/**
 * Builds a {@link Registry}.
 *
 * @throws {@link InvalidRegistryError}
 *   When schemas or migrations are misconfigured (duplicate versions,
 *   `latest` not registered, `minSupportedVersion` or `assumeVersion` out of
 *   range, a migration touching an unregistered version, an invalid
 *   `deprecated[].path`, etc.).
 * @throws {@link MigrationGapError}
 *   When the contiguous chain from `minSupportedVersion` to `latest.version`
 *   has a missing step.
 *
 * @public
 */
export const createRegistry = <V extends Version, TLatest>(
  config: RegistryConfig<V, TLatest>,
): Registry<V, TLatest> => {
  const plan = buildPlan(config);

  const process = (input: unknown): ProcessResult<TLatest, V> => {
    const detection = detectVersion(plan, input);
    if (!detection.ok) {
      return failure([detection.issue], [], {});
    }
    const detectedVersion = detection.version;

    const gate = gateVersion(plan, detectedVersion);
    if (!gate.ok) {
      return failure([gate.issue], [], { detectedVersion });
    }

    return runPipeline(plan, input, detectedVersion);
  };

  const processOrThrow = (input: unknown): TLatest => {
    const result = process(input);
    if (result.ok) return result.data;
    throw toThrowable(plan, result);
  };

  return Object.freeze({
    latest: plan.latestVersion,
    minSupportedVersion: plan.minSupportedVersion,
    versionField: plan.versionField,
    comparator: plan.comparator,
    process,
    processOrThrow,
  });
};

/**
 * Cap, in UTF-16 code units, of the text of an `Error` thrown by a migration.
 * It is the only diagnostic a failed migration exposes, so the cap is
 * generous (a schema library's aggregated message fits), but a document
 * interpolated into the message never makes every result unbounded.
 */
const ERROR_CAUSE_LIMIT = 10_000;

/** Reads one property of a thrown value; a throwing getter reads as such. */
const readProperty = (read: () => unknown): string => {
  try {
    return String(read());
  } catch {
    return '<unreadable>';
  }
};

const stringifyCause = (cause: unknown): string => {
  if (cause instanceof Error) {
    // VersionedJsonError extends Error, so one check covers both.
    const name = readProperty(() => cause.name);
    const message = readProperty(() => cause.message);
    return truncate(`${name}: ${message}`, ERROR_CAUSE_LIMIT);
  }
  // User code may `throw` anything: a plain object, a bigint, a circular
  // structure, `undefined`. The renderer never throws and always returns a
  // bounded string.
  return renderValue(cause);
};
