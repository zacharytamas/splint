---
"@zacharytamas/splint": patch
---

Exempt `try/catch` inside `Effect.try` / `Effect.tryPromise` thunks from Biome `no-try-catch-in-effect-gen`, matching the Oxlint anti-slop plugin.
