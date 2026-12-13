/**
 * Public entry point of `@pasblin/versioned-json`.
 *
 * Re-exports the framework-agnostic primitives used to model, migrate and
 * validate versioned JSON documents.
 *
 * @packageDocumentation
 */

export type {
  AppliedMigration,
  IssueSeverity,
  ProcessErr,
  ProcessMeta,
  ProcessOk,
  ProcessResult,
  ValidationIssue,
  ValidationResult,
  ValidationStage,
  Version,
} from './core/types.js';

export {
  ErrorCode,
  FutureVersionError,
  InvalidRegistryError,
  MigrationFailedError,
  MigrationGapError,
  MissingVersionError,
  UnknownVersionError,
  UnsupportedLegacyVersionError,
  ValidationFailedError,
  VersionedJsonError,
} from './core/errors.js';
export type {
  ErrorCodeValue,
  ValidationFailedOptions,
  VersionErrorOptions,
} from './core/errors.js';

export {
  integerVersionComparator,
  lexicographicVersionComparator,
} from './core/versionComparator.js';
export type { CompareResult, VersionComparator } from './core/versionComparator.js';

export { fromValidateFn } from './validation/validatorAdapter.js';
export type { ValidatorAdapter } from './validation/validatorAdapter.js';

export { defineSchema } from './schema/schema.js';
export type { Schema, SchemaInput } from './schema/schema.js';
export { DEPRECATED_FIELD_CODE } from './schema/deprecation.js';
export type { DeprecatedField } from './schema/deprecation.js';
export { collectDeprecationWarnings } from './schema/deprecationWalker.js';
export { formatPath, InvalidPathError, parsePath } from './schema/path.js';
export type { PathSegment } from './schema/path.js';

export { defineMigration } from './migration/migration.js';
export type { Migration, MigrationInput, SchemaMigrationInput } from './migration/migration.js';
export { createMigrator } from './migration/migrator.js';
export type { AnyMigration, Migrator, MigratorOptions } from './migration/migrator.js';

export { createRegistry } from './registry/createRegistry.js';
export type { AnySchema, Registry, RegistryConfig } from './registry/createRegistry.js';
