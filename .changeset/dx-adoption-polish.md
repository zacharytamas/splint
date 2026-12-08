---
"@zacharytamas/splint": minor
---

Add onboarding, context-budget, terminal polish, and documentation DX upgrades:

- Add `splint init [dir]` (`--preset`, `--claude-hook`, `--dry-run`, `--force`, `--json`) to scaffold `splint.config.ts` (or `.mts` for CommonJS packages), print tailored Biome/Oxlint setup steps for the repo's package manager, and safely merge the Claude Code `Stop` hook into `.claude/settings.json` without clobbering existing settings or hooks.
- Add `--max-chars <n>` on `splint check` and `splint hydrate` to pack complete top-ranked symbol packets within a character/token budget without breaking Markdown code fences.
- Add `NO_COLOR`-aware subtle ANSI styling for interactive `splint rank` leaderboards and a TTY-only stderr status line (with `-q, --quiet` opt-out).
- Add [docs/rules.md](docs/rules.md) (complete Biome/Oxlint rule & preset matrix), [docs/custom-handlers.md](docs/custom-handlers.md) (authoring, exemptions, scoring, monorepos), and `AGENTS.md` / GitHub Actions PR-ratchet recipes in `README.md`.
