/**
 * Small runtime type guards shared across modules.
 *
 * @packageDocumentation
 */

/**
 * True for non-null, non-array objects (what JSON calls an "object").
 *
 * @internal
 */
export const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
