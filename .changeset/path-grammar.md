---
'@pasblin/versioned-json': minor
---

Deprecation paths: quoted keys (`["a.b"]`) address keys containing `.`, `[`, `]`, `"`, edge whitespace, `*` or the empty string; issue and warning paths render such keys quoted so every reported path parses back. The parser now rejects ambiguous input that previously never matched (`a[0]b`, edge whitespace in a bare key, a bare `*` key). `formatPath`, `parsePath`, `InvalidPathError` and `PathSegment` are exported.
