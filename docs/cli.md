# CLI reference

All Splint commands accept an optional `[dir]` directory argument, defaulting to `.` (the current working directory).

## Commands

### `splint check [dir]`

Runs the target repository's configured linters (Biome, Oxlint, or both) and emits call-graph repair packets (`--format agent-md` or `json`, or `--hook claude`). With `--stdin` (or `--from`), reads Biome or Oxlint JSON from `stdin` instead of invoking a linter.

Exit codes:

- `0`: No blocking diagnostics remain (or `--exit-zero` was passed).
- `1`: One or more error-level diagnostics remain (or warning-level diagnostics when `--fail-on-warnings` is set).
- `2`: Tool, argument, stdin, or configuration error.

Examples:

```bash
pnpm exec splint check . --format agent-md --limit 5
pnpm exec splint check . --changed --diff --hook claude --limit 5
pnpm exec biome lint --reporter=json --max-diagnostics=none . | pnpm exec splint check --stdin .
```

### `splint rank [dir]`

Prints a blast-radius leaderboard table in the terminal (or structured JSON with `--json`). Symbols are scored by handler severity weight, diminishing repeats per rule, production caller count (cross-file callers weighted `1.0`, same-file callers `0.25`), symbol kind, and visibility (`private` discount).

Exit codes:

- `0`: Completed without errors (default even when diagnostics exist).
- `1`: Actionable diagnostics remain and `--fail-on-violations` is set.
- `2`: Tool or configuration error.

Examples:

```bash
pnpm exec splint rank .
pnpm exec splint rank . --changed --diff --limit 10
pnpm exec splint rank . --unmatched
```

### `splint doctor [dir]`

Inspects `splint.config.*` discovery and schema validation, duplicate handler IDs across custom handlers and presets, detected Biome and Oxlint configs and binaries (including `oxlint-tsgolint`), and read-only CodeGraph index health. Supports `--json`.

Exit codes:

- `0`: Healthy (including warnings).
- `1`: One or more error-level checks failed.

### `splint init [dir]`

Creates `splint.config.ts` (or `splint.config.mts` in CommonJS packages) and prints Biome and Oxlint setup commands.

Flags specific to `init`:

| Flag              | Description                                                                                               | Default     |
| ----------------- | --------------------------------------------------------------------------------------------------------- | ----------- |
| `--preset <name>` | Preset for suggested Biome/Oxlint setup commands (`typescript-boundary`, `anti-slop`, `anti-slop-strict`) | `anti-slop` |
| `--claude-hook`   | Merge a `--changed --diff --hook claude` Stop hook into `.claude/settings.json`                           | `false`     |
| `--dry-run`       | Preview files and next steps without writing to disk                                                      | `false`     |
| `--force`         | Overwrite an existing `splint.config.*` file                                                              | `false`     |
| `--json`          | Emit machine-readable JSON instead of the setup summary                                                   | `false`     |

## Shared flags (`check` and `rank`)

| Flag                     | Commands                  | Description                                                                                                     | Default                      |
| ------------------------ | ------------------------- | --------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| `--config <path>`        | `check`, `rank`, `doctor` | Explicit path to `splint.config.ts/.mts/.mjs/.js`                                                               | Auto-discovered up to `.git` |
| `--linter <spec>`        | `check`, `rank`, `doctor` | Linter(s) to run: `auto`, `biome`, `oxlint`, or `biome,oxlint`                                                  | `auto`                       |
| `--biome-config <path>`  | `check`, `rank`, `doctor` | Override the target repo's `biome.json` (also enables `biome` in `auto` mode)                                   | Repo's own `biome.json`      |
| `--oxlint-config <path>` | `check`, `rank`, `doctor` | Override `.oxlintrc.json` / `oxlint.config.ts` (also enables `oxlint` in `auto` mode)                           | Repo's own Oxlint config     |
| `--oxlint-type-aware`    | `check`, `rank`, `doctor` | Pass `--type-aware` to Oxlint (requires `oxlint-tsgolint`; also enables `oxlint` in `auto` mode)                | `false`                      |
| `--stdin`                | `check`                   | Read Biome or Oxlint JSON diagnostics from `stdin` instead of running linters                                   | `false`                      |
| `--from <format>`        | `check`                   | Stdin JSON format (`auto`, `biome`, `oxlint`); implies `--stdin`                                                | `auto`                       |
| `--changed`              | `check`, `rank`           | Only scan git-modified and untracked files                                                                      | `false`                      |
| `--diff`                 | `check`, `rank`           | Only report enclosing symbols touched by `git diff` (implies `--changed`)                                       | `false`                      |
| `--base <ref>`           | `check`, `rank`           | Git base ref for `--changed` and `--diff`                                                                       | Working tree vs `HEAD`       |
| `--files <csv>`          | `check`, `rank`           | Comma-separated list of specific files to lint                                                                  | All files                    |
| `-l, --limit <n>`        | `check`, `rank`           | Cap output to top `n` ranked symbols                                                                            | Unlimited                    |
| `--max-chars <n>`        | `check`                   | Cap Markdown output (`agent-md` / `--hook claude`) to at most `n` characters by packing complete symbol packets | Unlimited                    |
| `-f, --format <fmt>`     | `check`                   | Output format: `agent-md` or `json`                                                                             | `agent-md`                   |
| `--json`                 | `rank`, `doctor`, `init`  | Emit JSON instead of terminal text                                                                              | `false`                      |
| `--rule <id>`            | `check`, `rank`           | Filter by handler ID or linter rule category                                                                    | All rules                    |
| `--min-callers <n>`      | `check`, `rank`           | Require at least `n` effective callers                                                                          | `0`                          |
| `--file <substring>`     | `check`, `rank`           | Only include files whose path contains `<substring>`                                                            | All files                    |
| `--exclude <patterns>`   | `check`, `rank`           | Comma-separated or repeatable path globs or prefixes to exclude                                                 | None                         |
| `--unmatched`            | `check`, `rank`           | Only show diagnostics matching no handler and append starter `defineHandler` snippets                           | `false`                      |
| `--include-test-callers` | `check`, `rank`           | Include test-file callers in blast-radius scoring                                                               | `false`                      |
| `-q, --quiet`            | `check`, `rank`           | Suppress interactive stderr progress messages                                                                   | `false`                      |
| `--hook claude`          | `check`                   | Emit Claude Code `Stop` hook JSON output                                                                        | Off                          |
| `--fail-on-warnings`     | `check`, `rank`           | Treat warning-level diagnostics as blocking (exit `1` / block Stop hook)                                        | `false`                      |
| `--exit-zero`            | `check`                   | Exit with code `0` even when blocking diagnostics remain                                                        | `false`                      |
| `--fail-on-violations`   | `rank`                    | Exit with code `1` when blocking diagnostics remain                                                             | `false`                      |
