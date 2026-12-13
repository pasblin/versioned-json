---
'@pasblin/versioned-json': patch
---

Harden the `versioned-json upgrade` CLI. Registries compiled to CommonJS by `tsc` (`exports.default = registry`) now load, and `--registry` also accepts `file://` URLs. A registry that throws while processing a document (a hook, `resolveVersion` or a validator) is reported as `registry threw while processing <input>: <message>` with exit code 2 instead of crashing, and non-`Error` throws print a real message instead of `undefined`. A leading UTF-8 BOM in the input is ignored, a closed pipe on stdout (`| head`) exits quietly with the run's exit code, and `--out` is written atomically (temporary file + rename), so a failed run never leaves a truncated output file. `--allow-failed` is now documented precisely: a failed document exits 0, writes nothing to stdout or `--out`, and still reports the issues on stderr.
