/**
 * Writer-exactness utilities: "tolerant reader, exact writer".
 *
 * The recommended schema style for long-lived documents is loose objects:
 * the READER deliberately accepts unknown keys, because they may belong to a
 * newer era of the document. The flip side is a structural blind spot on the
 * WRITE side: validation can never notice when your own code starts emitting
 * a field that no schema version declares — precisely the mistake of adding
 * a field to an export without creating a new schema version plus a
 * migration.
 *
 * {@link collectUndeclaredPaths} walks a value against a Zod schema and
 * returns the path of every key the schema does not declare;
 * {@link assertWriterExact} turns that into a dev-mode guard for
 * serialization points.
 *
 * The walker has a single responsibility: it only ever answers "any
 * undeclared keys?", never "is it valid?" — zero overlap with
 * `registry.process()`. Every zod flavour supported by the adapter (zod 3,
 * the `zod/v4` subpath of zod 3.25, zod 4 and `zod/mini`) is handled; their
 * introspection internals differ and are bridged here.
 *
 * @packageDocumentation
 */

import { isPlainObject } from '../../core/guards.js';
import { appendPathIndex, appendPathKey } from '../../schema/path.js';
import type { ZodLikeSchema } from './zodLike.js';

/**
 * Minimal structural view of a Zod internal definition, covering every
 * flavour: zod 3 (`_def`) discriminates via `typeName` ('ZodObject', …) and
 * stores an array's element under `type`; zod 4 and `zod/mini`
 * (`_zod.def`, also aliased as `_def` on the classic API) discriminate via a
 * string `type` ('object', …) and store the element under `element`.
 */
interface IntrospectedDef {
  readonly typeName?: string;
  readonly type?: unknown;
  readonly innerType?: unknown;
  readonly element?: unknown;
  readonly catchall?: unknown;
  readonly valueType?: unknown;
  readonly discriminator?: string;
  readonly options?: Iterable<unknown>;
  readonly shape?: unknown;
  /** zod 3 `ZodEffects`: the wrapped schema. */
  readonly schema?: unknown;
  /** zod 3 `ZodEffects`: `refinement`, `transform` or `preprocess`. */
  readonly effect?: { readonly type?: string };
  /** `z.lazy`: resolves the real schema (both majors). */
  readonly getter?: unknown;
}

/** Structural view of a Zod schema instance shared by every flavour. */
interface IntrospectedSchema {
  readonly _def?: IntrospectedDef;
  readonly _zod?: { readonly def?: IntrospectedDef };
  readonly shape?: Record<string, unknown>;
  readonly safeParse?: (input: unknown) => { readonly success: boolean };
}

/**
 * Reads the definition through `_zod.def` first (zod 4, `zod/mini` and the
 * `zod/v4` subpath of zod 3.25 — mini schemas have no `_def`), then `_def`
 * (zod 3).
 */
const defOf = (schema: unknown): IntrospectedDef | undefined => {
  if (typeof schema !== 'object' || schema === null) return undefined;
  const candidate = schema as IntrospectedSchema;
  return candidate._zod?.def ?? candidate._def;
};

type Kind =
  | 'object'
  | 'array'
  | 'wrapper'
  | 'union'
  | 'record'
  | 'unconstrained'
  | 'leaf'
  | 'effects'
  | 'branded'
  | 'lazy'
  | 'opaque';

const KIND_BY_RAW: Record<string, Kind> = {};

/** Registers a zod 4 `type` name and its zod 3 `Zod<Name>` typeName. */
const register = (kind: Kind, ...names: readonly string[]): void => {
  for (const name of names) {
    KIND_BY_RAW[name] = kind;
    KIND_BY_RAW[`Zod${name.charAt(0).toUpperCase()}${name.slice(1)}`] = kind;
  }
};

register('object', 'object');
register('array', 'array');
// Wrappers peel down to the carrier schema.
register(
  'wrapper',
  'optional',
  'nullable',
  'default',
  'readonly',
  'catch',
  'prefault',
  'nonoptional',
);
// Only discriminated unions can be matched structurally (see `walk`).
register('union', 'union', 'discriminatedUnion');
register('record', 'record');
// `unknown`/`any` accept their whole subtree; `never` accepts nothing.
// For declaredness they classify together: none of them *names* keys, so
// none of them counts as a substantive catchall, while a field explicitly
// typed as one of them produces no findings underneath.
register('unconstrained', 'unknown', 'any', 'never');
// Primitives cannot carry keys: a primitive root is not an error.
register(
  'leaf',
  'string',
  'number',
  'boolean',
  'bigint',
  'symbol',
  'date',
  'literal',
  'enum',
  'nativeEnum',
  'null',
  'undefined',
  'void',
  'nan',
  'file',
  'templateLiteral',
  'template_literal',
);
register('effects', 'effects'); // zod 3 only: .refine/.superRefine/.transform/preprocess
register('branded', 'branded'); // zod 3 only: .brand() (zod 4's brand is type-only)
register('lazy', 'lazy');

