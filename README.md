# splint

**Rule-aware Biome diagnostic hydration for coding agents**, backed by [CodeGraph](https://github.com/colbymchenry/codegraph).

A bare linter diagnostic tells an agent _what_ failed on a line — forcing it to burn 5–15 grep/read turns finding callers, callees, replacement helpers, or approved imports before making its first edit.

**`splint`** sits beside your repository's existing **`biome.json`**. It runs your repo's own Biome rules (native rules + any custom `.grit` plugins), matches diagnostics to **declarative rule handlers** in `splint.config.ts`, executes **one batched O(1) pass** against a local CodeGraph index, and emits deduplicated, agent-ready repair packets — either on demand or automatically as an **end-of-turn `Stop` hook** so no violations survive a turn.

---

## Quick Start

```bash
pnpm install
pnpm build

# 1. Rank hotspots on the included fixture repo (uses fixtures/sample-app/biome.json + splint.config.ts)
node dist/cli.js rank fixtures/sample-app

# 2. Emit hydrated Markdown repair packets
node dist/cli.js check fixtures/sample-app --format agent-md --limit 5

# 3. Pipe Biome JSON directly into splint
./node_modules/.bin/biome lint --reporter=json --max-diagnostics=none fixtures/sample-app \
  | node dist/cli.js hydrate fixtures/sample-app
```

Link `splint` globally in pnpm 10+:

```bash
pnpm build
pnpm link
```

---

## Configuration (`splint.config.ts`)

Your repository's **`biome.json`** stays the single source of truth for _what_ fails, which `.grit` plugins run, and which files are excluded. Add a `splint.config.ts` (or `.mts`/`.mjs`/`.js`) beside it to define **rule-specific hydration handlers** — pure functions returning declarative `evidence.*` requests that `splint` batches and deduplicates automatically:

```ts
import { defineConfig, evidence, presets } from "splint"

export default defineConfig({
  // Optional built-in presets: presets.typescriptBoundary() or presets.antiSlop()
  presets: [presets.typescriptBoundary()],

  // Optional path globs/prefixes excluded from splint output
  exclude: ["**/scripts/**"],

  // Repo-specific handlers (first match wins, checked before presets)
  handlers: [
    // Custom GritQL plugin rule -> attach canonical helper source once
    {
      id: "repo/describe-thrown-value",
      match: { category: "plugin", message: /Use describeCause/ },
      weight: 2,
      plan: () => ({
        title: "Use centralized describeCause helper",
        intent:
          "Formatting arbitrary thrown values can throw again on null-prototype objects or throwing getters.",
        evidence: [evidence.symbol("src/untrusted.ts", "describeCause")],
        checklist: ["Import and call `describeCause(err)` from `src/untrusted.ts`."],
      }),
    },

    // Native Biome rule -> attach approved module exports + live in-repo example
    {
      id: "repo/platform-import",
      match: { category: "lint/style/noRestrictedImports", message: /Use #platform/ },
      weight: 3,
      plan: () => ({
        title: "Route runtime imports through #platform",
        intent: "Platform adapters keep Node and Bun interchangeable.",
        evidence: [
          evidence.moduleExports("src/platform/index.ts"),
          evidence.exampleImporters("#platform", { limit: 1 }),
        ],
      }),
    },

    // Return `null` to programmatically exempt an intentional boundary
    {
      id: "repo/exempt-untrusted",
      match: { category: "plugin", message: "`typeof`" },
      include: ["src/untrusted.ts"],
      plan: () => null,
    },
  ],
})
```

### Built-in `evidence.*` Primitives

| Primitive                                                       | What it fetches in the batched CodeGraph pass                                                |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `evidence.enclosingSymbol()`                                    | Enclosing function/method/class name, signature, and numbered source snippet                 |
| `evidence.callers({ includeTests?, includeSnippets?, limit? })` | 1-hop production callers (with round-robin call-site snippets) + compact test-caller summary |
| `evidence.callees({ includeSignatures?, limit? })`              | 1-hop outbound callees/helpers and their signatures                                          |
| `evidence.nearbyTypes({ scopes?, limit? })`                     | Candidate types/schemas prioritized by `caller-type`, `same-file`, and `imported`            |
| `evidence.symbol(filePath, symbolName)`                         | Signature, docstring, and source of a canonical target helper (deduplicated across packets)  |
| `evidence.moduleExports(filePath)`                              | Exported API surface of an approved module (deduplicated)                                    |
| `evidence.exampleImporters(specifier, { limit? })`              | Live non-test in-repo examples already importing `specifier` (deduplicated)                  |

If no `splint.config.ts` exists in a repo, `splint` defaults to `presets.typescriptBoundary()`. Any Biome diagnostic that matches no handler falls back cleanly to just its enclosing symbol + source snippet (no speculative guesses).

---

## Using `splint`'s Bundled Biome Presets (Biome 2.6+)

`splint` ships a native Biome 2.6 [`biome-manifest.json`](./biome-manifest.json) so your IDE, `biome check`, and `splint check` share the exact same rules with zero copied `.grit` files. Install `splint` as a devDependency (`pnpm add -D splint`), then enable its Biome rules in your `biome.json`:

- **Core `anti-slop` preset (TypeScript boundary rules + 6 high-signal GritQL plugins — chained casts, `JSON.parse` casts, `unknown` returns, `try/catch` in `Effect.gen`, `Reflect.apply`, module mocking):**

  ```json
  {
    "extends": ["splint/configs/anti-slop"]
  }
  ```

- **Strict `anti-slop-strict` preset (adds the 8 stricter syntax heuristics such as `no-unsafe-dictionary-type`, `no-runtime-typeof`, and `no-reflect-get`):**

  ```json
  {
    "extends": ["splint/configs/anti-slop-strict"]
  }
  ```

- **Built-in TypeScript boundary rules only** (pairs with `presets.typescriptBoundary()`):

  ```json
  {
    "extends": ["splint/configs/typescript-boundary"]
  }
  ```

- **Scoped inside a `biome.json` `overrides` block** (keeps your own relative `.grit` plugins intact):

  ```json
  {
    "overrides": [
      {
        "includes": ["packages/runtime/src/**", "!packages/runtime/src/untrusted.ts"],
        "plugins": ["./packages/runtime/lint/my-rule.grit", "splint/presets/anti-slop"]
      }
    ]
  }
  ```

- **Cherry-pick individual GritQL rules:**

  ```json
  {
    "plugins": ["splint/no-unknown-returns", "splint/no-chained-type-assertions"]
  }
  ```

Pair `splint/configs/anti-slop` with `presets: [presets.antiSlop()]` (or `splint/configs/anti-slop-strict` with `presets: [presets.antiSlopStrict()]`) in `splint.config.ts` so every emitted rule gets severity weights, CodeGraph hydration, and a `Rule Guide` entry.

---

## Always-On End-of-Turn `Stop` Hook (Ratchet Mode)

To keep an agent's turn completely free of new violations without interrupting mid-refactor edits or distracting it with legacy debt:

```bash
# Only lints git-changed files; with --diff, only reports symbols touched by git diff.
# When changed files have 0 diagnostics, exits 0 silently without booting CodeGraph.
splint check . --changed --diff --hook claude --limit 5
```

- **Clean turn:** outputs nothing, exits `0` immediately (CodeGraph is skipped completely when Biome reports 0 diagnostics on the changed files).
- **Violations remaining in touched symbols:** outputs Claude Code's `{ "decision": "block", "reason": "<hydrated Markdown repair packets>" }` JSON so the agent fixes them before ending the turn.
- **Loop & error safety:** reads Claude Code's hook stdin payload and skips re-blocking when `stop_hook_active` is `true`; fails open with a visible `systemMessage` + `stderr` note if an internal git/Biome/CodeGraph error occurs.
- **Local graph index:** on the first run with diagnostics, CodeGraph creates a local gitignored `.codegraph/` SQLite index in the target directory (subsequent runs reuse/sync it incrementally).
- For other harnesses (Codex, Cursor, omp, pre-commit): use `splint check . --changed --diff --format agent-md` (exits `1` automatically when violations remain; pass `--exit-zero` to always exit `0`).

---

## CLI Reference

### `splint check [dir]`

Runs the target repo's Biome linter and emits hydrated repair packets (`--format agent-md | json` or `--hook claude`). Exits `0` when clean (or with `--exit-zero`), `1` when actionable diagnostics remain, and `2` on tool/config errors.

### `splint rank [dir]`

Prints a terminal blast-radius leaderboard (or `--json`) weighted by handler severity, diminishing per-rule repeats, and production caller count.

### `splint hydrate [dir]`

Reads `biome lint --reporter=json` from `stdin` and hydrates it with `splint.config.ts` + CodeGraph.

### Shared Flags

| Flag                     | Description                                                                             | Default                         |
| ------------------------ | --------------------------------------------------------------------------------------- | ------------------------------- |
| `--config <path>`        | Explicit path to `splint.config.ts/.mjs/.js`                                            | auto-discovered in `[dir]`      |
| `--biome-config <path>`  | Override the target repo's `biome.json` (`rank` / `check`)                              | repo's own `biome.json`         |
| `--changed`              | Only scan git-modified and untracked files                                              | `false`                         |
| `--diff`                 | Ratchet mode: only report enclosing symbols touched by `git diff` (implies `--changed`) | `false`                         |
| `--base <ref>`           | Git base ref for `--changed` / `--diff`                                                 | working tree vs `HEAD`          |
| `--files <csv>`          | Explicit comma-separated file list to lint                                              | all files                       |
| `-l, --limit <n>`        | Cap output to top `n` ranked symbols                                                    | all                             |
| `--rule <id>`            | Filter by handler ID or Biome category                                                  | all                             |
| `--min-callers <n>`      | Require at least `n` production callers                                                 | `0`                             |
| `--file <substring>`     | Only include files matching `<substring>`                                               | all                             |
| `--exclude <patterns>`   | Comma-separated path globs/prefixes to exclude                                          | none                            |
| `--include-test-callers` | Include test-file callers in blast-radius scoring                                       | `false`                         |
| `--hook claude`          | Emit Claude Code `Stop` hook block JSON (`check` / `hydrate`)                           | off                             |
| `--exit-zero`            | Exit with code `0` even when actionable diagnostics remain (`check` / `hydrate`)        | `false` (exits `1` on findings) |
| `--fail-on-violations`   | Exit with code `1` when actionable diagnostics remain (`rank`)                          | `false`                         |

---

## Architecture

Built with **Effect v4** (`effect`), **TypeScript 7**, and **`@effect/tsgo`**:

- `src/handlers.ts` — Declarative `defineConfig`, `defineHandler`, `evidence.*` builders, glob/matcher engine, and pure `planDiagnostic`.
- `src/presets/antiSlop.ts` — Exported `presets.typescriptBoundary()` and optional `presets.antiSlop()`.
- `src/configLoader.ts` — Loads `splint.config.ts/.mjs/.js` via `tsx/esm/api` with Effect `Predicate` validation.
- `src/services/BiomeService.ts` — Runs the target repo's own Biome binary/config (with fallback to bundled Biome) and decodes Biome JSON via Effect `Schema.fromJsonString`.
- `src/services/GitDiffService.ts` — Parses `git diff --unified=0` hunks and untracked files for `--changed` / `--diff` ratchet mode.
- `src/services/CodeGraphService.ts` & `tools/codegraph/hydrate-worker.mjs` — Single O(1) batched CodeGraph SDK pass resolving enclosing symbols, callers, callees, nearby types, target symbols, module exports, and example importers.
- `src/scoring.ts`, `src/pipeline.ts`, `src/services/ReportFormatter.ts`, `src/cli.ts` — Weighted blast-radius scoring, deduplicated shared reference rendering, Claude hook formatting, and `effect/cli` commands.

---

## Development

```bash
pnpm typecheck   # TypeScript 7 + Effect Language Service (@effect/tsgo)
pnpm lint        # Biome formatting + dogfooded anti-slop GritQL rules
pnpm test        # @effect/vitest unit, MockCodeGraphLayer, rule, and e2e tests
pnpm build       # Compile src/ -> dist/
```

See [AGENTS.md](./AGENTS.md) for Effect v4 conventions and agent guidelines.
