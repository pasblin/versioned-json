import { describe, expectTypeOf, it } from 'vitest';
import { z as z4 } from 'zod';
import * as zm from 'zod/mini';
import { z as z3 } from 'zod3';
import { z as z3v4 } from 'zod3/v4';

import type { ValidatorAdapter } from '../../validation/validatorAdapter.js';
import { zodAdapter } from './index.js';
import { assertWriterExact, collectUndeclaredPaths } from './writerExactness.js';

// These assertions are checked by `npm run typecheck`; at runtime they are
// no-ops. They pin that the adapter infers the schema OUTPUT type on every
// supported zod flavour.

describe('zodAdapter output type inference', () => {
  it('zod 3: .default() yields a defined field', () => {
    const adapter = zodAdapter(z3.object({ tags: z3.array(z3.string()).default([]) }));
    expectTypeOf(adapter).toEqualTypeOf<ValidatorAdapter<{ tags: string[] }>>();
  });

  it('zod 3: .transform() yields the transformed type', () => {
    const adapter = zodAdapter(z3.string().transform((s) => s.length));
    expectTypeOf(adapter).toEqualTypeOf<ValidatorAdapter<number>>();
  });

  it('zod 3: an explicit generic is the output type', () => {
    const schema = z3.object({ n: z3.string().transform((s) => s.length) });
    const adapter = zodAdapter<{ n: number }>(schema);
    expectTypeOf(adapter).toEqualTypeOf<ValidatorAdapter<{ n: number }>>();
  });

  it('zod 3.25 `zod/v4` subpath infers the output type', () => {
    const adapter = zodAdapter(z3v4.object({ tags: z3v4.array(z3v4.string()).default([]) }));
    expectTypeOf(adapter).toEqualTypeOf<ValidatorAdapter<{ tags: string[] }>>();
  });

  it('zod 4: .default() and .transform() yield the output type', () => {
    const defaulted = zodAdapter(z4.object({ tags: z4.array(z4.string()).default([]) }));
    expectTypeOf(defaulted).toEqualTypeOf<ValidatorAdapter<{ tags: string[] }>>();
    const transformed = zodAdapter(z4.string().transform((s) => s.length));
    expectTypeOf(transformed).toEqualTypeOf<ValidatorAdapter<number>>();
  });

  it('zod 4 mini infers the output type', () => {
    const adapter = zodAdapter(zm.object({ tags: zm._default(zm.array(zm.string()), []) }));
    expectTypeOf(adapter).toEqualTypeOf<ValidatorAdapter<{ tags: string[] }>>();
  });
});

describe('writer exactness accepts every zod flavour', () => {
  it('collectUndeclaredPaths / assertWriterExact take zod 3, zod 3 `zod/v4`, zod 4 and mini', () => {
    const schemas = [
      z3.object({ a: z3.string().default('x') }),
      z3.object({ a: z3.string().transform((s) => s.length) }),
      z3v4.object({ a: z3v4.string() }),
      z4.object({ a: z4.string() }),
      zm.object({ a: zm.string() }),
    ] as const;
    for (const schema of schemas) {
      expectTypeOf(collectUndeclaredPaths(schema, {})).toEqualTypeOf<string[]>();
      expectTypeOf(assertWriterExact(schema, {}, 'ctx')).toEqualTypeOf<void>();
    }
  });
});
