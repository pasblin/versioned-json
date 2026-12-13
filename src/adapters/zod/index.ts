/**
 * Zod adapter for {@link ValidatorAdapter}.
 *
 * Available under the `@pasblin/versioned-json/zod` sub-path. `zod` is an
 * optional peer dependency — install it in your consumer project to use
 * this adapter.
 *
 * @packageDocumentation
 */

import type { ValidationIssue, ValidationResult } from '../../core/types.js';
import { formatPath } from '../../schema/path.js';
import type { ValidatorAdapter } from '../../validation/validatorAdapter.js';
import type { ZodLikeIssue, ZodLikeSchema } from './zodLike.js';

/**
 * Stable prefix used on every issue code produced by this adapter. Concrete
 * codes look like `'ZOD_invalid_type'`, `'ZOD_custom'`, etc.
 *
 * Only the PREFIX is stable. The suffix is zod's own issue code, which
 * differs between majors: zod 3 reports `ZOD_invalid_literal`,
 * `ZOD_invalid_enum_value` and `ZOD_invalid_string`, where zod 4 (and the
 * `zod/v4` subpath of zod 3.25) reports `ZOD_invalid_value` and
 * `ZOD_invalid_format`. Match on the prefix, or pin the suffix to the zod
 * major you depend on.
 *
 * @public
 */
export const ZOD_ISSUE_PREFIX = 'ZOD_' as const;

const toValidationIssue = (issue: ZodLikeIssue): ValidationIssue => ({
  severity: 'error',
  code: `${ZOD_ISSUE_PREFIX}${issue.code}`,
  message: issue.message,
  path: formatPath(issue.path),
  meta: Object.freeze({ zodIssue: issue }),
});

/**
 * Wraps a Zod schema in a {@link ValidatorAdapter}.
 *
 * On success, the adapter returns the *parsed* output of the schema (so any
 * Zod-applied defaults, transforms or coercions are reflected in the data
 * that downstream migrations and consumers see).
 *
 * Beware: because the parsed output replaces the input, a plain `z.object`
 * schema silently strips every key it does not declare. For long-lived
 * documents prefer loose objects — `z.looseObject(...)` in zod 4,
 * `z.object(...).passthrough()` in zod 3 — so unknown keys survive the
 * round-trip. Reach for strict objects only when stripping is intended.
 *
 * On failure, every Zod issue becomes a {@link ValidationIssue} with:
 *
 * - `severity: 'error'`,
 * - `code: 'ZOD_<zod-code>'` (e.g. `'ZOD_invalid_type'`),
 * - `message` copied from the Zod issue,
 * - `path` rendered in dot/bracket notation by the library's shared path
 *   formatter (numbers as `[n]`, ambiguous keys quoted as `["a.b"]`, symbols
 *   via `String()`),
 * - the original Zod issue preserved on `meta.zodIssue` for tooling.
 *
 * @example
 * ```ts
 * import { z } from 'zod';
 * import { defineSchema } from '@pasblin/versioned-json';
 * import { zodAdapter } from '@pasblin/versioned-json/zod';
 *
 * const v4 = z.object({ version: z.literal(4), title: z.string() });
 * const schemaV4 = defineSchema({ version: 4, validator: zodAdapter(v4) });
 * ```
 *
 * @public
 */
export const zodAdapter = <T>(schema: ZodLikeSchema<T>): ValidatorAdapter<T> => ({
  validate: (input: unknown): ValidationResult<T> => {
    const result = schema.safeParse(input);
    if (result.success) {
      return { ok: true, data: result.data, warnings: [] };
    }
    return {
      ok: false,
      errors: result.error.issues.map(toValidationIssue),
      warnings: [],
    };
  },
});

export type { ZodLikeIssue, ZodLikeSchema } from './zodLike.js';

export {
  assertWriterExact,
  collectUndeclaredPaths,
  UnsupportedSchemaError,
  WriterExactnessError,
} from './writerExactness.js';
