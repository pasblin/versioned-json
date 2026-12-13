import { describe, expect, it } from 'vitest';
import { z as z4 } from 'zod';
import { z as z3 } from 'zod3';

import { zodAdapter } from './index.js';
import { defineAdapterSuite, type Dialect } from './index.testkit.js';

// The adapter runs against zod 4 and zod 3 here; the zod 3.25-only `zod/v4`
// dialect lives in `index.zod3v4.test.ts`.

const dialects: readonly Dialect[] = [
  {
    name: 'zod 4',
    z: z4,
    literalCode: 'ZOD_invalid_value',
    literalMessage: 'Invalid input: expected 4',
    enumCode: 'ZOD_invalid_value',
    formatCode: 'ZOD_invalid_format',
    typeMessage: 'Invalid input: expected string, received number',
  },
  {
    name: 'zod 3',
    z: z3,
    literalCode: 'ZOD_invalid_literal',
    literalMessage: 'Invalid literal value, expected 4',
    enumCode: 'ZOD_invalid_enum_value',
    formatCode: 'ZOD_invalid_string',
    typeMessage: 'Expected string, received number',
  },
];

defineAdapterSuite(dialects);

describe('zodAdapter symbol path segments', () => {
  it('never throws on a symbol path segment (zod 4 allows PropertyKey paths)', () => {
    const sym = Symbol('s');
    const schema = z4.object({}).superRefine((_, ctx) => {
      ctx.addIssue({ code: 'custom', message: 'boom', path: [sym, 0] });
    });
    const result = zodAdapter(schema).validate({});
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toMatchObject({
      code: 'ZOD_custom',
      message: 'boom',
      path: 'Symbol(s)[0]',
    });
  });
});
