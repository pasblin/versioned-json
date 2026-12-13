/**
 * Pipeline semantics (S8-S11): order of the walks, output version check,
 * attribution, hook timing, warning order and deduplication.
 */
import { describe, expect, it, vi } from 'vitest';

import {
  ErrorCode,
  FutureVersionError,
  MissingVersionError,
  UnknownVersionError,
  UnsupportedLegacyVersionError,
  ValidationFailedError,
  VersionedJsonError,
} from '../core/errors.js';
import type { ValidationIssue, ValidationResult } from '../core/types.js';
import { defineMigration } from '../migration/migration.js';
import { defineSchema } from '../schema/schema.js';
import { fromValidateFn, type ValidatorAdapter } from '../validation/validatorAdapter.js';

import { createRegistry } from './createRegistry.js';

type Doc = Record<string, unknown>;

const warn = (code: string): ValidationIssue => ({
  severity: 'warning',
  code,
  message: `warn ${code}`,
  path: '',
});

const err = (code: string, path = ''): ValidationIssue => ({
  severity: 'error',
  code,
  message: `err ${code}`,
  path,
});

/** Validator that logs its calls and returns canned warnings / errors. */
const logged = (
  name: string,
  log: string[],
  options: {
    warnings?: readonly ValidationIssue[];
    errors?: readonly ValidationIssue[];
    transform?: (doc: Doc) => Doc;
  } = {},
): ValidatorAdapter<Doc> =>
  fromValidateFn<Doc>((input): ValidationResult<Doc> => {
    log.push(`validate:${name}`);
    const warnings = options.warnings ?? [];
    if (options.errors !== undefined && options.errors.length > 0) {
      return { ok: false, errors: options.errors, warnings };
    }
    const doc = input as Doc;
    return { ok: true, data: options.transform ? options.transform(doc) : doc, warnings };
  });

const setVersion = (to: number) => (d: Doc) => ({ ...d, version: to });

const stage = (issue: ValidationIssue, s: 'source' | 'migrated'): ValidationIssue => ({
  ...issue,
  stage: s,
});

const depWarning = (path: string, s: 'source' | 'migrated') =>
  expect.objectContaining({
    severity: 'warning',
    code: 'DEPRECATED_FIELD',
    path,
    stage: s,
  }) as unknown as ValidationIssue;

