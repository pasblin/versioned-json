import { describe, expect, it } from 'vitest';

import { InvalidRegistryError } from '../core/errors.js';
import { fromValidateFn } from '../validation/validatorAdapter.js';

import { DEPRECATED_FIELD_CODE } from './deprecation.js';
import { parseDeprecatedField } from './deprecationWalker.js';
import { parsePath } from './path.js';
import { defineSchema } from './schema.js';

describe('defineSchema', () => {
  const passingValidator = fromValidateFn<{ foo: number }>((input) => ({
    ok: true,
    data: input as { foo: number },
    warnings: [],
  }));

  it('defaults deprecated to an empty array', () => {
    const schema = defineSchema({ version: 1, validator: passingValidator });
    expect(schema.deprecated).toEqual([]);
  });

  it('freezes the schema and the deprecated list', () => {
    const schema = defineSchema({
      version: 2,
      validator: passingValidator,
      deprecated: [{ path: 'foo', sinceVersion: 2 }],
    });

    expect(Object.isFrozen(schema)).toBe(true);
    expect(Object.isFrozen(schema.deprecated)).toBe(true);
    // The frozen array is a defensive copy, so mutations on the caller's
    // original array don't leak into the schema.
    expect(() => {
      (schema.deprecated as unknown as { push: (x: unknown) => void }).push({});
    }).toThrow();
  });

  it('takes a defensive copy of the deprecated input', () => {
    const input = [{ path: 'foo', sinceVersion: 2 } as const];
    const schema = defineSchema({
      version: 2,
      validator: passingValidator,
      deprecated: input,
    });
    // Mutating the caller's array does not affect the schema.
    (input as unknown as { length: number }).length = 0;
    expect(schema.deprecated).toHaveLength(1);
  });

  it('deep-freezes each deprecation descriptor and detaches it from the caller object', () => {
    const original = { path: 'foo', sinceVersion: 2, reason: 'old' };
    const schema = defineSchema({
      version: 2,
      validator: passingValidator,
      deprecated: [original],
    });
    const [descriptor] = schema.deprecated;

    expect(descriptor).toEqual({ path: 'foo', sinceVersion: 2, reason: 'old' });
    expect(descriptor).not.toBe(original);
    expect(Object.isFrozen(descriptor)).toBe(true);

    // Mutating the caller's object afterwards cannot change what the walker
    // (which caches parsed paths per descriptor) will see.
    original.path = 'bar';
    expect(schema.deprecated[0]?.path).toBe('foo');
    expect(() => {
      (descriptor as { path: string }).path = 'baz';
    }).toThrow();
  });

  it('keeps DEPRECATED_FIELD_CODE as a stable string constant', () => {
    expect(DEPRECATED_FIELD_CODE).toBe('DEPRECATED_FIELD');
  });

  it('parses every deprecated path eagerly and throws InvalidRegistryError with the path error', () => {
    let reason = '';
    try {
      parsePath('a[0]b');
    } catch (e) {
      reason = (e as Error).message;
    }
    expect(reason).not.toBe('');

    let thrown: unknown;
    try {
      defineSchema({
        version: 3,
        validator: passingValidator,
        deprecated: [
          { path: 'ok.path', sinceVersion: 3 },
          { path: 'a[0]b', sinceVersion: 3 },
        ],
      });
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(InvalidRegistryError);
    expect((thrown as Error).message).toBe(
      `Schema version 3 declares an invalid deprecated path: ${reason}`,
    );
    expect((thrown as Error).cause).toBeInstanceOf(Error);
  });

  it('rejects other invalid grammar at definition time (bare star, padded key)', () => {
    for (const path of ['*', 'a.*.b', ' items', 'items[*]. name', '']) {
      expect(() =>
        defineSchema({
          version: 1,
          validator: passingValidator,
          deprecated: [{ path, sinceVersion: 1 }],
        }),
      ).toThrow(InvalidRegistryError);
    }
  });

  it('keeps accepting valid paths, including quoted keys and wildcards', () => {
    const schema = defineSchema({
      version: 1,
      validator: passingValidator,
      deprecated: [
        { path: 'items[*].sub.flag', sinceVersion: 1 },
        { path: '["a.b"].c', sinceVersion: 1 },
      ],
    });
    expect(schema.deprecated).toHaveLength(2);
  });

  it('hands the walker the segments parsed at definition time', () => {
    const schema = defineSchema({
      version: 1,
      validator: passingValidator,
      deprecated: [{ path: 'a.b', sinceVersion: 1 }],
    });
    const [field] = schema.deprecated;
    if (field === undefined) throw new Error('missing descriptor');
    const first = parseDeprecatedField(field);
    expect(first).toEqual([
      { kind: 'key', name: 'a' },
      { kind: 'key', name: 'b' },
    ]);
    expect(parseDeprecatedField(field)).toBe(first);
  });
});
