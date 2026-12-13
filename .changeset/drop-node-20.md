---
'@pasblin/versioned-json': minor
---

Drop support for Node.js 20, which reached end of life in April 2026. `engines.node` is now `>=22`, and CI tests Node.js 22, 24 and 26. The runtime code is unchanged; the floor moves because the build and test toolchain no longer runs on Node.js 20, so that version can no longer be verified.
