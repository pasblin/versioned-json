---
'@pasblin/versioned-json': minor
---

Deprecation paths: quoted keys (`["a.b"]`) address keys containing `.`, `[`, `]`, `"`, edge whitespace, `*` or the empty string; issue and warning paths render such keys quoted so every reported path parses back. **Breaking:** the parser now rejects ambiguous input it used to read loosely: `a[0]b` (read as `a[0].b`), a bare key with whitespace at an edge and a bare `*` key (both looked up literally). Such deprecation paths now throw `InvalidPathError` when the schema is defined; write `a[0].b`, `[" name"]` or `["*"]` instead. `formatPath`, `parsePath`, `InvalidPathError` and `PathSegment` are exported.