// ---------------------------------------------------------------------------
// S8 - output version check
// ---------------------------------------------------------------------------
describe('S8 – migrated output must declare the latest version', () => {
  const build = (
    up: (d: Doc) => unknown,
    extra: Partial<Parameters<typeof createRegistry<number, Doc>>[0]> = {},
  ) => {
    const log: string[] = [];
    const onDeprecation = vi.fn();
    const onMigration = vi.fn();
    const v1 = defineSchema({
      version: 1,
      validator: logged('v1', log, { warnings: [warn('SRC')] }),
      deprecated: [{ path: 'old', sinceVersion: 1 }],
    });
    const v2 = defineSchema({
      version: 2,
      validator: logged('v2', log),
      deprecated: [{ path: 'newOld', sinceVersion: 2 }],
    });
    const registry = createRegistry<number, Doc>({
      schemas: [v1, v2],
      migrations: [defineMigration({ from: 1, to: 2, up })],
      latest: v2,
      onDeprecation,
      onMigration,
      ...extra,
    });
    return { registry, log, onDeprecation, onMigration };
  };

  const expectedTail = 'The migration chain must set the version.';

  it('fails with exactly one error when the output declares no version', () => {
    const { registry, log, onDeprecation, onMigration } = build(() => ({ newOld: 1 }));
    const result = registry.process({ version: 1, old: true });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors).toEqual([
      {
        severity: 'error',
        code: ErrorCode.MigrationOutputInvalid,
        message: `Migrated output declares no version; expected latest version 2. ${expectedTail}`,
        path: '',
        stage: 'migrated',
        meta: { expected: 2, actual: null },
      },
    ]);
    // Warnings produced so far: the source walk and the source validator.
    expect(result.warnings).toEqual([depWarning('old', 'source'), stage(warn('SRC'), 'source')]);
    expect(result.meta).toEqual({
      detectedVersion: 1,
      targetVersion: 2,
      appliedMigrations: [{ from: 1, to: 2 }],
    });
    // Latest validation and the latest walk did not run; hooks per S11/S10.
    expect(log).toEqual(['validate:v1']);
    expect(onDeprecation).toHaveBeenCalledTimes(1);
    expect(onMigration).toHaveBeenCalledTimes(1);
  });

  it('fails when the output declares another version', () => {
    const { registry } = build((d) => ({ ...d, version: 1 }));
    const result = registry.process({ version: 1 });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors).toEqual([
      {
        severity: 'error',
        code: ErrorCode.MigrationOutputInvalid,
        message: `Migrated output declares version 1; expected latest version 2. ${expectedTail}`,
        path: '',
        stage: 'migrated',
        meta: { expected: 2, actual: 1 },
      },
    ]);
  });

  it('renders a non-version value as safe JSON and keeps meta.actual serialisable', () => {
    const wrongType = build((d) => ({ ...d, version: '2' })).registry.process({ version: 1 });
    expect(!wrongType.ok && wrongType.errors[0]?.message).toBe(
      `Migrated output declares version "2"; expected latest version 2. ${expectedTail}`,
    );
    expect(!wrongType.ok && wrongType.errors[0]?.meta).toEqual({ expected: 2, actual: '2' });

    const big = build((d) => ({ ...d, version: 10n })).registry.process({ version: 1 });
    expect(!big.ok && big.errors[0]?.message).toBe(
      `Migrated output declares version 10n; expected latest version 2. ${expectedTail}`,
    );
    expect(!big.ok && big.errors[0]?.meta).toEqual({ expected: 2, actual: '10' });
    expect(() => JSON.stringify(big)).not.toThrow();
  });

  it('treats a non-object output as declaring no version', () => {
    const result = build(() => null).registry.process({ version: 1 });
    expect(!result.ok && result.errors[0]?.message).toBe(
      `Migrated output declares no version; expected latest version 2. ${expectedTail}`,
    );
  });

  it('does not fall back to assumeVersion when reading the output', () => {
    const { registry } = build(() => ({}), { assumeVersion: 2 });
    const result = registry.process({ version: 1 });
    expect(!result.ok && result.errors[0]?.code).toBe(ErrorCode.MigrationOutputInvalid);
    expect(!result.ok && result.errors[0]?.meta).toEqual({ expected: 2, actual: null });
  });

  it('reads the output version with resolveVersion when configured', () => {
    const resolveVersion = (input: unknown): number | undefined =>
      (input as { meta?: { v?: number } } | null)?.meta?.v;
    const ok = build(() => ({ meta: { v: 2 } }), { resolveVersion }).registry.process({
      meta: { v: 1 },
    });
    expect(ok.ok).toBe(true);

    // `version: 2` at the root is ignored: the resolver is the authority.
    const bad = build(() => ({ version: 2, meta: {} }), { resolveVersion }).registry.process({
      meta: { v: 1 },
    });
    expect(!bad.ok && bad.errors[0]?.message).toBe(
      `Migrated output declares no version; expected latest version 2. ${expectedTail}`,
    );
  });

  it('does not run the check when no migration ran (source === latest)', () => {
    const log: string[] = [];
    const v1 = defineSchema({ version: 1, validator: logged('v1', log) });
    const registry = createRegistry({
      schemas: [v1],
      migrations: [],
      latest: v1,
      assumeVersion: 1,
    });
    expect(registry.process({}).ok).toBe(true);
  });

  it('accepts an output that declares latest (previous behaviour)', () => {
    const { registry } = build(setVersion(2));
    const result = registry.process({ version: 1 });
    expect(result.ok).toBe(true);
    expect(result.ok && result.meta.appliedMigrations).toEqual([{ from: 1, to: 2 }]);
  });
});

