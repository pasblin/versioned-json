---
'@pasblin/versioned-json': patch
---

Fix correctness and robustness bugs in the registry pipeline.

- A document already at the latest version is validated once, not twice: validator warnings are no longer duplicated and a non-idempotent validator (for example a zod `.transform()`) no longer rejects a valid latest document.
- An invalid `deprecated[].path` now fails when the schema is defined (`defineSchema` throws `InvalidRegistryError` including the path error), or at `createRegistry` for hand-built schemas, instead of throwing from inside `process`.
- `process()` no longer throws on hostile input: values `JSON.stringify` cannot handle (bigint, circular) are rendered safely and length-capped in messages, `meta.rawValue` is always JSON-serialisable, a non-`Error` thrown by a migration always produces a string `meta.cause` (an `Error`'s text is kept up to 10,000 characters, and a throwing `message` getter reads as `<unreadable>`), and validators or deprecation walks producing hundreds of thousands of issues no longer overflow the stack.
- Version detection reads only own properties of the document: an inherited `version` is not a version.
- `assumeVersion` is validated at build: it must be a registered version at or below `latest` (below `minSupportedVersion` is still allowed). Otherwise `createRegistry` throws `InvalidRegistryError`.
- A validator answering `{ ok: false, errors: [] }` now yields one `VALIDATION_FAILED` issue (`Validator returned ok: false without any issues.`), so `errors` is never empty on failure. A JavaScript validator that omits `errors` or `warnings` is treated the same way instead of throwing a `TypeError`.
- A hand-built schema without a `deprecated` array, or a `deprecated` entry that is not an object with a string `path`, fails with `InvalidRegistryError` when the schema is defined (or at `createRegistry`) instead of throwing a `TypeError` or silently warning on path `""`.
- Migrations are hardened: a non-version `from`/`to` throws `InvalidRegistryError` instead of `TypeError`, a migration touching an unregistered version (for example a stray `7 -> 9`) is rejected at build, a chain overshoot is detected before running `up`, and an `up` returning a thenable fails with `MIGRATION_FAILED` ("migrations must be synchronous").
- Schema descriptors are copied and frozen by `defineSchema`, so mutating the original `deprecated` objects afterwards can no longer make cached paths stale.
