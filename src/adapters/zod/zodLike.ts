/**
 * Structural types describing "a zod schema" without importing zod.
 *
 * zod 3's `ZodType<Output, Def, Input>` and zod 4's `ZodType<Output, Input>`
 * disagree on their generic parameters, and `zod/v4` inside zod 3.25 is a
 * third flavour. What every flavour (including `zod/mini`) shares is
 * `safeParse`, whose result carries the schema OUTPUT type on success. The
 * adapter therefore depends on that shape only, so the output type is
 * inferred correctly — `.default()` fields are defined, `.transform()` yields
 * the transformed type — on every supported zod.
 *
 * @packageDocumentation
 */

/**
 * The part of a zod issue the adapter reads. Both majors' issues satisfy it.
 *
 * @public
 */
export interface ZodLikeIssue {
  readonly code: string;
  readonly message: string;
  readonly path: readonly PropertyKey[];
}

/**
 * Structural view of a zod schema (zod 3, zod 3.25 `zod/v4`, zod 4 and
 * `zod/mini`): anything whose `safeParse` returns the schema OUTPUT on
 * success and zod-shaped issues on failure.
 *
 * @public
 */
export interface ZodLikeSchema<Output = unknown> {
  safeParse(
    input: unknown,
  ):
    | { readonly success: true; readonly data: Output }
    | { readonly success: false; readonly error: { readonly issues: readonly ZodLikeIssue[] } };
}
