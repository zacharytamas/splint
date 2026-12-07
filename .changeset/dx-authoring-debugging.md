---
"@zacharytamas/splint": minor
---

Add handler authoring, diagnostics, and IDE documentation improvements:

- Add `splint doctor [dir]` (with `--json`) to inspect `splint.config.*` resolution/validation, duplicate handler IDs, detected linters/binaries (including `oxlint-tsgolint` availability for `--oxlint-type-aware`), CodeGraph index health, and static handler `evidence.symbol()` / `evidence.moduleExports()` targets.
- Add `--unmatched` across `rank`, `check`, and `hydrate` to filter to diagnostics that matched no handler and print copy-paste starter `defineHandler({ ... })` snippets.
- Surface unresolved `evidence.symbol()` and `evidence.moduleExports()` references explicitly (with available symbol hints, Markdown warnings, and stderr notices) instead of silently omitting them while leaving dangling `References:` keys on repair packets.
- Add full TSDoc/JSDoc documentation (with `@example` blocks) across `defineConfig`, `defineHandler`, `evidence.*`, `presets.*`, and `oxlintConfigs.*`.