const rawKindOf = (def: IntrospectedDef): string | undefined =>
  def.typeName ?? (typeof def.type === 'string' ? def.type : undefined);

const kindOf = (def: IntrospectedDef): Kind => {
  const raw = rawKindOf(def);
  return (raw !== undefined ? KIND_BY_RAW[raw] : undefined) ?? 'opaque';
};

/**
 * Thrown by {@link collectUndeclaredPaths} and {@link assertWriterExact}
 * when the ROOT schema cannot be introspected (no zod internals at all, or a
 * root kind the walker does not understand such as a tuple, an intersection,
 * a `.transform()`/`.pipe()` or a zod 3 `.preprocess()`). Returning `[]`
 * there would silently report every writer as exact.
 *
 * Nested opaque nodes do NOT throw: they are treated as declaring their
 * subtree and produce no findings.
 *
 * @public
 */
export class UnsupportedSchemaError extends Error {
  /** The raw zod kind of the offending root (`'tuple'`, `'ZodEffects'`, …), when known. */
  public readonly schemaKind: string | undefined;

  public constructor(schemaKind: string | undefined) {
    super(
      schemaKind === undefined
        ? 'Writer exactness cannot introspect the root schema: it exposes no zod internals ' +
            '(`_zod.def` / `_def`). Pass a zod 3, zod 3.25 `zod/v4`, zod 4 or `zod/mini` schema.'
        : `Writer exactness cannot introspect a root schema of kind "${schemaKind}". ` +
            'Supported roots are objects, arrays, records, discriminated unions and ' +
            'optional/nullable/default/readonly/catch/prefault/nonoptional/brand/lazy/refinement ' +
            'wrappers around them. Pass the underlying object schema instead (for a ' +
            '`.transform()` or `.pipe()`, its input schema).',
    );
    this.name = 'UnsupportedSchemaError';
    this.schemaKind = schemaKind;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * The schema a "transparent" node delegates to, or `undefined` when the node
 * is not transparent. Transparent: zod 3 refinement effects (`.refine` /
 * `.superRefine`), zod 3 `.brand()` and `z.lazy`. Transform and preprocess
 * effects are NOT transparent: their output no longer has the shape of the
 * wrapped schema.
 */
const transparentInner = (def: IntrospectedDef): unknown => {
  switch (kindOf(def)) {
    case 'effects':
      return def.effect?.type === 'refinement' ? def.schema : undefined;
    case 'branded':
      return def.type;
    case 'lazy':
      return typeof def.getter === 'function' ? (def.getter as () => unknown)() : undefined;
    default:
      return undefined;
  }
};

/** Follows transparent nodes down to the schema that actually carries keys. */
const peelTransparent = (schema: unknown): unknown => {
  let current = schema;
  // Bounded: a lazy that resolves to itself must not hang the walker.
  for (let depth = 0; depth < 32; depth += 1) {
    const def = defOf(current);
    if (def === undefined) return current;
    const next = transparentInner(def);
    if (next === undefined) return current;
    current = next;
  }
  return current;
};

/**
 * A `.catchall(schema)` with a substantive schema declares every key it
 * matches. A loose object's implicit `unknown` catchall (and `any`/`never`)
 * does NOT: that tolerance exists for foreign readers, not for the adopter's
 * own writer.
 */
const substantiveCatchall = (catchall: unknown): boolean => {
  const def = defOf(catchall);
  return def !== undefined && kindOf(def) !== 'unconstrained';
};

const shapeOf = (schema: unknown): Record<string, unknown> | undefined => {
  const direct = (schema as IntrospectedSchema).shape;
  if (isPlainObject(direct)) return direct;
  const fromDef = defOf(schema)?.shape;
  return isPlainObject(fromDef) ? fromDef : undefined;
};

const matchVariant = (options: Iterable<unknown>, discriminator: string, tag: unknown): unknown => {
  for (const option of options) {
    const carrier = peelTransparent(option);
    const carrierDef = defOf(carrier);
    if (carrierDef === undefined) continue;

    if (kindOf(carrierDef) === 'union' && carrierDef.options !== undefined) {
      // A nested discriminated union: its variants live one level down.
      const nested = matchVariant(carrierDef.options, discriminator, tag);
      if (nested !== undefined) return nested;
      continue;
    }

    const shape = shapeOf(carrier);
    if (shape === undefined || !Object.hasOwn(shape, discriminator)) continue;
    const tagSchema = shape[discriminator] as IntrospectedSchema;
    if (tagSchema.safeParse?.(tag).success === true) {
      return carrier;
    }
  }
  return undefined;
};

/** Lazy nodes currently being walked, per value: breaks schema/value cycles. */
type ActiveLazy = Map<unknown, Set<unknown>>;

const walk = (
  schema: unknown,
  value: unknown,
  path: string,
  out: string[],
  active: ActiveLazy,
  root: boolean,
): void => {
  const def = defOf(schema);
  if (def === undefined) {
    if (root) throw new UnsupportedSchemaError(undefined);
    return;
  }

  const kind = kindOf(def);
  switch (kind) {
    case 'wrapper':
      // optional/nullable/default/readonly/catch/prefault/nonoptional peel
      // down to the carrier.
      walk(def.innerType, value, path, out, active, root);
      return;

    case 'effects':
    case 'branded': {
      const inner = transparentInner(def);
      if (inner === undefined) {
        // transform / preprocess: the output shape is unknown.
        if (root) throw new UnsupportedSchemaError(rawKindOf(def));
        return;
      }
      walk(inner, value, path, out, active, root);
      return;
    }

    case 'lazy': {
      let seen = active.get(schema);
      if (seen === undefined) {
        seen = new Set();
        active.set(schema, seen);
      }
      // Re-entering the same lazy node with the same value is a cycle.
      if (seen.has(value)) return;
      const inner = transparentInner(def);
      if (inner === undefined) {
        if (root) throw new UnsupportedSchemaError(rawKindOf(def));
        return;
      }
      seen.add(value);
      try {
        walk(inner, value, path, out, active, root);
      } finally {
        seen.delete(value);
      }
      return;
    }

    case 'unconstrained':
    case 'leaf':
      return;

    case 'array': {
      if (!Array.isArray(value)) return;
      // zod 3 stores the element schema under `type`; zod 4 under `element`.
      const element = def.element ?? def.type;
      for (let i = 0; i < value.length; i += 1) {
        walk(element, value[i], appendPathIndex(path, i), out, active, false);
      }
      return;
    }

    case 'record': {
      if (!isPlainObject(value)) return;
      for (const key of Object.keys(value)) {
        const entry = value[key];
        if (entry === undefined) continue;
        walk(def.valueType, entry, appendPathKey(path, key), out, active, false);
      }
      return;
    }

    case 'union': {
      // Only discriminated unions can be matched structurally; plain unions
      // stay silent. An unmatched tag also stays silent — validation owns
      // that failure and reports it with full context.
      if (def.discriminator === undefined || !isPlainObject(value)) return;
      const variant = matchVariant(def.options ?? [], def.discriminator, value[def.discriminator]);
      if (variant !== undefined) walk(variant, value, path, out, active, root);
      return;
    }

    case 'object': {
      if (!isPlainObject(value)) return;
      const shape = shapeOf(schema) ?? {};
      const catchallDeclares = substantiveCatchall(def.catchall);
      for (const key of Object.keys(value)) {
        const entry = value[key];
        // JSON.stringify never writes undefined-valued keys; the guard
        // judges the file that will exist, not the in-memory object.
        if (entry === undefined) continue;
        // Object.hasOwn, not `shape[key]` truthiness: input keys named
        // `constructor`/`toString`/`__proto__` must be reported as
        // undeclared, not resolved against inherited Object.prototype
        // members.
        if (Object.hasOwn(shape, key)) {
          walk(shape[key], entry, appendPathKey(path, key), out, active, false);
        } else if (catchallDeclares) {
          walk(def.catchall, entry, appendPathKey(path, key), out, active, false);
        } else {
          out.push(appendPathKey(path, key));
        }
      }
      return;
    }

    case 'opaque':
      // Constructs the walker does not understand (tuples, intersections,
      // pipes/transforms, …) are treated as declaring their subtree: this
      // guard must never produce false positives. A ROOT that is opaque is
      // different: returning [] would pretend the writer is exact.
      if (root) throw new UnsupportedSchemaError(rawKindOf(def));
      return;
  }
};

/**
 * Returns the path (dot/bracket notation, e.g.
 * `'pages[0].documents[2].newField'`) of every key present in `value` but
 * not declared by `schema`. An empty array means the writer is exact.
 *
 * Semantics:
 *
 * - Loose objects (`z.looseObject`, `.passthrough()`) do NOT declare their
 *   extra keys — reader tolerance is not writer declaration. A substantive
 *   `.catchall(schema)` DOES declare every key it matches.
 * - `optional`/`nullable`/`default`/`readonly`/`catch`/`prefault`/
 *   `nonoptional` wrappers are peeled down to the carrier schema.
 * - Seen through, so a rogue key is reported on the wrapped object: zod 3
 *   refinements (`.refine()`/`.superRefine()`, a `ZodEffects`), zod 3
 *   `.brand()`, and `z.lazy()` on both majors (recursive schemas are
 *   walked level by level and cycles terminate).
 * - Arrays recurse per element with indexed paths; discriminated unions
 *   (nested ones included) match the variant by tag and recurse inside it
 *   (an unmatched tag stays silent — validation owns that failure).
 * - `z.record(...)` keys are declared by definition, but the walker recurses
 *   into the record VALUES: an undeclared key inside a value object is
 *   reported (`byId.b.extra`). `z.unknown()`/`z.any()` subtrees produce no
 *   findings.
 * - Paths use the library's shared formatter: keys that would be ambiguous
 *   (`a.b`, empty, `*`, containing brackets/quotes, padded with spaces) are
 *   quoted as `["a.b"]`.
 * - `undefined`-valued keys are skipped: `JSON.stringify` never writes them.
 *
 * Opaque nodes stay opaque: a NESTED tuple, intersection, plain
 * (non-discriminated) union, `.transform()`, `.pipe()` or zod 3
 * `.preprocess()` is treated as declaring its whole subtree (no findings,
 * never a false positive). `zod/mini` schemas are introspected through
 * `_zod.def`, like zod 4.
 *
 * @throws {@link UnsupportedSchemaError} when the ROOT schema cannot be
 * introspected (no zod internals, or an opaque root kind such as a tuple or
 * a `.transform()`): `[]` there would claim every writer is exact.
 *
 * @public
 */
export const collectUndeclaredPaths = (schema: ZodLikeSchema, value: unknown): string[] => {
  const out: string[] = [];
  walk(schema, value, '', out, new Map(), true);
  return out;
};

/**
 * Thrown by {@link assertWriterExact} when a document about to be serialized
 * carries undeclared keys.
 *
 * @public
 */
export class WriterExactnessError extends Error {
  public readonly context: string;
  public readonly paths: readonly string[];

  public constructor(context: string, paths: readonly string[]) {
    super(
      `Writer is not exact in ${context}: ${String(paths.length)} undeclared path(s): ` +
        `${paths.join(', ')}. Declare the field in a new schema version (plus its ` +
        'migration), or stop writing it.',
    );
    this.name = 'WriterExactnessError';
    this.context = context;
    this.paths = paths;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * Dev-mode guard for serialization points: throws
 * {@link WriterExactnessError} when `value` carries keys `schema` does not
 * declare; no-op when `devMode` is `false`.
 *
 * Throws {@link UnsupportedSchemaError} (only when enabled) when the root
 * schema cannot be introspected.
 *
 * `devMode` defaults to `true` — calling the assert means you want the
 * check. Inject your framework's flag (e.g. Angular's `isDevMode()`, Vite's
 * `import.meta.env.DEV`) to turn it into a production no-op:
 *
 * @example
 * ```ts
 * assertWriterExact(RecipeV4, doc, 'recipe export', isDevMode());
 * fs.writeFileSync(path, JSON.stringify(doc, null, 2));
 * ```
 *
 * @public
 */
export const assertWriterExact = (
  schema: ZodLikeSchema,
  value: unknown,
  context: string,
  devMode = true,
): void => {
  if (!devMode) return;
  const paths = collectUndeclaredPaths(schema, value);
  if (paths.length > 0) throw new WriterExactnessError(context, paths);
};
