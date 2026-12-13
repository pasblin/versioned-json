/**
 * Migrations between two contiguous versions of a document family.
 *
 * Migrations are pure functions: they take a document in version `from` and
 * return the same document in version `to`. The library never inspects their
 * implementation; it only chains them.
 *
 * Per project policy, every new version must ship a migration *from* the
 * previous one — enforced at registry construction time via
 * {@link MigrationGapError}.
 *
 * @packageDocumentation
 */

import type { Version } from '../core/types.js';
import type { Schema } from '../schema/schema.js';

/**
 * Pure mapping between two contiguous document versions.
 *
 * - `up` is mandatory: it transforms a `TFrom` into a `TTo`.
 * - `down` is optional: provide it when you need to *export* documents to
 *   older consumers (e.g. for backwards-compatible APIs).
 *
 * @typeParam VFrom - Version identifier of the source document.
 * @typeParam VTo   - Version identifier of the target document.
 * @typeParam TFrom - Shape of the source document.
 * @typeParam TTo   - Shape of the target document.
 * @public
 */
export interface Migration<
  VFrom extends Version = Version,
  VTo extends Version = Version,
  TFrom = unknown,
  TTo = unknown,
> {
  readonly from: VFrom;
  readonly to: VTo;
  /**
   * Forward migration. MUST be pure: no I/O, no side effects, no time-
   * dependent behaviour. Receives the validated document at version `from`
   * and returns the document at version `to` with all new fields filled in
   * with explicit defaults.
   *
   * The registry validates the final output of the migration chain against
   * the latest schema, so `up` must produce a document that fully satisfies
   * version `to` — tightening a schema between versions (new required field,
   * narrowed type) is migration work: an `up` that under-delivers surfaces
   * as a validation failure on the migrated output.
   */
  readonly up: (doc: TFrom) => TTo;
  /**
   * Optional backwards migration. When omitted, the registry cannot export
   * a document to a version older than `to`.
   */
  readonly down?: (doc: TTo) => TFrom;
}

/**
 * User-facing input to {@link defineMigration}. Mirrors {@link Migration} but
 * exists so the documented entry point is clearly distinct from the result
 * type.
 *
 * @public
 */
export interface MigrationInput<VFrom extends Version, VTo extends Version, TFrom, TTo> {
  readonly from: VFrom;
  readonly to: VTo;
  readonly up: (doc: TFrom) => TTo;
  readonly down?: (doc: TTo) => TFrom;
}

/**
 * Schema-based input to {@link defineMigration}: the endpoints are the
 * schemas themselves, so the document types of `up` and `down` are inferred
 * from them instead of being annotated by hand.
 *
 * @public
 */
export interface SchemaMigrationInput<VFrom extends Version, VTo extends Version, TFrom, TTo> {
  readonly from: Schema<VFrom, TFrom>;
  readonly to: Schema<VTo, TTo>;
  /** Receives the validated `from` document; must return the `to` shape. */
  readonly up: (doc: TFrom) => NoInfer<TTo>;
  readonly down?: (doc: NoInfer<TTo>) => NoInfer<TFrom>;
}

/**
 * Reads the version of a schema endpoint. Anything else (a version, or a bad
 * value from JavaScript such as `null`) passes through unchanged, so the
 * registry reports it as an invalid endpoint instead of a `TypeError`.
 */
const versionOf = <V extends Version>(endpoint: V | Schema<V, unknown>): V => {
  const value: unknown = endpoint;
  if (typeof value === 'object' && value !== null && 'version' in value) {
    return (value as Schema<V, unknown>).version;
  }
  return endpoint as V;
};

/**
 * Builds a frozen {@link Migration}.
 *
 * Using this helper instead of an object literal ensures the migration is
 * immutable and gets a stable identity at module load time, so the registry
 * can cache derived data keyed by reference.
 *
 * Two equivalent forms:
 *
 * - Pass the schemas as endpoints (`from: schemaV1, to: schemaV2`): the
 *   `up`/`down` parameter and return types are inferred from them, and the
 *   migration's `from`/`to` are the schemas' versions.
 * - Pass the versions (`from: 3, to: 4`) and annotate `up` yourself.
 *
 * @example
 * ```ts
 * const m1to2 = defineMigration({
 *   from: schemaV1,
 *   to: schemaV2,
 *   // `doc` is the validated V1 shape; the result must be the V2 shape.
 *   up: (doc) => ({ ...doc, version: 2 as const, tags: [] }),
 * });
 *
 * const m3to4 = defineMigration({
 *   from: 3,
 *   to: 4,
 *   up: (doc: DocV3): DocV4 => ({ ...doc, version: 4, tags: doc.tags ?? [] }),
 * });
 * ```
 *
 * @public
 */
export function defineMigration<VFrom extends Version, VTo extends Version, TFrom, TTo>(
  input: SchemaMigrationInput<VFrom, VTo, TFrom, TTo>,
): Migration<VFrom, VTo, TFrom, TTo>;
export function defineMigration<VFrom extends Version, VTo extends Version, TFrom, TTo>(
  input: MigrationInput<VFrom, VTo, TFrom, TTo>,
): Migration<VFrom, VTo, TFrom, TTo>;
export function defineMigration<VFrom extends Version, VTo extends Version, TFrom, TTo>(
  input: SchemaMigrationInput<VFrom, VTo, TFrom, TTo> | MigrationInput<VFrom, VTo, TFrom, TTo>,
): Migration<VFrom, VTo, TFrom, TTo> {
  const from = versionOf(input.from);
  const to = versionOf(input.to);
  // Preserve `down` only when actually provided so that
  // exactOptionalPropertyTypes is respected.
  if (input.down === undefined) {
    return Object.freeze({ from, to, up: input.up });
  }
  return Object.freeze({ from, to, up: input.up, down: input.down });
}
