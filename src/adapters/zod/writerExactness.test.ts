import { describe, expect, it } from 'vitest';
import type { ZodType } from 'zod';
import { z as z4 } from 'zod';
import * as zm from 'zod/mini';
import { z as z3 } from 'zod3';

import {
  type Construct,
  defineDialectSuites,
  defineV4Constructs,
  type Dialect,
  expectSeenThrough,
  item,
} from './writerExactness.testkit.js';
import { collectUndeclaredPaths } from './writerExactness.js';

// ---------------------------------------------------------------------------
// The same behavioural suite runs against every supported zod flavour. This
// file covers zod 4 and zod 3 (down to the 3.20 floor); the zod 3.25-only
// `zod/v4` subpath lives in `writerExactness.zod3v4.test.ts`.
// ---------------------------------------------------------------------------

/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return */

const dialects: readonly Dialect[] = [
  { name: 'zod 4', z: z4, loose: (shape) => (z4 as any).looseObject(shape) },
  { name: 'zod 3', z: z3, loose: (shape) => (z3 as any).object(shape).passthrough() },
];

defineDialectSuites(dialects);

// ---------------------------------------------------------------------------
// Constructs the walker must see through. Each one is exercised at the root,
// inside a nested field and inside an array element.
// ---------------------------------------------------------------------------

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

defineV4Constructs([{ name: 'zod 4', z: z4 }]);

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
