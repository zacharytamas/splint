---
"@zacharytamas/splint": patch
---

Improve config and CLI developer experience:

- Walk upwards to the repository root (`.git`) when auto-discovering `splint.config.{ts,mts,mjs,js}` in monorepos, matching Biome and Oxlint config discovery.
- Always display the active config source in `splint rank` and `splint check` output, including when falling back to `presets.typescriptBoundary()`.
- Report pinpoint `splint.config.ts` validation errors with exact `linters` schema details, `presets[i]` / `handlers[i]` / `exclude[i]` indices, invalid field names, and a hint when a preset factory is passed without calling it.
- Make `--exclude` genuinely repeatable across `rank`, `check`, and `hydrate` (`--exclude a --exclude b` in addition to `--exclude a,b`).
- Guard `splint hydrate` against interactive TTY stdin (exiting with code `2` and pipe usage examples, or failing open under `--hook claude`).
