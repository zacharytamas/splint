# splint

**Rule-aware linter diagnostic hydration (Biome & Oxlint) for coding agents**, backed by [CodeGraph](https://github.com/colbymchenry/codegraph).

A bare linter diagnostic tells an agent _what_ failed on a line — forcing it to burn 5–15 grep/read turns finding callers, callees, replacement helpers, or approved imports before making its first edit.

**`splint`** sits beside your repository's existing **`biome.json` / `biome.jsonc`** and/or **`.oxlintrc.json` / `oxlint.config.ts`**. It auto-detects your repo's configured linter(s), runs your repo's own rules (native Biome and Oxlint rules, Oxlint type-aware rules, Biome GritQL plugins, and Oxlint JS plugins), matches diagnostics to **declarative rule handlers** in `splint.config.ts`, executes **one batched O(1) pass** against a local CodeGraph index, and emits deduplicated, agent-ready repair packets — either on demand or automatically as an **end-of-turn `Stop` hook** so no violations survive a turn.

---

## Install & Quick Start

Requires Node.js >= 22.12 plus Biome (>= 2.6) and/or Oxlint (also install `oxlint-tsgolint` if using `--oxlint-type-aware`).

```bash
pnpm add -D @zacharytamas/splint

# 1. Scaffold splint.config.ts (or .mts for CJS) + optional Claude Stop hook
pnpm exec splint init .

# 2. Verify config, detected linters/binaries, and CodeGraph health
pnpm exec splint doctor .

# 3. Rank hotspots by weighted blast radius
pnpm exec splint rank .

# 4. Emit hydrated Markdown repair packets (exits 1 on error-level findings, 2 on tool/config errors)
pnpm exec splint check . --format agent-md --limit 5

# 5. Pipe Biome or Oxlint JSON directly into splint (format is auto-detected)
pnpm exec biome lint --reporter=json --max-diagnostics=none . \
  | pnpm exec splint hydrate .

pnpm exec oxlint --format=json . \
  | pnpm exec splint hydrate .
```

### What the Output Looks Like

````markdown
# Splint Repair Packets

- **Summary:** 13 diagnostic(s) across 12 symbol(s), ordered highest blast radius first (showing top 1 of 12).
- **Repair discipline:** Fix the underlying type boundary. Never evade rules with out-parameters (`fooInto(..., out)`), generic `<T>(x: T): T` cast wrappers (`as T`), widened types (`Record<string, unknown>` / `object`), or blind inline linter-ignore comments.

## Priority Leaderboard

| Rank |  Score | Violations |  Prod Callers | Symbol      | Location                               | Rules              |
| ---: | -----: | ---------: | ------------: | ----------- | -------------------------------------- | ------------------ |
|   #1 | **33** |          1 | 10 (+3 2-hop) | `parseJson` | `packages/runtime/src/store/json.ts:8` | no-unknown-returns |

## Rule Guide

### `anti-slop/no-unknown-returns` (weight 3) — Never return `unknown` (or `Promise<unknown>`) from exported APIs

- **Intent:** Returning `unknown` across a module boundary pushes parsing responsibility onto every inbound caller, multiplying ad-hoc casts and `typeof` checks across the codebase.
- **Preferred:** Decode and validate inside this function using a domain schema/type so every inbound caller receives a concrete contract.

---

## #1 `parseJson` (function) — Blast Radius: 33

- **Location:** `packages/runtime/src/store/json.ts:8-14` `(text: string | undefined): unknown`
- **Score:** `round(3 weighted × 11 callerFactor × 1 kindFactor) = 33`

### Design Rationale & References

- [WHY] upstream payloads arrive as raw JSON strings before schema decoding (L7, symbol)
- [ADR-0014] See ADR-14 for boundary decoding rules (L1, file)

### Circular Imports

- `packages/runtime/src/store/json.ts` -> `packages/runtime/src/execution/hooks.ts` -> `packages/runtime/src/store/json.ts`

### 1-Hop Production Callers (10)

_Showing usage snippets for 6 of 10 callers (distributed across files)._

- `callEntries` (function) in `packages/runtime/src/execution/assemble.ts:278` (calls at L279)

  ```ts
    278 | function callEntries(message: Message) {
  > 279 |   const parsed = message.tool_calls == null ? undefined : parseJson(message.tool_calls)
    280 |   return Array.isArray(parsed)
    281 |     ? parsed.filter(
  ```
- `metadataOf` (function) in `packages/runtime/src/execution/hooks.ts:77` (calls at L80) [inferred]

  ```ts
    79 |   if (typeof value !== "string") return INVALID
  > 80 |   const parsed = parseJson(value)
    81 |   return Predicate.isObject(parsed) ? parsed : INVALID
    82 | }
  ```
- _2-hop transitive callers (3):_
  - `runTurn` (function) in `packages/runtime/src/execution/loop.ts:42` (via `callEntries`)
- _Potential dynamic/unlinked call sites (1 unlinked reference(s) named `parseJson` — verify before changing signature):_
  - `adapter.parseJson` in `packages/runtime/src/plugins/bridge.ts:19`
````

---

## Configuration (`splint.config.ts`)

Your repository's linter config (**`biome.json` / `biome.jsonc`** and/or **`.oxlintrc.json` / `.oxlintrc.jsonc` / `oxlint.config.ts`**) stays the single source of truth for _what_ fails, which plugins run, and which files are excluded.

By default (`--linter auto`), `splint` walks up to the repository root to detect configured Biome and/or Oxlint configs and runs whichever linter(s) are present — including both in parallel when a repo uses both. You can also pin linters explicitly via `linters` in `splint.config.ts` or `--linter` on the CLI.

Add a `splint.config.ts` (or `.mts`/`.mjs`/`.js`) to define **rule-specific hydration handlers** — pure functions returning declarative `evidence.*` requests that `splint` batches and deduplicates automatically across both Biome and Oxlint diagnostics:

```ts
import { defineConfig, evidence, presets } from "@zacharytamas/splint"

export default defineConfig({
  // Optional: pin linters explicitly instead of auto-detecting repo configs
  // linters: ["biome", { name: "oxlint", typeAware: true }],

  // Optional built-in presets (all match both Biome and Oxlint rule IDs):
  //   presets.typescriptBoundary() | presets.antiSlop() | presets.antiSlopStrict() | presets.architecture() | presets.react()
  presets: [presets.typescriptBoundary()],

  // Optional path globs/prefixes excluded from splint output
  exclude: ["**/scripts/**"],

  // Repo-specific handlers (first match wins, checked before presets)
  handlers: [
    // Custom plugin rule (Oxlint JS plugin or Biome GritQL plugin) -> attach canonical helper once
    {
      id: "repo/describe-thrown-value",
      match: [
        "repo/describe-thrown-value",
        { linter: "biome", category: "plugin", message: /Use describeCause/ },
      ],
      weight: 2,
      plan: () => ({
        title: "Use centralized describeCause helper",
        intent:
          "Formatting arbitrary thrown values can throw again on null-prototype objects or throwing getters.",
        evidence: [evidence.symbol("src/untrusted.ts", "describeCause")],
        checklist: ["Import and call `describeCause(err)` from `src/untrusted.ts`."],
      }),
    },

    // Native rule across Biome & Oxlint -> attach approved module exports + live in-repo example
    {
      id: "repo/platform-import",
      match: {
        category: ["lint/style/noRestrictedImports", "eslint/no-restricted-imports"],
        message: /Use #platform/,
      },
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
      match: { category: ["plugin", "anti-slop/no-unknown-returns"], message: /untrusted/ },
      include: ["src/untrusted.ts"],
      plan: () => null,
    },
  ],
})
```

### Built-in `evidence.*` Primitives

| Primitive                                                                           | What it fetches in the batched CodeGraph pass                                                                                                          |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `evidence.enclosingSymbol()`                                                        | Enclosing function/method/class name, signature, visibility, and numbered source snippet                                                               |
| `evidence.callers({ includeTests?, includeSnippets?, includeTransitive?, limit? })` | 1-hop production callers with call-site snippets and confidence tags, test-caller summary, unscored 2-hop callers, and unlinked (dynamic) call sites   |
| `evidence.callees({ includeSignatures?, includeDocstrings?, limit? })`              | 1-hop outbound callees/helpers, signatures, and optional `@deprecated`/JSDoc summaries (also resolves imported symbols on top-level import lines)      |
| `evidence.nearbyTypes({ scopes?, limit? })`                                         | Candidate types/schemas prioritized by `caller-type`, `same-file`, and `imported`                                                                      |
| `evidence.symbol(filePath, symbolName)`                                             | Signature, docstring, and source of a canonical target helper (deduplicated across packets)                                                            |
| `evidence.moduleExports(filePath)`                                                  | Exported API surface of an approved module (deduplicated)                                                                                              |
| `evidence.exampleImporters(specifier, { limit? })`                                  | Live non-test in-repo examples already importing `specifier` (deduplicated)                                                                            |
| `evidence.importCycles({ limit? })`                                                 | Circular import chains through the diagnostic's file, shortest first (default limit `3`)                                                               |
| `evidence.fileImporters({ includeTests?, includeSnippets?, limit? })`               | Files that import the diagnostic's file (with import lines/statements), ideal for barrel-file and cycle diagnostics where no enclosing function exists |

Every packet also carries **Design Rationale & References** extracted from comments around the enclosing symbol and the file header: `WHY:`, `NOTE:`, `IMPORTANT:`, `RATIONALE:`, `HACK:`, `INVARIANT:` tags plus `ADR-NNNN` / `RFC-NNNN` references (comment lines only, max 6 per packet).

If no `splint.config.ts` exists in a repo, `splint` defaults to `presets.typescriptBoundary()`. Any linter diagnostic that matches no handler falls back cleanly to just its enclosing symbol + source snippet (no speculative guesses). Run `splint rank . --unmatched` to generate starter handlers for uncovered rules — see [Writing & Debugging Custom Handlers](./docs/custom-handlers.md).

---

## Bundled Presets & Plugins

`@zacharytamas/splint` ships first-class shareable presets and custom `anti-slop` rule implementations for both **Biome** and **Oxlint**. Both share the same 6 core `anti-slop` rules (`no-chained-type-assertions`, `no-json-parse-assertion`, `no-module-mocking`, `no-try-catch-in-effect-gen`, exported-only `no-unknown-returns`, and `no-widen-then-assert`) and pair with `presets.typescriptBoundary()` or `presets.antiSlop()` in `splint.config.ts` so every emitted rule gets weighted blast-radius scoring, CodeGraph hydration, and a `Rule Guide` entry. See the complete [Rule & Preset Reference](./docs/rules.md) for every rule's Biome/Oxlint ID, weight, and fetched evidence.

### Biome (2.6+)

Ships a native Biome 2.6 [`biome-manifest.json`](./biome-manifest.json) so your IDE, `biome check`, and `splint check` share the exact same rules with zero copied `.grit` files.

- **Core `anti-slop` preset** (TypeScript boundary rules + the 6 core GritQL plugins):

  ```json
  {
    "extends": ["@zacharytamas/splint/configs/anti-slop"]
  }
  ```

- **Strict `anti-slop-strict` preset** (adds 9 stricter syntax heuristics such as `no-unsafe-dictionary-type`, `no-runtime-typeof`, `no-reflect-get`, and `no-reflect-apply`; pair with `presets.antiSlopStrict()`):

  ```json
  {
    "extends": ["@zacharytamas/splint/configs/anti-slop-strict"]
  }
  ```

- **Built-in TypeScript boundary rules only** (pairs with `presets.typescriptBoundary()`):

  ```json
  {
    "extends": ["@zacharytamas/splint/configs/typescript-boundary"]
  }
  ```

- **Composable cross-file architecture preset** (`noImportCycles`, `noBarrelFile`, `noDeprecatedImports`, `noPrivateImports`, `noExcessiveCognitiveComplexity`; pairs with `presets.architecture()`):

  ```json
  {
    "extends": ["@zacharytamas/splint/configs/anti-slop", "@zacharytamas/splint/configs/architecture"]
  }
  ```

- **Composable React hooks & render-stability preset** (`useExhaustiveDependencies`, `useHookAtTopLevel`, `noNestedComponentDefinitions`, `noArrayIndexKey`; pairs with `presets.react()`):

  ```json
  {
    "extends": ["@zacharytamas/splint/configs/anti-slop", "@zacharytamas/splint/configs/react"]
  }
  ```

- **Scoped inside a `biome.json` `overrides` block** (keeps your own relative `.grit` plugins intact):

  ```json
  {
    "overrides": [
      {
        "includes": ["packages/runtime/src/**", "!packages/runtime/src/untrusted.ts"],
        "plugins": [
          "./packages/runtime/lint/my-rule.grit",
          "@zacharytamas/splint/presets/anti-slop"
        ]
      }
    ]
  }
  ```

- **Cherry-pick individual GritQL rules:**

  ```json
  {
    "plugins": [
      "@zacharytamas/splint/no-unknown-returns",
      "@zacharytamas/splint/no-chained-type-assertions"
    ]
  }
  ```

### Oxlint

Ships shareable Oxlint presets (TypeScript and JSON) plus a JS plugin (using the standard ESLint v9 `{ meta, rules }` plugin format) implementing the 6 core `anti-slop` rules.

- **TypeScript config (`oxlint.config.ts`):**

  ```ts
  import { defineConfig } from "oxlint"
  import { oxlintConfigs } from "@zacharytamas/splint/oxlint/configs"

  export default defineConfig({
    // Also available: oxlintConfigs.typescriptBoundary(), oxlintConfigs.typeAware(), oxlintConfigs.architecture(), oxlintConfigs.react()
    // Pass `{ typeAware: true }` to include `oxlint-tsgolint` type-aware boundary/deprecation rules
    extends: [oxlintConfigs.antiSlop()],
  })
  ```

- **JSON config (`.oxlintrc.json`):**

  ```json
  {
    "extends": ["./node_modules/@zacharytamas/splint/tools/oxlint/anti-slop.json"]
  }
  ```

  Other JSON presets: `typescript-boundary.json` (native syntax rules), `type-aware.json` (native + `oxlint-tsgolint` type-aware boundary rules), `architecture.json` (`import/no-cycle`, `oxc/no-barrel-file`), and `react.json` (React hooks, effect discipline, and render-stability rules).

- **Use the JS plugin directly in Oxlint (`jsPlugins`):**

  ```json
  {
    "jsPlugins": ["@zacharytamas/splint/oxlint/plugin"],
    "rules": {
      "anti-slop/no-unknown-returns": "error",
      "anti-slop/no-chained-type-assertions": "error"
    }
  }
  ```

---

## Always-On End-of-Turn `Stop` Hook (Ratchet Mode)

To keep an agent's turn completely free of new violations without interrupting mid-refactor edits or distracting it with legacy debt, wire `splint` as a Claude Code `Stop` hook in `.claude/settings.json`:

```json
{
  "hooks": {
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "pnpm exec splint check . --changed --diff --hook claude --limit 5"
          }
        ]
      }
    ]
  }
}
```

- **Clean turn (or warning-only turn):** outputs nothing, exits `0` immediately (CodeGraph is skipped completely when your linter(s) report 0 diagnostics on the changed files).
- **Error-level violations remaining in touched symbols:** outputs Claude Code's `{ "decision": "block", "reason": "<hydrated Markdown repair packets>" }` JSON so the agent fixes them before ending the turn. Pass `--fail-on-warnings` if you also want linter warnings to block.
- **Loop & error safety:** reads Claude Code's hook stdin payload and skips re-blocking when `stop_hook_active` is `true`; fails open with a visible `systemMessage` + `stderr` note if an internal git/linter/CodeGraph error occurs.
- **Local graph index:** on the first run with diagnostics, CodeGraph creates a local gitignored `.codegraph/` SQLite index in the target directory (subsequent runs reuse/sync it incrementally).
- For other harnesses (Codex, Cursor, CI, pre-commit): use `splint check . --changed --diff --format agent-md` (exits `1` automatically on error-level findings, `2` on tool/config errors; pass `--exit-zero` to always exit `0`).
- **Quick setup:** run `pnpm exec splint init . --claude-hook` to merge the `Stop` hook safely into `.claude/settings.json` without overwriting existing hooks.

### `AGENTS.md` / `CLAUDE.md` Snippet

```markdown
## Lint & Boundary Hygiene

Before finishing a turn, run `pnpm exec splint check . --changed --diff --format agent-md --limit 5`.
Fix the underlying type boundary rather than evading rules with casts (`as T`), widened types (`Record<string, unknown>`), or inline ignore comments.
```

### GitHub Actions PR Ratchet

```yaml
- name: Splint PR diff ratchet
  run: pnpm exec splint check . --diff --base "origin/${{ github.base_ref }}" --format agent-md --limit 10
```

---

## CLI Reference

### `splint check [dir]`

Runs the target repo's configured linter(s) (Biome, Oxlint, or both) and emits hydrated repair packets (`--format agent-md | json` or `--hook claude`). Exits `0` when clean (or with `--exit-zero`), `1` when error-level diagnostics remain (or warnings with `--fail-on-warnings`), and `2` on tool/config errors.

### `splint rank [dir]`

Prints a terminal blast-radius leaderboard (or `--json`) weighted by handler severity, diminishing per-rule repeats, visibility (`private` discount), and caller scope (cross-file `1.0` vs. same-file `0.25`). Exits `0` by default (`1` with `--fail-on-violations`, `2` on tool/config errors).

### `splint hydrate [dir]`

Reads Biome (`biome lint --reporter=json`) or Oxlint (`oxlint --format=json`) output from `stdin` (auto-detected by default, or override with `--from biome|oxlint`) and hydrates it with `splint.config.ts` + CodeGraph. Shares `check`'s exit-code semantics.

### `splint doctor [dir]`

Inspects `splint.config.*` discovery and validation, duplicate handler IDs (across custom handlers and presets), detected Biome/Oxlint configs and binaries (including `oxlint-tsgolint` availability for `--oxlint-type-aware`), and read-only CodeGraph index health (supports `--json`). Exits `0` when healthy (including warnings) and `1` when any error-level check fails.

### `splint init [dir]`

Scaffolds `splint.config.ts` (or `splint.config.mts` in CommonJS packages) with your chosen `--preset` (`typescript-boundary`, `anti-slop`, or `anti-slop-strict`) and prints tailored Biome/Oxlint setup commands. Pass `--claude-hook` to safely merge a ratchet-mode `Stop` hook into `.claude/settings.json`, `--dry-run` to preview without writing, or `--force` to overwrite an existing config.

### Shared Flags

| Flag                     | Description                                                                                  | Default                        |
| ------------------------ | -------------------------------------------------------------------------------------------- | ------------------------------ |
| `--config <path>`        | Explicit path to `splint.config.ts/.mjs/.js`                                                 | auto-discovered up to `.git`   |
| `--linter <spec>`        | Linter(s) to run: `auto`, `biome`, `oxlint`, or `biome,oxlint` (`rank` / `check` / `doctor`) | `auto` (runs detected configs) |
| `--biome-config <path>`  | Override the target repo's `biome.json` (also enables `biome` in `auto` mode)                | repo's own `biome.json`        |
| `--oxlint-config <path>` | Override `.oxlintrc.json` / `oxlint.config.ts` (also enables `oxlint` in `auto` mode)        | repo's own Oxlint config       |
| `--oxlint-type-aware`    | Pass `--type-aware` to Oxlint (also enables `oxlint` in `auto` mode)                         | `false`                        |
| `--from <format>`        | Stdin JSON format for `hydrate` (`auto`, `biome`, `oxlint`)                                  | `auto`                         |
| `--changed`              | Only scan git-modified and untracked files                                                   | `false`                        |
| `--diff`                 | Ratchet mode: only report enclosing symbols touched by `git diff` (implies `--changed`)      | `false`                        |
| `--base <ref>`           | Git base ref for `--changed` / `--diff`                                                      | working tree vs `HEAD`         |
| `--files <csv>`          | Explicit comma-separated file list to lint                                                   | all files                      |
| `-l, --limit <n>`        | Cap output to top `n` ranked symbols                                                         | all                            |
| `--max-chars <n>`        | Cap Markdown output to at most `n` chars by packing complete top-ranked symbol packets       | unlimited                      |
| `--rule <id>`            | Filter by handler ID or linter rule category                                                 | all                            |
| `--min-callers <n>`      | Require at least `n` effective callers                                                       | `0`                            |
| `--file <substring>`     | Only include files matching `<substring>`                                                    | all                            |
| `--exclude <patterns>`   | Comma-separated or repeatable path globs/prefixes to exclude                                 | none                           |
| `--unmatched`            | Only include diagnostics matching no handler and emit starter `defineHandler` snippets       | `false`                        |
| `--include-test-callers` | Include test-file callers in blast-radius scoring                                            | `false`                        |
| `-q, --quiet`            | Suppress interactive stderr progress messages                                                | `false`                        |
| `--hook claude`          | Emit Claude Code `Stop` hook block JSON (`check` / `hydrate`)                                | off                            |
| `--fail-on-warnings`     | Treat warning-level diagnostics as blocking (exit `1` / block Stop hook)                     | `false`                        |
| `--exit-zero`            | Exit with code `0` even when actionable diagnostics remain (`check` / `hydrate`)             | `false` (exits `1` on errors)  |
| `--fail-on-violations`   | Exit with code `1` when blocking diagnostics remain (`rank`)                                 | `false`                        |

---

## Development

```bash
pnpm install
pnpm typecheck      # TypeScript 7 + Effect Language Service (@effect/tsgo)
pnpm lint           # Biome formatting + dogfooded anti-slop GritQL rules
pnpm build          # Clean & compile src/ -> dist/
pnpm test           # @effect/vitest unit, MockCodeGraphLayer, rule, and e2e tests
pnpm verify:pack    # publint, attw, tarball audit, and isolated consumer smoke test
pnpm release:check  # Full pre-release verification suite

# Try against the included fixture repo
node dist/cli.js rank fixtures/sample-app
node dist/cli.js check fixtures/sample-app --format agent-md --limit 5 --exit-zero
```

See [AGENTS.md](./AGENTS.md) for Effect v4 conventions and agent guidelines, and [RELEASING.md](./RELEASING.md) for the Changesets versioning and npm Trusted Publishing workflow.

---

## License & Acknowledgements

Licensed under the [MIT License](./LICENSE).

The optional `anti-slop` rules (Biome GritQL plugins and Oxlint JS plugin) adapt concepts and wording from [dmmulroy/anti-slop](https://github.com/dmmulroy/anti-slop) (MIT) — see [tools/biome/anti-slop/THIRD_PARTY_NOTICES.md](./tools/biome/anti-slop/THIRD_PARTY_NOTICES.md).
