import { describe, expect, it, vi } from 'vitest';

import { ErrorCode, InvalidRegistryError } from '../core/errors.js';
import type { ValidationIssue, ValidationResult } from '../core/types.js';
import { lexicographicVersionComparator } from '../core/versionComparator.js';
import { defineMigration } from '../migration/migration.js';
import { defineSchema } from '../schema/schema.js';
import { fromValidateFn } from '../validation/validatorAdapter.js';

import { createRegistry } from './createRegistry.js';

const warning = (code: string): ValidationIssue => ({
  severity: 'warning',
  code,
  message: `warn ${code}`,
  path: '',
});

const passThrough = <T>() =>
  fromValidateFn<T>((input) => ({ ok: true, data: input as T, warnings: [] }));

// ---------------------------------------------------------------------------
// S1 - the validator runs once when source === latest
// ---------------------------------------------------------------------------
describe('S1 – single validation at latest', () => {
  // Non-idempotent on purpose: it only accepts the *raw* shape (`n` is a
  // string) and returns the transformed shape (`n` is a number), like a zod
  // `.transform()` would.
  const makeTransforming = () => {
    const validate = vi.fn((input: unknown): ValidationResult<{ version: 1; n: number }> =>
      typeof input === 'object' &&
      input !== null &&
      typeof (input as { n?: unknown }).n === 'string'
        ? {
            ok: true,
            data: { version: 1, n: Number((input as { n: string }).n) },
            warnings: [warning('V_WARN')],
          }
        : {
            ok: false,
            errors: [
              { severity: 'error', code: 'RAW_ONLY', message: 'n must be a string', path: 'n' },
            ],
            warnings: [],
          },
    );
    return { validate, adapter: fromValidateFn(validate) };
  };

  it('accepts a valid latest document whose validator is not idempotent, validating once', () => {
    const { validate, adapter } = makeTransforming();
    const v1 = defineSchema({ version: 1, validator: adapter });
    const registry = createRegistry({ schemas: [v1], migrations: [], latest: v1 });

    const result = registry.process({ version: 1, n: '42' });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data).toEqual({ version: 1, n: 42 });
    expect(validate).toHaveBeenCalledTimes(1);
    expect(result.warnings).toEqual([{ ...warning('V_WARN'), stage: 'source' }]);
    expect(result.meta).toEqual({ detectedVersion: 1, targetVersion: 1, appliedMigrations: [] });
  });

  it('reports validator warnings once, not twice, when source === latest', () => {
    const v1 = defineSchema({
      version: 1,
      validator: fromValidateFn((input) => ({
        ok: true,
        data: input,
        warnings: [warning('A'), warning('B')],
      })),
    });
    const registry = createRegistry({ schemas: [v1], migrations: [], latest: v1 });
    const result = registry.process({ version: 1 });
    expect(result.warnings.map((w) => w.code)).toEqual(['A', 'B']);
  });

  it('still validates the migrated output with the latest validator when migrations ran (source once, latest once)', () => {
    const v1Validate = vi.fn((input: unknown): ValidationResult<unknown> => ({
      ok: true,
      data: input,
      warnings: [warning('S')],
    }));
    const v2Validate = vi.fn((input: unknown): ValidationResult<unknown> => ({
      ok: true,
      data: input,
      warnings: [warning('L')],
    }));
    const v1 = defineSchema({ version: 1, validator: fromValidateFn(v1Validate) });
    const v2 = defineSchema({ version: 2, validator: fromValidateFn(v2Validate) });
    const registry = createRegistry({
      schemas: [v1, v2],
      migrations: [defineMigration({ from: 1, to: 2, up: (d: object) => ({ ...d, version: 2 }) })],
      latest: v2,
    });
    const result = registry.process({ version: 1 });
    expect(result.ok).toBe(true);
    expect(v1Validate).toHaveBeenCalledTimes(1);
    expect(v2Validate).toHaveBeenCalledTimes(1);
    expect(result.warnings).toEqual([
      { ...warning('S'), stage: 'source' },
      { ...warning('L'), stage: 'migrated' },
    ]);
  });

  it('with strictSource: false and source === latest validates once (no change)', () => {
    const { validate, adapter } = makeTransforming();
    const v1 = defineSchema({ version: 1, validator: adapter });
    const registry = createRegistry({
      schemas: [v1],
      migrations: [],
      latest: v1,
      strictSource: false,
    });
    const result = registry.process({ version: 1, n: '7' });
    expect(result.ok).toBe(true);
    expect(validate).toHaveBeenCalledTimes(1);
  });

  it('still returns source errors with stage "source" when the latest document is invalid', () => {
    const { adapter } = makeTransforming();
    const v1 = defineSchema({ version: 1, validator: adapter });
    const registry = createRegistry({ schemas: [v1], migrations: [], latest: v1 });
    const result = registry.process({ version: 1, n: 5 });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors).toEqual([
      {
        severity: 'error',
        code: 'RAW_ONLY',
        message: 'n must be a string',
        path: 'n',
        stage: 'source',
      },
    ]);
    expect(result.meta).toEqual({ detectedVersion: 1, targetVersion: 1 });
  });
});

