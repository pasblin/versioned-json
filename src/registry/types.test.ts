import { describe, expect, expectTypeOf, it } from 'vitest';

import type { ProcessMeta, ProcessResult } from '../core/types.js';
import { defineMigration } from '../migration/migration.js';
import type { Migration } from '../migration/migration.js';
import { defineSchema } from '../schema/schema.js';
import { fromValidateFn } from '../validation/validatorAdapter.js';

import { createRegistry } from './createRegistry.js';

interface DocV1 {
  readonly version: 1;
  readonly title: string;
}
interface DocV2 {
  readonly version: 2;
  readonly title: string;
  readonly tags: readonly string[];
}

const schemaV1 = defineSchema({
  version: 1,
  validator: fromValidateFn<DocV1>((input) => ({
    ok: true,
    data: input as DocV1,
    warnings: [],
  })),
});
const schemaV2 = defineSchema({
  version: 2,
  validator: fromValidateFn<DocV2>((input) => ({
    ok: true,
    data: input as DocV2,
    warnings: [],
  })),
});

describe('S13 – defineMigration with schemas', () => {
  it('infers up/down parameter and return types from the schemas', () => {
    const migration = defineMigration({
      from: schemaV1,
      to: schemaV2,
      up: (doc) => {
        expectTypeOf(doc).toEqualTypeOf<DocV1>();
        return { ...doc, version: 2 as const, tags: [] };
      },
      down: (doc) => {
        expectTypeOf(doc).toEqualTypeOf<DocV2>();
        return { version: 1 as const, title: doc.title };
      },
    });
    expectTypeOf(migration).toEqualTypeOf<Migration<1, 2, DocV1, DocV2>>();
    expect(migration.from).toBe(1);
    expect(migration.to).toBe(2);
    expect(Object.isFrozen(migration)).toBe(true);
    expect(migration.up({ version: 1, title: 't' })).toEqual({ version: 2, title: 't', tags: [] });
    expect(migration.down?.({ version: 2, title: 't', tags: [] })).toEqual({
      version: 1,
      title: 't',
    });
  });

  it('rejects an `up` whose return type does not match the target schema', () => {
    defineMigration({
      from: schemaV1,
      to: schemaV2,
      // @ts-expect-error `tags` is missing from the result
      up: (doc) => ({ ...doc, version: 2 as const }),
    });
  });

  it('keeps the explicit `{ from: 1, to: 2, up }` form working', () => {
    const migration = defineMigration({
      from: 1,
      to: 2,
      up: (doc: DocV1): DocV2 => ({ ...doc, version: 2, tags: [] }),
    });
    expectTypeOf(migration).toEqualTypeOf<Migration<1, 2, DocV1, DocV2>>();
    expect(migration.from).toBe(1);
    expect(migration.to).toBe(2);
    expect(migration.down).toBeUndefined();
  });

  it('a schema-based migration plugs into createRegistry', () => {
    const registry = createRegistry({
      schemas: [schemaV1, schemaV2],
      migrations: [
        defineMigration({
          from: schemaV1,
          to: schemaV2,
          up: (doc) => ({ ...doc, version: 2 as const, tags: [] }),
        }),
      ],
      latest: schemaV2,
    });
    const result = registry.process({ version: 1, title: 't' });
    expect(result.ok && result.data).toEqual({ version: 2, title: 't', tags: [] });
  });
});

describe('S13 – ProcessMeta.detectedVersion is typed by the registry', () => {
  const registry = createRegistry({
    schemas: [schemaV1, schemaV2],
    migrations: [
      defineMigration({
        from: schemaV1,
        to: schemaV2,
        up: (doc) => ({ ...doc, version: 2 as const, tags: [] }),
      }),
    ],
    latest: schemaV2,
  });

  it('narrows detectedVersion / targetVersion to the registered versions', () => {
    const result = registry.process({ version: 1, title: 't' });
    expectTypeOf(result).toEqualTypeOf<ProcessResult<DocV2, 1 | 2>>();
    if (result.ok) {
      expectTypeOf(result.meta.detectedVersion).toEqualTypeOf<1 | 2>();
      expectTypeOf(result.meta.targetVersion).toEqualTypeOf<1 | 2>();
    } else {
      expectTypeOf(result.meta.detectedVersion).toEqualTypeOf<1 | 2 | undefined>();
    }
    expectTypeOf(registry.latest).toEqualTypeOf<1 | 2>();
  });

  it('keeps the default ProcessMeta wide for callers that do not care', () => {
    expectTypeOf<ProcessMeta>().toHaveProperty('detectedVersion').toEqualTypeOf<number | string>();
    const wide: ProcessResult<DocV2> = registry.process({ version: 2 });
    expect(wide.ok).toBe(true);
  });
});
