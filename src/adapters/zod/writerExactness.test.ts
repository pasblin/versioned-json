import { describe, expect, it } from 'vitest';
import type { ZodType } from 'zod';
import { z as z4 } from 'zod';
import * as zm from 'zod/mini';
import { z as z3 } from 'zod3';
import { z as z3v4 } from 'zod3/v4';

import {
  assertWriterExact,
  collectUndeclaredPaths,
  UnsupportedSchemaError,
  WriterExactnessError,
} from './writerExactness.js';

// ---------------------------------------------------------------------------
// The same behavioural suite runs against both supported zod majors. Each
// dialect exposes the few API points whose spelling differs between them.
// ---------------------------------------------------------------------------

/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return */

interface Dialect {
  readonly name: string;
  readonly z: any;
  /** Loose object: unknown keys tolerated by validation. */
  readonly loose: (shape: any) => ZodType;
}

const dialects: readonly Dialect[] = [
  { name: 'zod 4', z: z4, loose: (shape) => (z4 as any).looseObject(shape) },
  { name: 'zod 3', z: z3, loose: (shape) => (z3 as any).object(shape).passthrough() },
  { name: 'zod 3.25 zod/v4', z: z3v4, loose: (shape) => (z3v4 as any).looseObject(shape) },
];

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
    const schema = asZ(
      z.object({
        a: inner.optional(),
        b: inner.nullable(),
        c: inner.default({ x: 0 }),
        d: inner.readonly(),
        e: inner.catch({ x: 0 }),
      }),
    );
    const value = {
      a: { x: 1, rogueA: 1 },
      b: { x: 1, rogueB: 1 },
      c: { x: 1, rogueC: 1 },
      d: { x: 1, rogueD: 1 },
      e: { x: 1, rogueE: 1 },
    };
    expect(collectUndeclaredPaths(schema, value)).toEqual([
      'a.rogueA',
      'b.rogueB',
      'c.rogueC',
      'd.rogueD',
      'e.rogueE',
    ]);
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

// ---------------------------------------------------------------------------
// Constructs the walker must see through. Each one is exercised at the root,
// inside a nested field and inside an array element.
// ---------------------------------------------------------------------------

interface Construct {
  readonly name: string;
  /** Builds a schema whose carrier is `z.object({ id: number })`. */
  readonly build: (z: any) => ZodType;
}

const expectSeenThrough = (z: any, build: (z: any) => ZodType): void => {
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

const item = (z: any): any => z.object({ id: z.number() });

describe('constructs seen through (zod 3)', () => {
  const constructs: readonly Construct[] = [
    { name: '.refine()', build: (z) => item(z).refine(() => true) },
    { name: '.superRefine()', build: (z) => item(z).superRefine(() => undefined) },
    { name: '.brand()', build: (z) => item(z).brand('Item') },
    { name: 'z.lazy()', build: (z) => z.lazy(() => item(z)) },
    {
      name: 'refine inside brand inside optional',
      build: (z) =>
        item(z)
          .refine(() => true)
          .brand('I')
          .optional(),
    },
  ];
  it.each(constructs)('$name', ({ build }) => {
    expectSeenThrough(z3, build);
  });
});

describe.each([
  { name: 'zod 4', z: z4 },
  { name: 'zod 3.25 zod/v4', z: z3v4 },
])('constructs seen through ($name)', ({ z: zRaw }) => {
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

describe('zod/mini schemas (introspected through _zod.def)', () => {
  const m = zm as any;
  const mini = { ...m, object: m.object, array: m.array };
  const constructs: readonly Construct[] = [
    { name: 'object', build: (z) => item(z) },
    { name: 'optional', build: (z) => z.optional(item(z)) },
    { name: 'nullable', build: (z) => z.nullable(item(z)) },
    { name: 'default', build: (z) => z._default(item(z), { id: 0 }) },
    { name: 'prefault', build: (z) => z.prefault(item(z), { id: 0 }) },
    { name: 'nonoptional', build: (z) => z.nonoptional(z.optional(item(z))) },
    { name: 'lazy', build: (z) => z.lazy(() => item(z)) },
  ];
  it.each(constructs)('$name', ({ build }) => {
    expectSeenThrough(mini, build);
  });

  it('treats looseObject as undeclared keys and recurses through records and unions', () => {
    const schema = m.object({
      loose: m.looseObject({ id: m.number() }),
      byId: m.record(m.string(), item(m)),
      v: m.discriminatedUnion('kind', [m.object({ kind: m.literal('a'), id: m.number() })]),
    }) as ZodType;
    const value = {
      loose: { id: 1, rogueLoose: 1 },
      byId: { x: { id: 1, rogueRecord: 1 } },
      v: { kind: 'a', id: 1, rogueUnion: 1 },
    };
    expect(collectUndeclaredPaths(schema, value)).toEqual([
      'loose.rogueLoose',
      'byId.x.rogueRecord',
      'v.rogueUnion',
    ]);
  });
});

describe.each([
  { name: 'zod 3', z: z3 },
  { name: 'zod 4', z: z4 },
])('recursive z.lazy schemas ($name)', ({ z }) => {
  const zz = z as any;
  const makeTree = (): ZodType => {
    const node: any = zz.object({
      name: zz.string(),
      children: zz.array(zz.lazy(() => node)),
    });
    return node as ZodType;
  };

  it('walks every level of a recursive tree', () => {
    const tree = {
      name: 'root',
      children: [{ name: 'a', children: [{ name: 'b', children: [], rogue: 1 }] }],
    };
    expect(collectUndeclaredPaths(makeTree(), tree)).toEqual(['children[0].children[0].rogue']);
  });

  it('terminates on a circular value', () => {
    const cyc: Record<string, unknown> = { name: 'loop', children: [] };
    (cyc['children'] as unknown[]).push(cyc);
    cyc['rogue'] = 1;
    // The recursive lazy is entered once more through children[0]; the
    // second re-entry with the same value is the cycle and stops.
    expect(collectUndeclaredPaths(makeTree(), cyc)).toEqual(['children[0].rogue', 'rogue']);
  });

  it('terminates on a lazy that resolves to itself', () => {
    const self: any = zz.lazy(() => self);
    expect(collectUndeclaredPaths(self as ZodType, { a: 1 })).toEqual([]);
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