// ---------------------------------------------------------------------------
// S9 - attribution with strictSource: false
// ---------------------------------------------------------------------------
describe('S9 – attribution when strictSource is false', () => {
  const build = (opts: {
    strictSource: boolean;
    sourceErrors?: readonly ValidationIssue[];
    latestErrors?: readonly ValidationIssue[];
    onlyLatest?: boolean;
  }) => {
    const log: string[] = [];
    const v1 = defineSchema({
      version: 1,
      validator: logged('v1', log, {
        warnings: [warn('SRC_W')],
        ...(opts.sourceErrors ? { errors: opts.sourceErrors } : {}),
      }),
    });
    const v2 = defineSchema({
      version: 2,
      validator: logged('v2', log, {
        warnings: [warn('LATEST_W')],
        ...(opts.latestErrors ? { errors: opts.latestErrors } : {}),
      }),
      deprecated: [{ path: 'gone', sinceVersion: 2 }],
    });
    const registry = createRegistry<number, Doc>({
      schemas: [v1, v2],
      migrations: [
        defineMigration({ from: 1, to: 2, up: (d: Doc) => ({ ...d, version: 2, gone: 1 }) }),
      ],
      latest: v2,
      strictSource: opts.strictSource,
    });
    return { registry, log };
  };

  it('returns only the source errors when the raw input is itself invalid', () => {
    const { registry, log } = build({
      strictSource: false,
      sourceErrors: [err('SRC_E', 'title')],
      latestErrors: [err('LATEST_E', 'title')],
    });
    const result = registry.process({ version: 1 });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors).toEqual([stage(err('SRC_E', 'title'), 'source')]);
    // Warnings already produced (latest walk + latest validator), then the
    // source validator's warnings.
    expect(result.warnings).toEqual([
      depWarning('gone', 'migrated'),
      stage(warn('LATEST_W'), 'migrated'),
      stage(warn('SRC_W'), 'source'),
    ]);
    expect(log).toEqual(['validate:v2', 'validate:v1']);
  });

  it('keeps MIGRATION_OUTPUT_INVALID when the raw input is valid, discarding source warnings', () => {
    const { registry, log } = build({
      strictSource: false,
      latestErrors: [err('LATEST_E', 'title')],
    });
    const result = registry.process({ version: 1 });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.map((e) => e.code)).toEqual([
      ErrorCode.MigrationOutputInvalid,
      'LATEST_E',
    ]);
    expect(result.errors[1]).toEqual(stage(err('LATEST_E', 'title'), 'migrated'));
    expect(result.warnings).toEqual([
      depWarning('gone', 'migrated'),
      stage(warn('LATEST_W'), 'migrated'),
    ]);
    expect(log).toEqual(['validate:v2', 'validate:v1']);
  });

  it('does not re-validate the source when strictSource is on', () => {
    const { registry, log } = build({ strictSource: true, latestErrors: [err('LATEST_E')] });
    const result = registry.process({ version: 1 });
    expect(!result.ok && result.errors.map((e) => e.code)).toEqual([
      ErrorCode.MigrationOutputInvalid,
      'LATEST_E',
    ]);
    expect(log).toEqual(['validate:v1', 'validate:v2']);
  });

  it('does nothing special with strictSource: false and source === latest', () => {
    const log: string[] = [];
    const v1 = defineSchema({
      version: 1,
      validator: logged('v1', log, { errors: [err('E')] }),
    });
    const registry = createRegistry({
      schemas: [v1],
      migrations: [],
      latest: v1,
      strictSource: false,
    });
    const result = registry.process({ version: 1 });
    expect(!result.ok && result.errors).toEqual([stage(err('E'), 'source')]);
    expect(log).toEqual(['validate:v1']);
  });
});

