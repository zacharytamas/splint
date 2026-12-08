---
"@zacharytamas/splint": minor
---

Add onboarding, context-budget, terminal polish, and documentation DX upgrades:

- Add `splint init [dir]` (`--preset`, `--claude-hook`, `--dry-run`, `--force`, `--json`) to scaffold `splint.config.ts` (or `.mts` for CommonJS packages), respect ancestor configs in monorepos, print tailored Biome/Oxlint setup steps for the repo's package manager, and safely merge the Claude Code `Stop` hook into the repo root `.claude/settings.json` without clobbering existing settings or non-command hooks (e.g. `type: "prompt"`).
- Add `--max-chars <n>` on `splint check` and `splint hydrate` (Markdown / `--hook claude` modes) to binary-search and pack complete top-ranked symbol packets within a character budget (preserving Markdown code fences whenever at least one packet fits, falling back cleanly for ultra-small budgets).
- Add `NO_COLOR`-aware subtle ANSI styling for interactive `splint rank` leaderboards and a TTY-only stderr status line (with `-q, --quiet` opt-out).
- Add [docs/rules.md](docs/rules.md) (complete Biome/Oxlint rule & preset matrix), [docs/custom-handlers.md](docs/custom-handlers.md) (authoring, exemptions, scoring, monorepos), and `AGENTS.md` / GitHub Actions PR-ratchet recipes in `README.md`.
