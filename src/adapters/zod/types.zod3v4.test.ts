import { describe, expectTypeOf, it } from 'vitest';
import { z as z3v4 } from 'zod3/v4';

import type { ValidatorAdapter } from '../../validation/validatorAdapter.js';
import { zodAdapter } from './index.js';
import { assertWriterExact, collectUndeclaredPaths } from './writerExactness.js';

// The `zod/v4` subpath exists from zod 3.25 only; the zod 3 floor CI job
// excludes `*.zod3v4.test.ts`. Checked by `npm run typecheck`.

describe('zod 3.25 `zod/v4` type inference', () => {
  it('zod 3.25 `zod/v4` subpath infers the output type', () => {
    const adapter = zodAdapter(z3v4.object({ tags: z3v4.array(z3v4.string()).default([]) }));
    expectTypeOf(adapter).toEqualTypeOf<ValidatorAdapter<{ tags: string[] }>>();
  });

  it('writer exactness accepts a `zod/v4` schema', () => {
    const schema = z3v4.object({ a: z3v4.string() });
    expectTypeOf(collectUndeclaredPaths(schema, {})).toEqualTypeOf<string[]>();
    expectTypeOf(assertWriterExact(schema, {}, 'ctx')).toEqualTypeOf<void>();
  });
});