// ---------------------------------------------------------------------------
// S10 + S11 - walks on raw data, order, dedupe, hook timing
// ---------------------------------------------------------------------------
describe('S10/S11 – deprecation walks, warning order and hook timing', () => {
  const build = (
    log: string[],
    over: { latestDeprecated?: { path: string; sinceVersion: number }[] } = {},
  ) => {
    const v1 = defineSchema({
      version: 1,
      validator: logged('v1', log, { warnings: [warn('SRC_W')] }),
      deprecated: [
        { path: 'title', sinceVersion: 1 },
        { path: 'legacy', sinceVersion: 1 },
      ],
    });
    const v2 = defineSchema({
      version: 2,
      validator: logged('v2', log, { warnings: [warn('LATEST_W')] }),
      deprecated: over.latestDeprecated ?? [
        { path: 'title', sinceVersion: 1 },
        { path: 'extra', sinceVersion: 2 },
      ],
    });
    const registry = createRegistry<number, Doc>({
      schemas: [v1, v2],
      migrations: [
        defineMigration({
          from: 1,
          to: 2,
          up: (d: Doc) => {
            log.push('up:1->2');
            return { ...d, version: 2, extra: 1 };
          },
        }),
      ],
      latest: v2,
      onMigration: (step) => log.push(`onMigration:${String(step.from)}->${String(step.to)}`),
      onDeprecation: (w) => log.push(`onDeprecation:${w.path}:${w.stage ?? '-'}`),
    });
    return registry;
  };

  it('orders warnings [source deprecations, source validator, latest deprecations, latest validator]', () => {
    const log: string[] = [];
    const result = build(log).process({ version: 1, title: 't', legacy: 1 });
    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([
      depWarning('title', 'source'),
      depWarning('legacy', 'source'),
      stage(warn('SRC_W'), 'source'),
      depWarning('extra', 'migrated'),
      stage(warn('LATEST_W'), 'migrated'),
    ]);
  });

  it('dedupes: the latest walk skips concrete paths the source walk already reported', () => {
    const log: string[] = [];
    const result = build(log).process({ version: 1, title: 't' });
    // `title` is deprecated in both schemas but reported once, at stage source.
    expect(result.warnings.filter((w) => w.path === 'title')).toEqual([
      depWarning('title', 'source'),
    ]);
    expect(log.filter((l) => l.startsWith('onDeprecation:title'))).toEqual([
      'onDeprecation:title:source',
    ]);
  });

  it('fires hooks exactly when the event happens, in pipeline order', () => {
    const log: string[] = [];
    build(log).process({ version: 1, title: 't', legacy: 1 });
    expect(log).toEqual([
      'onDeprecation:title:source',
      'onDeprecation:legacy:source',
      'validate:v1',
      'up:1->2',
      'onMigration:1->2',
      'onDeprecation:extra:migrated',
      'validate:v2',
    ]);
  });

  it('fires onDeprecation once per returned deprecation warning (count matches)', () => {
    const log: string[] = [];
    const result = build(log).process({ version: 1, title: 't', legacy: 1 });
    const deprecations = result.warnings.filter((w) => w.code === 'DEPRECATED_FIELD');
    expect(log.filter((l) => l.startsWith('onDeprecation:'))).toHaveLength(deprecations.length);
  });

  it('walks the RAW input: validator defaults never create warnings, stripped fields still report', () => {
    const log: string[] = [];
    const v1 = defineSchema({
      version: 1,
      validator: logged('v1', log, {
        // Adds `defaulted` (deprecated) and strips `stripped` (deprecated).
        transform: (d) => {
          const { stripped: _s, ...rest } = d as { stripped?: unknown };
          return { ...rest, defaulted: 'x' };
        },
      }),
      deprecated: [
        { path: 'defaulted', sinceVersion: 1 },
        { path: 'stripped', sinceVersion: 1 },
      ],
    });
    const registry = createRegistry({ schemas: [v1], migrations: [], latest: v1 });
    const result = registry.process({ version: 1, stripped: 1 });
    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([depWarning('stripped', 'source')]);
  });

  it('walks the RAW migrated output with the latest schema (validator strips do not hide warnings)', () => {
    const log: string[] = [];
    const v1 = defineSchema({ version: 1, validator: logged('v1', log) });
    const v2 = defineSchema({
      version: 2,
      validator: logged('v2', log, { transform: (d) => ({ version: d['version'] }) }),
      deprecated: [{ path: 'extra', sinceVersion: 2 }],
    });
    const registry = createRegistry<number, Doc>({
      schemas: [v1, v2],
      migrations: [
        defineMigration({ from: 1, to: 2, up: (d: Doc) => ({ ...d, version: 2, extra: 1 }) }),
      ],
      latest: v2,
    });
    const result = registry.process({ version: 1 });
    expect(result.ok && result.data).toEqual({ version: 2 });
    expect(result.warnings).toEqual([depWarning('extra', 'migrated')]);
  });

  it('source === latest: only the source walk runs, warnings stamped source', () => {
    const log: string[] = [];
    const v2 = defineSchema({
      version: 2,
      validator: logged('v2', log, { warnings: [warn('V_W')] }),
      deprecated: [{ path: 'title', sinceVersion: 2 }],
    });
    const registry = createRegistry<number, Doc>({
      schemas: [v2],
      migrations: [],
      latest: v2,
      onDeprecation: (w) => log.push(`onDeprecation:${w.path}`),
    });
    const result = registry.process({ version: 2, title: 't' });
    expect(result.warnings).toEqual([depWarning('title', 'source'), stage(warn('V_W'), 'source')]);
    expect(log).toEqual(['onDeprecation:title', 'validate:v2']);
  });

  it('keeps source warnings (and fires the hook) when strict source validation fails', () => {
    const log: string[] = [];
    const v1 = defineSchema({
      version: 1,
      validator: logged('v1', log, { errors: [err('BAD')], warnings: [warn('SRC_W')] }),
      deprecated: [{ path: 'title', sinceVersion: 1 }],
    });
    const registry = createRegistry<number, Doc>({
      schemas: [v1],
      migrations: [],
      latest: v1,
      onDeprecation: (w) => log.push(`onDeprecation:${w.path}`),
    });
    const result = registry.process({ version: 1, title: 't' });
    expect(result.ok).toBe(false);
    expect(result.warnings).toEqual([
      depWarning('title', 'source'),
      stage(warn('SRC_W'), 'source'),
    ]);
    expect(log).toEqual(['onDeprecation:title', 'validate:v1']);
  });

  it('keeps latest deprecation warnings when latest validation fails', () => {
    const log: string[] = [];
    const v1 = defineSchema({ version: 1, validator: logged('v1', log) });
    const v2 = defineSchema({
      version: 2,
      validator: logged('v2', log, { errors: [err('BAD')] }),
      deprecated: [{ path: 'extra', sinceVersion: 2 }],
    });
    const registry = createRegistry<number, Doc>({
      schemas: [v1, v2],
      migrations: [
        defineMigration({ from: 1, to: 2, up: (d: Doc) => ({ ...d, version: 2, extra: 1 }) }),
      ],
      latest: v2,
      onDeprecation: (w) => log.push(`onDeprecation:${w.path}`),
    });
    const result = registry.process({ version: 1 });
    expect(result.ok).toBe(false);
    expect(result.warnings).toEqual([depWarning('extra', 'migrated')]);
    expect(log).toEqual(['validate:v1', 'onDeprecation:extra', 'validate:v2']);
  });

  it('onMigration fires once per step even when latest validation then fails', () => {
    const onMigration = vi.fn();
    const log: string[] = [];
    const v1 = defineSchema({ version: 1, validator: logged('v1', log) });
    const v2 = defineSchema({ version: 2, validator: logged('v2', log) });
    const v3 = defineSchema({ version: 3, validator: logged('v3', log, { errors: [err('BAD')] }) });
    const registry = createRegistry<number, Doc>({
      schemas: [v1, v2, v3],
      migrations: [
        defineMigration({ from: 1, to: 2, up: setVersion(2) }),
        defineMigration({ from: 2, to: 3, up: setVersion(3) }),
      ],
      latest: v3,
      onMigration,
    });
    const result = registry.process({ version: 1 });
    expect(result.ok).toBe(false);
    expect(onMigration.mock.calls).toEqual([[{ from: 1, to: 2 }], [{ from: 2, to: 3 }]]);
  });

  it('onMigration never fires when the chain throws or when no step ran', () => {
    const onMigration = vi.fn();
    const v1 = defineSchema({ version: 1, validator: logged('v1', []) });
    const v2 = defineSchema({ version: 2, validator: logged('v2', []) });
    const failing = createRegistry<number, Doc>({
      schemas: [v1, v2],
      migrations: [
        defineMigration({
          from: 1,
          to: 2,
          up: () => {
            throw new Error('boom');
          },
        }),
      ],
      latest: v2,
      onMigration,
    });
    expect(failing.process({ version: 1 }).ok).toBe(false);
    const identity = createRegistry<number, Doc>({
      schemas: [v1],
      migrations: [],
      latest: v1,
      onMigration,
    });
    expect(identity.process({ version: 1 }).ok).toBe(true);
    expect(onMigration).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// S12 - processOrThrow
// ---------------------------------------------------------------------------
describe('S12 – processOrThrow', () => {
  const build = (log: string[] = []) => {
    const v1 = defineSchema({
      version: 1,
      validator: logged('v1', log, { warnings: [warn('SRC_W')] }),
      deprecated: [{ path: 'old', sinceVersion: 1 }],
    });
    const v2 = defineSchema({
      version: 2,
      validator: logged('v2', log, { errors: [err('LATEST_E', 'a.b')] }),
    });
    return createRegistry<number, Doc>({
      schemas: [v1, v2],
      migrations: [defineMigration({ from: 1, to: 2, up: setVersion(2) })],
      latest: v2,
      minSupportedVersion: 1,
    });
  };

  const catchError = (fn: () => unknown): unknown => {
    try {
      fn();
    } catch (e) {
      return e;
    }
    return undefined;
  };

  it('returns the data on success (previous behaviour)', () => {
    const v1 = defineSchema({ version: 1, validator: logged('v1', []) });
    const registry = createRegistry<number, Doc>({ schemas: [v1], migrations: [], latest: v1 });
    expect(registry.processOrThrow({ version: 1, a: 1 })).toEqual({ version: 1, a: 1 });
  });

  it('throws a ValidationFailedError carrying errors, warnings and meta', () => {
    const registry = build();
    const input = { version: 1, old: true };
    const result = registry.process(input);
    const thrown = catchError(() => registry.processOrThrow(input));
    expect(thrown).toBeInstanceOf(ValidationFailedError);
    expect(thrown).toBeInstanceOf(VersionedJsonError);
    const error = thrown as ValidationFailedError;
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(error.errors).toEqual(result.errors);
    expect(error.issues).toEqual(result.errors);
    expect(error.warnings).toEqual(result.warnings);
    expect(error.warnings.length).toBeGreaterThan(0);
    expect(error.meta).toEqual(result.meta);
    expect(error.code).toBe(ErrorCode.ValidationFailed);
    expect(error.message).toContain(`[${ErrorCode.MigrationOutputInvalid}]`);
    expect(error.message).toContain(result.errors[0]?.message ?? 'missing');
  });

  const lexi = (assumeVersion?: number) => {
    const v1 = defineSchema({ version: 1, validator: logged('v1', []) });
    const v2 = defineSchema({ version: 2, validator: logged('v2', []) });
    return createRegistry<number, Doc>({
      schemas: [v1, v2],
      migrations: [defineMigration({ from: 1, to: 2, up: setVersion(2) })],
      latest: v2,
      minSupportedVersion: 2,
      ...(assumeVersion === undefined ? {} : { assumeVersion }),
    });
  };

  it('throws MissingVersionError for MISSING_VERSION', () => {
    const thrown = catchError(() => lexi().processOrThrow({}));
    expect(thrown).toBeInstanceOf(MissingVersionError);
    expect(thrown).toBeInstanceOf(ValidationFailedError);
    const error = thrown as MissingVersionError;
    expect(error.code).toBe(ErrorCode.MissingVersion);
    expect(error.versionField).toBe('version');
    expect(error.message).toContain('[MISSING_VERSION] Missing required version field "version".');
    expect(error.errors).toHaveLength(1);
  });

  it('throws UnknownVersionError for UNKNOWN_VERSION', () => {
    const thrown = catchError(() => lexi().processOrThrow({ version: 1.5 }));
    expect(thrown).toBeInstanceOf(UnknownVersionError);
    expect(thrown).toBeInstanceOf(ValidationFailedError);
    expect((thrown as UnknownVersionError).code).toBe(ErrorCode.UnknownVersion);
    expect((thrown as UnknownVersionError).detectedVersion).toBe(1.5);
    expect((thrown as Error).message).toContain('[UNKNOWN_VERSION]');
  });

  it('throws FutureVersionError for FUTURE_VERSION', () => {
    const thrown = catchError(() => lexi().processOrThrow({ version: 9 }));
    expect(thrown).toBeInstanceOf(FutureVersionError);
    expect(thrown).toBeInstanceOf(ValidationFailedError);
    const error = thrown as FutureVersionError;
    expect(error.code).toBe(ErrorCode.FutureVersion);
    expect(error.detectedVersion).toBe(9);
    expect(error.latestVersion).toBe(2);
    expect(error.meta).toEqual({ detectedVersion: 9 });
  });

  it('throws UnsupportedLegacyVersionError for UNSUPPORTED_LEGACY_VERSION', () => {
    const thrown = catchError(() => lexi().processOrThrow({ version: 1 }));
    expect(thrown).toBeInstanceOf(UnsupportedLegacyVersionError);
    expect(thrown).toBeInstanceOf(ValidationFailedError);
    const error = thrown as UnsupportedLegacyVersionError;
    expect(error.code).toBe(ErrorCode.UnsupportedLegacyVersion);
    expect(error.detectedVersion).toBe(1);
    expect(error.minSupportedVersion).toBe(2);
  });

  it('throws a plain ValidationFailedError for migration failures and validator errors', () => {
    const v1 = defineSchema({ version: 1, validator: logged('v1', []) });
    const v2 = defineSchema({ version: 2, validator: logged('v2', []) });
    const registry = createRegistry<number, Doc>({
      schemas: [v1, v2],
      migrations: [
        defineMigration({
          from: 1,
          to: 2,
          up: () => {
            throw new Error('boom');
          },
        }),
      ],
      latest: v2,
    });
    const thrown = catchError(() => registry.processOrThrow({ version: 1 }));
    expect(thrown).toBeInstanceOf(ValidationFailedError);
    expect((thrown as ValidationFailedError).errors[0]?.code).toBe(ErrorCode.MigrationFailed);
    expect((thrown as ValidationFailedError).code).toBe(ErrorCode.ValidationFailed);
  });

  it('records `throw undefined` in a migration as a string meta.cause', () => {
    const v1 = defineSchema({ version: 1, validator: logged('v1', []) });
    const v2 = defineSchema({ version: 2, validator: logged('v2', []) });
    const registry = createRegistry<number, Doc>({
      schemas: [v1, v2],
      migrations: [
        defineMigration({
          from: 1,
          to: 2,
          up: () => {
            // eslint-disable-next-line @typescript-eslint/only-throw-error
            throw undefined;
          },
        }),
      ],
      latest: v2,
    });
    const result = registry.process({ version: 1 });
    expect(!result.ok && result.errors[0]?.meta).toEqual({ from: 1, to: 2, cause: 'undefined' });
  });
});
