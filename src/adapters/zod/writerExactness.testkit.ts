import { describe, expect, it } from 'vitest';
import type { ZodType } from 'zod';

import {
  assertWriterExact,
  collectUndeclaredPaths,
  UnsupportedSchemaError,
  WriterExactnessError,
} from './writerExactness.js';

// Shared suites for the writer-exactness tests. They live here, not in a
// `*.test.ts` file, so the zod 3.25-only `zod/v4` dialect can run from
// `*.zod3v4.test.ts` files that the zod 3 floor CI job excludes (a 3.20
// install has no `zod3/v4` subpath, so those files cannot even load there).

/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return */

export interface Dialect {
  readonly name: string;
  readonly z: any;
  /** Loose object: unknown keys tolerated by validation. */
  readonly loose: (shape: any) => ZodType;
}

/** Behavioural suites run once per dialect. */
export const defineDialectSuites = (dialects: readonly Dialect[]): void => {
  describe.each(dialects)('collectUndeclaredPaths ($name)', ({ z, loose }) => {
    const asZ = (schema: any): ZodType => schema as ZodType;

    it('returns [] for an exact writer', () => {
      const schema = asZ(z.object({ title: z.string(), tags: z.array(z.string()) }));
      expect(collectUndeclaredPaths(schema, { title: 't', tags: ['a'] })).toEqual([]);
    });

    it('reports a flat undeclared key', () => {
      const schema = asZ(z.object({ title: z.string() }));
      expect(collectUndeclaredPaths(schema, { title: 't', extra: 1 })).toEqual(['extra']);
    });

    it('reports nested undeclared keys through arrays with indexed paths', () => {
      const schema = asZ(
        z.object({
          pages: z.array(z.object({ documents: z.array(z.object({ id: z.number() })) })),
        }),
      );
      const value = {
        pages: [{ documents: [{ id: 1 }, { id: 2, newField: 'x' }] }],
      };
      expect(collectUndeclaredPaths(schema, value)).toEqual(['pages[0].documents[1].newField']);
    });

    it('reports undeclared keys on loose objects too — tolerance is not declaration', () => {
      const schema = loose({ title: z.string() });
      expect(collectUndeclaredPaths(schema, { title: 't', extra: 1 })).toEqual(['extra']);
    });

    it('treats a substantive catchall as declaring the keys it matches, and recurses into it', () => {
      const schema = asZ(z.object({ id: z.number() }).catchall(z.object({ inner: z.string() })));
      expect(collectUndeclaredPaths(schema, { id: 1, other: { inner: 's' } })).toEqual([]);
      expect(collectUndeclaredPaths(schema, { id: 1, other: { inner: 's', bad: 1 } })).toEqual([
        'other.bad',
      ]);
    });

    it('produces no findings under z.unknown() / z.any() subtrees', () => {
      const schema = asZ(z.object({ blob: z.unknown(), anything: z.any() }));
      const value = { blob: { free: 1 }, anything: { form: 2 } };
      expect(collectUndeclaredPaths(schema, value)).toEqual([]);
    });

    it('treats record keys as declared and recurses into the value schema', () => {
      const schema = asZ(z.object({ byId: z.record(z.string(), z.object({ n: z.number() })) }));
      const value = { byId: { a: { n: 1 }, b: { n: 2, extra: 3 } } };
      expect(collectUndeclaredPaths(schema, value)).toEqual(['byId.b.extra']);
    });

    it('unwraps optional/nullable/default/readonly/catch down to the carrier schema', () => {
      const inner = z.object({ x: z.number() });
      // `.readonly()` only exists from zod 3.22; on the zod 3.20 floor that one
      // wrapper is left out and the others are still pinned.
      const hasReadonly = typeof inner.readonly === 'function';
      const shape: Record<string, unknown> = {
        a: inner.optional(),
        b: inner.nullable(),
        c: inner.default({ x: 0 }),
        e: inner.catch({ x: 0 }),
      };
      const value: Record<string, unknown> = {
        a: { x: 1, rogueA: 1 },
        b: { x: 1, rogueB: 1 },
        c: { x: 1, rogueC: 1 },
        e: { x: 1, rogueE: 1 },
      };
      const expected = ['a.rogueA', 'b.rogueB', 'c.rogueC', 'e.rogueE'];
      if (hasReadonly) {
        shape['d'] = inner.readonly();
        value['d'] = { x: 1, rogueD: 1 };
        expected.push('d.rogueD');
      }
      const schema = asZ(z.object(shape));
      expect(collectUndeclaredPaths(schema, value)).toEqual(expected);
    });

    it('matches discriminated-union variants by tag and recurses inside the variant', () => {
      const schema = asZ(
        z.discriminatedUnion('kind', [
          z.object({ kind: z.literal('a'), a: z.string() }),
          z.object({ kind: z.literal('b'), b: z.number() }),
        ]),
      );
      expect(collectUndeclaredPaths(schema, { kind: 'a', a: 's', rogue: 1 })).toEqual(['rogue']);
      expect(collectUndeclaredPaths(schema, { kind: 'b', b: 2 })).toEqual([]);
    });

    it('stays silent on an unmatched discriminated-union tag — validation owns that failure', () => {
      const schema = asZ(
        z.discriminatedUnion('kind', [z.object({ kind: z.literal('a'), a: z.string() })]),
      );
      expect(collectUndeclaredPaths(schema, { kind: 'zzz', whatever: 1 })).toEqual([]);
    });

    it('skips undefined-valued keys — JSON.stringify never writes them', () => {
      const schema = asZ(z.object({ title: z.string() }));
      expect(collectUndeclaredPaths(schema, { title: 't', ghost: undefined })).toEqual([]);
    });

    it('reports keys shadowing Object.prototype members instead of resolving them', () => {
      const schema = asZ(z.object({ title: z.string() }));
      const value: unknown = JSON.parse('{"title":"t","constructor":1,"toString":2,"__proto__":3}');
      const paths = collectUndeclaredPaths(schema, value);
      expect(paths).toEqual(expect.arrayContaining(['constructor', 'toString', '__proto__']));
      expect(paths).toHaveLength(3);
    });

    it('produces no findings when the value does not structurally match the schema', () => {
      // The walker only answers "any undeclared keys?", never "is it valid?".
      const schema = asZ(z.object({ title: z.string() }));
      expect(collectUndeclaredPaths(schema, 'not an object')).toEqual([]);
      expect(collectUndeclaredPaths(schema, null)).toEqual([]);
      expect(collectUndeclaredPaths(schema, [{ title: 't' }])).toEqual([]);
    });
  });

  describe.each(dialects)('assertWriterExact ($name)', ({ z }) => {
    const schema = z.object({ title: z.string() }) as ZodType;

    it('throws WriterExactnessError with context and paths when the writer is not exact', () => {
      let caught: unknown;
      try {
        assertWriterExact(schema, { title: 't', extra: 1 }, 'export to disk');
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(WriterExactnessError);
      const error = caught as WriterExactnessError;
      expect(error.context).toBe('export to disk');
      expect(error.paths).toEqual(['extra']);
      expect(error.message).toContain('export to disk');
      expect(error.message).toContain('extra');
    });

    it('does not throw for an exact writer', () => {
      expect(() => assertWriterExact(schema, { title: 't' }, 'export')).not.toThrow();
    });

    it('is a no-op when devMode is false', () => {
      expect(() =>
        assertWriterExact(schema, { title: 't', extra: 1 }, 'export', false),
      ).not.toThrow();
    });
  });

  describe.each(dialects)('opaque schemas ($name)', ({ z }) => {
    it('keeps nested opaque nodes silent (tuples are never introspected)', () => {
      const schema = z.object({ pair: z.tuple([z.object({ id: z.number() })]) }) as ZodType;
      expect(collectUndeclaredPaths(schema, { pair: [{ id: 1, rogue: 1 }] })).toEqual([]);
    });

    it('signals a root that cannot be introspected instead of returning []', () => {
      const tuple = z.tuple([z.string()]) as ZodType;
      expect(() => collectUndeclaredPaths(tuple, ['x'])).toThrow(UnsupportedSchemaError);
      const transformed = z.object({ id: z.number() }).transform((o: unknown) => o) as ZodType;
      expect(() => collectUndeclaredPaths(transformed, { id: 1, rogue: 1 })).toThrow(
        UnsupportedSchemaError,
      );
    });

    it('signals a root with no zod internals at all', () => {
      const notZod = { safeParse: () => ({ success: true, data: 1 }) } as unknown as ZodType;
      expect(() => collectUndeclaredPaths(notZod, {})).toThrow(UnsupportedSchemaError);
      expect(() => collectUndeclaredPaths(notZod, {})).toThrow(/no zod internals/);
    });

    it('assertWriterExact signals the same error when enabled, and stays a no-op when disabled', () => {
      const tuple = z.tuple([z.string()]) as ZodType;
      expect(() => assertWriterExact(tuple, ['x'], 'ctx')).toThrow(UnsupportedSchemaError);
      expect(() => assertWriterExact(tuple, ['x'], 'ctx', false)).not.toThrow();
    });

    it('does not signal a primitive root', () => {
      expect(collectUndeclaredPaths(z.string() as ZodType, 'x')).toEqual([]);
    });
  });

  describe.each(dialects)('path rendering ($name)', ({ z }) => {
    it('quotes ambiguous keys with the shared formatter', () => {
      const schema = z.object({ ok: z.string() }) as ZodType;
      expect(collectUndeclaredPaths(schema, { ok: 'x', 'a.b': 1, '': 2, '*': 3 })).toEqual([
        '["a.b"]',
        '[""]',
        '["*"]',
      ]);
    });
  });
};

// ---------------------------------------------------------------------------
// Constructs the walker must see through. Each one is exercised at the root,
// inside a nested field and inside an array element.
// ---------------------------------------------------------------------------

export interface Construct {
  readonly name: string;
  /** Builds a schema whose carrier is `z.object({ id: number })`. */
  readonly build: (z: any) => ZodType;
}

export const expectSeenThrough = (z: any, build: (z: any) => ZodType): void => {
  const target = build(z);
  expect(collectUndeclaredPaths(target, { id: 1, rogue: 1 })).toEqual(['rogue']);
  expect(collectUndeclaredPaths(target, { id: 1 })).toEqual([]);

  const nested = z.object({ inner: build(z) }) as ZodType;
  expect(collectUndeclaredPaths(nested, { inner: { id: 1, rogue: 1 } })).toEqual(['inner.rogue']);

  const inArray = z.object({ items: z.array(build(z)) }) as ZodType;
  expect(collectUndeclaredPaths(inArray, { items: [{ id: 1 }, { id: 2, rogue: 1 }] })).toEqual([
    'items[1].rogue',
  ]);
};

export const item = (z: any): any => z.object({ id: z.number() });

/** zod 4 style constructs, run against every zod 4-shaped flavour. */
export const defineV4Constructs = (flavours: readonly { name: string; z: unknown }[]): void => {
  describe.each(flavours)('constructs seen through ($name)', ({ z: zRaw }) => {
    const z = zRaw as any;
    const constructs: readonly Construct[] = [
      { name: '.refine()', build: (zz) => item(zz).refine(() => true) },
      { name: '.brand()', build: (zz) => item(zz).brand('Item') },
      { name: 'z.lazy()', build: (zz) => zz.lazy(() => item(zz)) },
      { name: 'nonoptional', build: (zz) => item(zz).optional().nonoptional() },
      { name: 'prefault', build: (zz) => item(zz).prefault({ id: 0 }) },
      {
        name: 'nested discriminated union',
        build: (zz) =>
          zz.discriminatedUnion('kind', [
            zz.discriminatedUnion('kind', [
              zz.object({ kind: zz.literal('a'), id: zz.number() }),
              zz.object({ kind: zz.literal('b'), id: zz.number() }),
            ]),
            zz.object({ kind: zz.literal('c'), id: zz.number() }),
          ]),
      },
    ];
    it.each(constructs)('$name', ({ name, build }) => {
      if (name === 'nested discriminated union') {
        const target = build(z);
        expect(collectUndeclaredPaths(target, { kind: 'b', id: 1, rogue: 1 })).toEqual(['rogue']);
        expect(collectUndeclaredPaths(target, { kind: 'c', id: 1, rogue: 1 })).toEqual(['rogue']);
        expect(collectUndeclaredPaths(target, { kind: 'a', id: 1 })).toEqual([]);
        const inArray = z.object({ items: z.array(build(z)) }) as ZodType;
        expect(
          collectUndeclaredPaths(inArray, {
            items: [
              { kind: 'a', id: 1 },
              { kind: 'b', id: 2, rogue: 1 },
            ],
          }),
        ).toEqual(['items[1].rogue']);
        return;
      }
      expectSeenThrough(z, build);
    });
  });
};
