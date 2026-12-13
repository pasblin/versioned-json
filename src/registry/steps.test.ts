import { describe, expect, it } from 'vitest';

import { ErrorCode, InvalidRegistryError } from '../core/errors.js';
import { defineSchema } from '../schema/schema.js';
import { fromValidateFn } from '../validation/validatorAdapter.js';

import { buildPlan, detectVersion, failure, gateVersion } from './createRegistry.js';

const validator = fromValidateFn<unknown>((input) => ({ ok: true, data: input, warnings: [] }));
const v1 = defineSchema({ version: 1, validator });
const v2 = defineSchema({ version: 2, validator });
const m12 = { from: 1, to: 2, up: (d: unknown) => d };

const plan = (extra: { assumeVersion?: number; minSupportedVersion?: number } = {}) =>
  buildPlan({ schemas: [v1, v2], migrations: [m12], latest: v2, ...extra });

describe('registry step functions', () => {
  it('buildPlan derives defaults and indexes schemas', () => {
    const p = plan();
    expect(p.latestVersion).toBe(2);
    expect(p.minSupportedVersion).toBe(1);
    expect(p.versionField).toBe('version');
    expect(p.strictSource).toBe(true);
    expect([...p.schemaByVersion.keys()]).toEqual([1, 2]);
  });

  it('buildPlan rejects duplicate migrations through the shared from-index', () => {
    expect(() =>
      buildPlan({ schemas: [v1, v2], migrations: [m12, { ...m12 }], latest: v2 }),
    ).toThrow(InvalidRegistryError);
  });

  it('failure builds the ProcessErr shape verbatim', () => {
    const errors = [{ severity: 'error' as const, code: 'X', message: 'm', path: '' }];
    const warnings = [{ severity: 'warning' as const, code: 'W', message: 'w', path: '' }];
    expect(failure(errors, warnings, { detectedVersion: 1 })).toEqual({
      ok: false,
      errors,
      warnings,
      meta: { detectedVersion: 1 },
    });
  });

  it('detectVersion reads the field, then falls back to assumeVersion', () => {
    expect(detectVersion(plan(), { version: 2 })).toEqual({ ok: true, version: 2 });
    expect(detectVersion(plan({ assumeVersion: 1 }), {})).toEqual({ ok: true, version: 1 });
    const missing = detectVersion(plan(), {});
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.issue.code).toBe(ErrorCode.MissingVersion);
  });

  it('gateVersion rejects future and retired versions', () => {
    const p = plan({ minSupportedVersion: 2 });
    expect(gateVersion(p, 2)).toEqual({ ok: true });
    const retired = gateVersion(p, 1);
    expect(!retired.ok && retired.issue.code).toBe(ErrorCode.UnsupportedLegacyVersion);
    const future = gateVersion(p, 3);
    expect(!future.ok && future.issue.code).toBe(ErrorCode.FutureVersion);
  });
});
