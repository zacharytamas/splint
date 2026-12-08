---
"@zacharytamas/splint": minor
---

Add handler authoring, diagnostics, and IDE documentation improvements:

- Add `splint doctor [dir]` (with `--json`) to inspect `splint.config.*` resolution/validation, duplicate handler IDs (across custom handlers and presets), detected linters/binaries (including `oxlint-tsgolint` availability for `--oxlint-type-aware`), and read-only CodeGraph index health.
- Add `--unmatched` across `rank`, `check`, and `hydrate` to filter to diagnostics that matched no handler and append pasteable `handlers: [ ... ]` starter `defineHandler({ ... })` snippets.
- Surface unresolved `evidence.symbol()` and `evidence.moduleExports()` references explicitly (with available symbol hints, Markdown warnings, and stderr notices) instead of silently omitting them while leaving dangling `References:` keys on repair packets.
- Add full TSDoc/JSDoc documentation (with `@example` blocks) across `defineConfig`, `defineHandler`, `evidence.*`, `presets.*`, and `oxlintConfigs.*`.
