---
"@zacharytamas/splint": patch
---

Improve config and CLI developer experience:

- Walk upwards within a git repository (stopping at `.git`) when auto-discovering `splint.config.{ts,mts,mjs,js}` in monorepos, and resolve config `exclude`, handler `include`/`exclude`, `linters[].configPath`, and `evidence.symbol()` / `evidence.moduleExports()` consistently relative to the discovered config directory. Outside git repositories, discovery stays scoped to the target directory.
- Always display the active config source in `splint rank` and `splint check` output, including when falling back to `presets.typescriptBoundary()`.
- Validate `splint.config.*` through a single Effect `Schema` with pinpoint path diagnostics and a hint when a preset factory is passed without calling it.
- Make `--exclude` genuinely repeatable across `rank`, `check`, and `hydrate` (`--exclude a --exclude b` in addition to `--exclude a,b`).
- Guard `splint hydrate` against interactive TTY stdin (exiting with code `2` and pipe usage examples, or failing open under `--hook claude`).