// ---------------------------------------------------------------------------
// S3 - process() never throws on hostile input
// ---------------------------------------------------------------------------
describe('S3 – hostile input', () => {
  const v1 = defineSchema({ version: 1, validator: passThrough<unknown>() });
  const registry = createRegistry({ schemas: [v1], migrations: [], latest: v1 });

  it('renders a bigint version safely and keeps meta.rawValue JSON-serialisable', () => {
    const result = registry.process({ version: 10n });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors).toHaveLength(1);
    const [error] = result.errors;
    expect(error?.code).toBe(ErrorCode.UnknownVersion);
    expect(error?.message).toBe('Field "version" carries an unsupported value: 10n.');
    expect(error?.meta).toEqual({ versionField: 'version', rawValue: '10' });
    expect(() => JSON.stringify(result)).not.toThrow();
  });

  it('renders a circular version safely', () => {
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    const result = registry.process({ version: circular });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors[0]?.code).toBe(ErrorCode.UnknownVersion);
    expect(result.errors[0]?.message).toBe(
      'Field "version" carries an unsupported value: [object Object].',
    );
    expect(result.errors[0]?.meta).toEqual({
      versionField: 'version',
      rawValue: '[object Object]',
    });
    expect(() => JSON.stringify(result)).not.toThrow();
  });

  it('keeps a JSON-safe raw value as-is in meta.rawValue (previous behaviour)', () => {
    const result = registry.process({ version: 1.5 });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors[0]?.message).toBe('Field "version" carries an unsupported value: 1.5.');
    expect(result.errors[0]?.meta).toEqual({ versionField: 'version', rawValue: 1.5 });
  });

  it('caps the rendering of a huge unsupported version', () => {
    const huge = 'v'.repeat(100_000);
    const result = registry.process({ version: huge });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors[0]?.message.length).toBeLessThan(300);
  });

  it('caps the version echoed by gating messages for huge string versions', () => {
    const a = defineSchema({ version: 'a', validator: passThrough<unknown>() });
    const lexi = createRegistry({
      schemas: [a],
      migrations: [],
      latest: a,
      comparator: lexicographicVersionComparator,
    });
    const result = lexi.process({ version: 'b'.repeat(100_000) });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors[0]?.code).toBe(ErrorCode.FutureVersion);
    expect(result.errors[0]?.message.length).toBeLessThan(400);
  });

  it('renders an unsupported resolveVersion value safely', () => {
    const r = createRegistry({
      schemas: [v1],
      migrations: [],
      latest: v1,
      resolveVersion: () => 5n as unknown as 1,
    });
    const result = r.process({});
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors[0]?.message).toBe('resolveVersion returned an unsupported value: 5n.');
    expect(result.errors[0]?.meta).toEqual({ rawValue: '5' });
  });

  it('turns a thrown non-serialisable value into a string meta.cause', () => {
    const v2 = defineSchema({ version: 2, validator: passThrough<unknown>() });
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    const cases: [unknown, string][] = [
      [circular, '[object Object]'],
      [10n, '10n'],
      [{ ok: 1 }, '{"ok":1}'],
      [new RangeError('boom'), 'RangeError: boom'],
    ];
    for (const [thrown, expected] of cases) {
      const r = createRegistry({
        schemas: [v1, v2],
        migrations: [
          defineMigration({
            from: 1,
            to: 2,
            up: () => {
              throw thrown;
            },
          }),
        ],
        latest: v2,
      });
      const result = r.process({ version: 1 });
      expect(result.ok).toBe(false);
      if (result.ok) continue;
      expect(result.errors[0]?.code).toBe(ErrorCode.MigrationFailed);
      expect(result.errors[0]?.meta).toEqual({ from: 1, to: 2, cause: expected });
    }
  });

  it('survives validators returning hundreds of thousands of warnings and issues', () => {
    const warnings = Array.from({ length: 300_000 }, (_, i) => warning(`W${String(i)}`));
    const big = defineSchema({
      version: 1,
      validator: fromValidateFn((input) => ({ ok: true, data: input, warnings })),
    });
    const r = createRegistry({ schemas: [big], migrations: [], latest: big });
    const result = r.process({ version: 1 });
    expect(result.ok).toBe(true);
    expect(result.warnings).toHaveLength(300_000);

    const manyDeprecations = defineSchema({
      version: 1,
      validator: passThrough<unknown>(),
      deprecated: [{ path: 'items[*].x', sinceVersion: 1 }],
    });
    const items = Array.from({ length: 200_000 }, () => ({ x: 1 }));
    const r2 = createRegistry({
      schemas: [manyDeprecations],
      migrations: [],
      latest: manyDeprecations,
    });
    const result2 = r2.process({ version: 1, items });
    expect(result2.ok).toBe(true);
    expect(result2.warnings).toHaveLength(200_000);
  });

  it('reads only own properties when detecting the version', () => {
    const inherited = Object.create({ version: 1 }) as Record<string, unknown>;
    const result = registry.process(inherited);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors).toEqual([
      {
        severity: 'error',
        code: ErrorCode.MissingVersion,
        message: 'Missing required version field "version".',
        path: '',
        meta: { versionField: 'version' },
      },
    ]);
    expect(registry.process({ version: 1 }).ok).toBe(true);
  });

  it('falls back to assumeVersion when the version is only inherited', () => {
    const r = createRegistry({ schemas: [v1], migrations: [], latest: v1, assumeVersion: 1 });
    expect(r.process(Object.create({ version: 99 })).ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// S5 - assumeVersion is validated at build
// ---------------------------------------------------------------------------
describe('S5 – assumeVersion validation', () => {
  const v1 = defineSchema({ version: 1, validator: passThrough<unknown>() });
  const v2 = defineSchema({ version: 2, validator: passThrough<unknown>() });
  const v3 = defineSchema({ version: 3, validator: passThrough<unknown>() });
  const m12 = defineMigration({ from: 1, to: 2, up: (d: object) => ({ ...d, version: 2 }) });
  const m23 = defineMigration({ from: 2, to: 3, up: (d: object) => ({ ...d, version: 3 }) });

  it('rejects an assumeVersion that is a valid integer but not registered', () => {
    expect(() =>
      createRegistry({ schemas: [v1, v2], migrations: [m12], latest: v2, assumeVersion: 9 }),
    ).toThrowError(new InvalidRegistryError('assumeVersion 9 is not registered in "schemas".'));
  });

  it('rejects an assumeVersion registered above latest', () => {
    expect(() =>
      createRegistry({ schemas: [v1, v2, v3], migrations: [m12], latest: v2, assumeVersion: 3 }),
    ).toThrowError(
      new InvalidRegistryError('assumeVersion (3) cannot be greater than latest (2).'),
    );
  });

  it('accepts an assumeVersion below minSupportedVersion (legitimate retirement)', () => {
    const registry = createRegistry({
      schemas: [v1, v2, v3],
      migrations: [m12, m23],
      latest: v3,
      minSupportedVersion: 2,
      assumeVersion: 1,
    });
    const result = registry.process({});
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors[0]?.code).toBe(ErrorCode.UnsupportedLegacyVersion);
  });

  it('keeps accepting a registered assumeVersion <= latest', () => {
    const registry = createRegistry({
      schemas: [v1, v2],
      migrations: [m12],
      latest: v2,
      assumeVersion: 1,
    });
    const result = registry.process({});
    expect(result.ok).toBe(true);
    expect(result.ok && result.meta.detectedVersion).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// S6 - a validator failing without issues still yields an error
// ---------------------------------------------------------------------------
describe('S6 – ok:false without issues', () => {
  const emptyFailure = fromValidateFn<unknown>(() => ({
    ok: false,
    errors: [],
    warnings: [warning('KEPT')],
  }));
  const expectedIssue = {
    severity: 'error',
    code: ErrorCode.ValidationFailed,
    message: 'Validator returned ok: false without any issues.',
    path: '',
  };

  it('synthesises one issue at the source stage', () => {
    const v1 = defineSchema({ version: 1, validator: emptyFailure });
    const registry = createRegistry({ schemas: [v1], migrations: [], latest: v1 });
    const result = registry.process({ version: 1 });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors).toEqual([{ ...expectedIssue, stage: 'source' }]);
    expect(result.warnings).toEqual([{ ...warning('KEPT'), stage: 'source' }]);
  });

  it('synthesises one issue for the latest validation when source validation is skipped', () => {
    const v1 = defineSchema({ version: 1, validator: emptyFailure });
    const registry = createRegistry({
      schemas: [v1],
      migrations: [],
      latest: v1,
      strictSource: false,
    });
    const result = registry.process({ version: 1 });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors).toEqual([{ ...expectedIssue, stage: 'source' }]);
  });

  it('follows the MIGRATION_OUTPUT_INVALID error on the migrated stage', () => {
    const v1 = defineSchema({ version: 1, validator: passThrough<unknown>() });
    const v2 = defineSchema({ version: 2, validator: emptyFailure });
    const registry = createRegistry({
      schemas: [v1, v2],
      migrations: [defineMigration({ from: 1, to: 2, up: (d: object) => ({ ...d, version: 2 }) })],
      latest: v2,
    });
    const result = registry.process({ version: 1 });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.map((e) => e.code)).toEqual([
      ErrorCode.MigrationOutputInvalid,
      ErrorCode.ValidationFailed,
    ]);
    expect(result.errors[1]).toEqual({ ...expectedIssue, stage: 'migrated' });
  });

  it('leaves a failure that already carries issues untouched', () => {
    const issue: ValidationIssue = { severity: 'error', code: 'X', message: 'm', path: 'a' };
    const v1 = defineSchema({
      version: 1,
      validator: fromValidateFn<unknown>(() => ({ ok: false, errors: [issue], warnings: [] })),
    });
    const registry = createRegistry({ schemas: [v1], migrations: [], latest: v1 });
    const result = registry.process({ version: 1 });
    expect(!result.ok && result.errors).toEqual([{ ...issue, stage: 'source' }]);
  });
});

// ---------------------------------------------------------------------------
// S7 - migration hardening (registry level)
// ---------------------------------------------------------------------------
describe('S7 – registry-level migration checks', () => {
  const v1 = defineSchema({ version: 1, validator: passThrough<unknown>() });
  const v2 = defineSchema({ version: 2, validator: passThrough<unknown>() });
  const m12 = defineMigration({ from: 1, to: 2, up: (d: object) => ({ ...d, version: 2 }) });

  it('rejects a stray migration whose endpoints are not registered schema versions', () => {
    const stray = defineMigration({ from: 7, to: 9, up: (d: object) => d });
    expect(() =>
      createRegistry({ schemas: [v1, v2], migrations: [m12, stray], latest: v2 }),
    ).toThrowError(
      new InvalidRegistryError(
        'Migration from 7 to 9 refers to version 7, which is not registered in "schemas".',
      ),
    );
    const toOnly = defineMigration({ from: 2, to: 9, up: (d: object) => d });
    expect(() =>
      createRegistry({ schemas: [v1, v2], migrations: [m12, toOnly], latest: v2 }),
    ).toThrowError(
      new InvalidRegistryError(
        'Migration from 2 to 9 refers to version 9, which is not registered in "schemas".',
      ),
    );
  });

  it('rejects an invalid endpoint with InvalidRegistryError, not TypeError', () => {
    const bad = { from: 1, to: 1.5, up: (d: unknown) => d };
    let thrown: unknown;
    try {
      createRegistry({ schemas: [v1, v2], migrations: [bad], latest: v2 });
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(InvalidRegistryError);
    expect((thrown as Error).message).toBe(
      'Migration endpoints must be valid versions; got from 1 to 1.5.',
    );
  });

  it('turns a promise-returning migration into MIGRATION_FAILED and silences its rejection', async () => {
    const v2b = defineSchema({ version: 2, validator: passThrough<unknown>() });
    const registry = createRegistry({
      schemas: [v1, v2b],
      migrations: [
        defineMigration({
          from: 1,
          to: 2,
          up: () => Promise.reject(new Error('late')),
        }),
      ],
      latest: v2b,
    });
    const result = registry.process({ version: 1 });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toMatchObject({
      code: ErrorCode.MigrationFailed,
      message:
        'Migration from version 1 to 2 failed: migrations must be synchronous, but `up` returned a thenable.',
      path: '',
    });
    expect(result.errors[0]?.meta).toMatchObject({ from: 1, to: 2 });
    // Let a would-be unhandled rejection surface (vitest fails the run on it).
    await new Promise((resolve) => setTimeout(resolve, 5));
  });
});

// ---------------------------------------------------------------------------
// S2 - deprecated paths fail at build, never inside process()
// ---------------------------------------------------------------------------
describe('S2 – deprecated paths validated at build', () => {
  it('createRegistry rejects a hand-built schema carrying an invalid deprecated path', () => {
    const handBuilt = {
      version: 1,
      validator: passThrough<unknown>(),
      deprecated: [{ path: 'a[0]b', sinceVersion: 1 }],
    };
    let thrown: unknown;
    try {
      createRegistry({ schemas: [handBuilt], migrations: [], latest: handBuilt });
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(InvalidRegistryError);
    expect((thrown as Error).message).toMatch(
      /^Schema version 1 declares an invalid deprecated path: Invalid path "a\[0\]b" at position \d+: /,
    );
  });

  it('a registry built from valid schemas never throws a path error from process()', () => {
    const v1 = defineSchema({
      version: 1,
      validator: passThrough<unknown>(),
      deprecated: [{ path: 'items[*].x', sinceVersion: 1 }],
    });
    const registry = createRegistry({ schemas: [v1], migrations: [], latest: v1 });
    const result = registry.process({ version: 1, items: [{ x: 1 }] });
    expect(result.ok).toBe(true);
    expect(result.warnings.map((w) => w.path)).toEqual(['items[0].x']);
  });
});

// ---------------------------------------------------------------------------
// Independent verifier follow-ups (S7, S3, S6, S2, S12)
// ---------------------------------------------------------------------------
describe('verifier follow-ups', () => {
  const v1 = defineSchema({ version: 1, validator: passThrough<unknown>() });
  const v2 = defineSchema({ version: 2, validator: passThrough<unknown>() });

  // S7: a non-version endpoint is an InvalidRegistryError on every entry path,
  // including defineMigration (`typeof null === 'object'`).
  it.each([
    [{ from: null, to: 2 }, 'Migration endpoints must be valid versions; got from null to 2.'],
    [{ from: 1, to: null }, 'Migration endpoints must be valid versions; got from 1 to null.'],
    [{ from: {}, to: 2 }, 'Migration endpoints must be valid versions; got from {} to 2.'],
  ])('S7: endpoint %j through defineMigration is an InvalidRegistryError', (endpoints, message) => {
    const build = (): unknown =>
      createRegistry({
        schemas: [v1, v2],
        migrations: [
          defineMigration({
            ...(endpoints as unknown as { from: 1; to: 2 }),
            up: (doc: unknown) => doc,
          }),
        ],
        latest: v2,
      });
    expect(build).toThrow(InvalidRegistryError);
    // The whole message, not a substring.
    expect(build).toThrow(new InvalidRegistryError(message));
  });

  // The text of an Error thrown by `up` is the only diagnostic process()
  // exposes for a failed migration: it is returned in full.
  it('keeps the full Error text of a failed migration in meta.cause', () => {
    const message = `Cannot migrate: ${'detail '.repeat(60)}`;
    const registry = createRegistry({
      schemas: [v1, v2],
      migrations: [
        defineMigration({
          from: 1,
          to: 2,
          up: (): unknown => {
            throw new Error(message);
          },
        }),
      ],
      latest: v2,
    });
    const result = registry.process({ version: 1 });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors[0]?.code).toBe(ErrorCode.MigrationFailed);
    expect(result.errors[0]?.meta).toEqual({ from: 1, to: 2, cause: `Error: ${message}` });
  });

  const failingWith = (thrown: unknown) =>
    createRegistry({
      schemas: [v1, v2],
      migrations: [
        defineMigration({
          from: 1,
          to: 2,
          up: (): unknown => {
            throw thrown;
          },
        }),
      ],
      latest: v2,
    });

  // A generous cap: a schema library's aggregated message fits, a document
  // interpolated into the message does not make every result unbounded.
  it('caps the Error text of a failed migration at 10,000 characters', () => {
    const message = 'x'.repeat(20_000);
    const result = failingWith(new Error(message)).process({ version: 1 });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors[0]?.meta?.['cause']).toBe(`${`Error: ${message}`.slice(0, 10_000)}…`);
  });

  it('reports an Error whose message cannot be read instead of throwing', () => {
    const error = new Error('hidden');
    Object.defineProperty(error, 'message', {
      get: () => {
        throw new Error('getter boom');
      },
    });
    const result = failingWith(error).process({ version: 1 });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors[0]?.meta).toEqual({ from: 1, to: 2, cause: 'Error: <unreadable>' });
  });

  // S6 from JavaScript: a validator may omit the arrays its type promises.
  it('treats ok: false without an errors array as a failure without issues', () => {
    const loose = defineSchema({
      version: 1,
      validator: { validate: () => ({ ok: false }) as unknown as ValidationResult<unknown> },
    });
    const registry = createRegistry({ schemas: [loose], migrations: [], latest: loose });
    const result = registry.process({ version: 1 });
    expect(result).toEqual({
      ok: false,
      errors: [
        {
          severity: 'error',
          code: ErrorCode.ValidationFailed,
          message: 'Validator returned ok: false without any issues.',
          path: '',
          stage: 'source',
        },
      ],
      warnings: [],
      meta: { detectedVersion: 1, targetVersion: 1 },
    });
  });

  it('keeps the validator errors and an empty warnings list when ok: false omits warnings', () => {
    const own = { severity: 'error', code: 'OWN', message: 'own error', path: 'a' } as const;
    const loose = defineSchema({
      version: 1,
      validator: {
        validate: () => ({ ok: false, errors: [own] }) as unknown as ValidationResult<unknown>,
      },
    });
    const registry = createRegistry({ schemas: [loose], migrations: [], latest: loose });
    const result = registry.process({ version: 1 });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors).toEqual([{ ...own, stage: 'source' }]);
    expect(result.warnings).toEqual([]);
  });

  it('accepts ok: true without a warnings array', () => {
    const loose = defineSchema({
      version: 1,
      validator: {
        validate: (input: unknown) => ({ ok: true, data: input }) as ValidationResult<unknown>,
      },
    });
    const registry = createRegistry({ schemas: [loose], migrations: [], latest: loose });
    const result = registry.process({ version: 1 });
    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([]);
  });

  // S2 from JavaScript: malformed deprecation lists fail when defined.
  it('rejects a hand-built schema without a deprecated array at createRegistry', () => {
    const handBuilt = { version: 1, validator: passThrough<unknown>() } as unknown as typeof v1;
    const build = (): unknown =>
      createRegistry({ schemas: [handBuilt], migrations: [], latest: handBuilt });
    expect(build).toThrow(InvalidRegistryError);
    expect(build).toThrow('Schema version 1 must declare "deprecated" as an array.');
  });

  it.each([
    [{ path: 42, sinceVersion: 1 }, '{"path":42,"sinceVersion":1}'],
    [null, 'null'],
  ])('rejects the deprecated entry %j when the schema is defined', (entry, rendered) => {
    const define = (): unknown =>
      defineSchema({
        version: 1,
        validator: passThrough<unknown>(),
        deprecated: [entry as unknown as { path: string; sinceVersion: number }],
      });
    expect(define).toThrow(InvalidRegistryError);
    expect(define).toThrow(
      `Schema version 1 declares an invalid deprecated entry: ${rendered}; expected an object with a string "path".`,
    );
  });

  // S12: the version subclasses describe version detection and gating only.
  it('throws a plain ValidationFailedError for a validator issue that reuses a version code', () => {
    const lying = defineSchema({
      version: 1,
      validator: fromValidateFn<unknown>(() => ({
        ok: false,
        errors: [{ severity: 'error', code: ErrorCode.MissingVersion, message: 'nope', path: 'a' }],
        warnings: [],
      })),
    });
    const registry = createRegistry({ schemas: [lying], migrations: [], latest: lying });
    let thrown: unknown;
    try {
      registry.processOrThrow({ version: 1 });
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).name).toBe('ValidationFailedError');
    expect((thrown as { code: string }).code).toBe(ErrorCode.ValidationFailed);
  });
});
