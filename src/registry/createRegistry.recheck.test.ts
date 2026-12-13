import { describe, expect, it } from 'vitest';

import { InvalidRegistryError } from '../core/errors.js';
import { defineMigration } from '../migration/migration.js';
import { defineSchema } from '../schema/schema.js';
import { fromValidateFn } from '../validation/validatorAdapter.js';

import { createRegistry } from './createRegistry.js';

const passThrough = fromValidateFn<unknown>((input) => ({ ok: true, data: input, warnings: [] }));
const v0 = defineSchema({ version: 0, validator: passThrough });
const v1 = defineSchema({ version: 1, validator: passThrough });
const v2 = defineSchema({ version: 2, validator: passThrough });

describe('verifier recheck: migration endpoints and meta.cause', () => {
  // S7: the whole message, not a substring, and never a TypeError.
  it.each([
    [{ from: null, to: 2 }, 'Migration endpoints must be valid versions; got from null to 2.'],
    [{ from: 1, to: null }, 'Migration endpoints must be valid versions; got from 1 to null.'],
  ])('S7: endpoint %j fails with the exact InvalidRegistryError message', (endpoints, message) => {
    let thrown: unknown;
    try {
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
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(InvalidRegistryError);
    expect((thrown as Error).message).toBe(message);
  });

  // S13: a schema endpoint is read by its version, the falsy version 0 included.
  it('S13: schema endpoints with version 0 resolve to 0 and 1 and migrate', () => {
    const migration = defineMigration({ from: v0, to: v1, up: () => ({ version: 1 }) });
    expect([migration.from, migration.to]).toEqual([0, 1]);

    const registry = createRegistry({ schemas: [v0, v1], migrations: [migration], latest: v1 });
    const result = registry.process({ version: 0 });
    expect(result.ok && result.data).toEqual({ version: 1 });
    expect(result.meta.appliedMigrations).toEqual([{ from: 0, to: 1 }]);
  });

  // S3: only Error text is kept whole; any other thrown value stays capped.
  it('S3: a long non-Error thrown by a migration keeps a capped meta.cause', () => {
    const registry = createRegistry({
      schemas: [v1, v2],
      migrations: [
        defineMigration({
          from: 1,
          to: 2,
          up: (): unknown => {
            // eslint-disable-next-line @typescript-eslint/only-throw-error
            throw 'q'.repeat(100_000);
          },
        }),
      ],
      latest: v2,
    });
    const result = registry.process({ version: 1 });
    const cause = !result.ok && result.errors[0]?.meta?.['cause'];
    expect(typeof cause).toBe('string');
    expect((cause as string).length).toBe(201);
  });
});
