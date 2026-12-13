import { describe, expect, it } from 'vitest';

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
  VersionedJsonError,
} from './errors.js';

describe('core/errors', () => {
  it('every subclass exposes a stable code and a useful message', () => {
    const cases: { error: VersionedJsonError; code: string; messageContains: string }[] = [
      {
        error: new MissingVersionError('version'),
        code: ErrorCode.MissingVersion,
        messageContains: '"version"',
      },
      {
        error: new UnknownVersionError(7),
        code: ErrorCode.UnknownVersion,
        messageContains: '7',
      },
      {
        error: new FutureVersionError(99, 4),
        code: ErrorCode.FutureVersion,
        messageContains: '99',
      },
      {
        error: new UnsupportedLegacyVersionError(1, 3),
        code: ErrorCode.UnsupportedLegacyVersion,
        messageContains: 'retired',
      },
      {
        error: new MigrationGapError(2, 3),
        code: ErrorCode.MigrationGap,
        messageContains: 'Missing migration from version 2 to 3',
      },
      {
        error: new MigrationFailedError(1, 2),
        code: ErrorCode.MigrationFailed,
        messageContains: 'threw',
      },
      {
        error: new ValidationFailedError([]),
        code: ErrorCode.ValidationFailed,
        messageContains: '0 error',
      },
      {
        error: new InvalidRegistryError('boom'),
        code: ErrorCode.InvalidRegistry,
        messageContains: 'boom',
      },
    ];

    for (const { error, code, messageContains } of cases) {
      expect(error).toBeInstanceOf(VersionedJsonError);
      expect(error).toBeInstanceOf(Error);
      expect(error.code).toBe(code);
      expect(error.message).toContain(messageContains);
      expect(error.name).not.toBe('Error');
    }
  });

  it('preserves the original cause when provided', () => {
    const root = new TypeError('underlying');
    const err = new MigrationFailedError(1, 2, { cause: root });
    expect(err.cause).toBe(root);
  });

  it('keeps the prototype chain so instanceof works after rethrow', () => {
    try {
      throw new UnknownVersionError(42);
    } catch (e) {
      expect(e).toBeInstanceOf(UnknownVersionError);
      expect(e).toBeInstanceOf(VersionedJsonError);
    }
  });

  it('exposes the offending version on version-related errors', () => {
    expect(new UnknownVersionError(5).detectedVersion).toBe(5);
    expect(new FutureVersionError(9, 4).latestVersion).toBe(4);
    expect(new UnsupportedLegacyVersionError(1, 3).minSupportedVersion).toBe(3);
    expect(new MigrationGapError(2, 3).missingTo).toBe(3);
  });

  it('ValidationFailedError carries errors, warnings and meta, and names the first issue', () => {
    const issues = [
      { severity: 'error' as const, code: 'ZOD_invalid_type', message: 'bad year', path: 'year' },
      { severity: 'error' as const, code: 'OTHER', message: 'other', path: '' },
    ];
    const warnings = [{ severity: 'warning' as const, code: 'W', message: 'w', path: '' }];
    const err = new ValidationFailedError(issues, { warnings, meta: { detectedVersion: 1 } });
    expect(err.issues).toBe(issues);
    expect(err.errors).toBe(issues);
    expect(err.warnings).toBe(warnings);
    expect(err.meta).toEqual({ detectedVersion: 1 });
    expect(err.code).toBe(ErrorCode.ValidationFailed);
    expect(err.message).toBe('Validation produced 2 error(s); first: [ZOD_invalid_type] bad year');
  });

  it('ValidationFailedError defaults warnings and meta to empty', () => {
    const err = new ValidationFailedError([]);
    expect(err.warnings).toEqual([]);
    expect(err.meta).toEqual({});
    expect(err.message).toBe('Validation produced 0 error(s).');
  });

  it('the four version errors are ValidationFailedErrors and keep their direct-construction shape', () => {
    const cases: VersionedJsonError[] = [
      new MissingVersionError('version'),
      new UnknownVersionError(7),
      new FutureVersionError(9, 4),
      new UnsupportedLegacyVersionError(1, 3),
    ];
    for (const error of cases) {
      expect(error).toBeInstanceOf(ValidationFailedError);
      expect(error).toBeInstanceOf(VersionedJsonError);
    }
    const missing = new MissingVersionError('version');
    expect(missing.message).toBe('Document does not contain the required version field "version".');
    expect(missing.versionField).toBe('version');
    expect(missing.issues).toEqual([
      {
        severity: 'error',
        code: ErrorCode.MissingVersion,
        message: 'Document does not contain the required version field "version".',
        path: '',
      },
    ]);
  });

  it('the version errors accept the issues of a failed run', () => {
    const issue = {
      severity: 'error' as const,
      code: ErrorCode.FutureVersion,
      message: 'Detected version 9 is newer than the latest supported version 4.',
      path: '',
    };
    const err = new FutureVersionError(9, 4, { issues: [issue], meta: { detectedVersion: 9 } });
    expect(err.errors).toEqual([issue]);
    expect(err.meta).toEqual({ detectedVersion: 9 });
    expect(err.message).toBe(
      `Validation produced 1 error(s); first: [FUTURE_VERSION] ${issue.message}`,
    );
    expect(err.latestVersion).toBe(4);
  });
});
