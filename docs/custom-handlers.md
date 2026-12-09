# Custom handlers and config

Add a `splint.config.ts` (or `.mts`, `.mjs`, `.js`) to customize Splint for your repository. Each handler defines a pure `plan(diagnostic)` callback returning a `RepairPlan` (or `null` to skip a diagnostic). Splint batches and deduplicates every `evidence.*` request across Biome and Oxlint into one CodeGraph query per run.

If you omit `presets` in `splint.config.ts`, Splint keeps `presets.all()` active automatically so every built-in rule handler continues to work. Pass explicit `presets: [...]` to narrow or reorder built-in handlers, or pass `presets: []` to opt out completely.

## 1. Example `splint.config.ts`

```ts
import { defineConfig, evidence } from "@zacharytamas/splint"

export default defineConfig({
  // Optional: pin linters explicitly instead of auto-detecting repo configs
  // linters: ["biome", { name: "oxlint", typeAware: true }],

  // Optional: narrow built-in handlers (defaults to presets.all() when omitted)
  // presets: [presets.antiSlop()],

  // Optional path globs or prefixes excluded from Splint output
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

    // Native rule across Biome and Oxlint -> attach approved module exports + live in-repo example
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

## 2. Built-in `evidence.*` builders

| Builder                                                                             | What CodeGraph attaches in the batched pass                                                                                                             |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `evidence.enclosingSymbol()`                                                        | Enclosing function, method, or class name, signature, visibility, and numbered source snippet                                                           |
| `evidence.callers({ includeTests?, includeSnippets?, includeTransitive?, limit? })` | 1-hop production callers with call-site snippets and confidence tags, test-caller summary, unscored 2-hop callers, and unlinked (dynamic) call sites    |
| `evidence.callees({ includeSignatures?, includeDocstrings?, limit? })`              | 1-hop outbound callees and helpers, signatures, and optional `@deprecated` / JSDoc summaries (also resolves imported symbols on top-level import lines) |
| `evidence.nearbyTypes({ scopes?, limit? })`                                         | Candidate types and schemas prioritized by `caller-type`, `same-file`, and `imported`                                                                   |
| `evidence.symbol(filePath, symbolName)`                                             | Signature, docstring, and source of a target helper (deduplicated across packets)                                                                       |
| `evidence.moduleExports(filePath)`                                                  | Exported API surface of an approved module (deduplicated)                                                                                               |
| `evidence.exampleImporters(specifier, { limit? })`                                  | Live non-test in-repo examples importing `specifier` (deduplicated)                                                                                     |
| `evidence.importCycles({ limit? })`                                                 | Circular import chains through the diagnostic's file, shortest first (default limit `3`)                                                                |
| `evidence.fileImporters({ includeTests?, includeSnippets?, limit? })`               | Files that import the diagnostic's file, suited to barrel-file and cycle rules where no enclosing function exists                                       |

Any linter diagnostic that matches no handler falls back to its enclosing symbol and source snippet.

## 3. Discover unmatched diagnostics automatically

Instead of inspecting raw Biome or Oxlint JSON by hand, run:

```bash
pnpm exec splint rank . --unmatched
```

`--unmatched` filters output to diagnostics that matched no handler and prints a pasteable `handlers: [ ... ]` block with `defineHandler({ ... })` skeletons, normalized matchers, and deduplicated IDs.

## 4. Matching rules across Biome and Oxlint

Handlers run in order (`config.handlers` first, then `config.presets`), and the **first match wins**.

- **Biome built-in rules** emit slash-delimited categories such as `"lint/suspicious/noExplicitAny"` or `"lint/style/noRestrictedImports"`. You can match the full category or the trailing rule name (`"noExplicitAny"`).
- **Biome GritQL plugins** always emit `category: "plugin"`, so match them with `{ linter: "biome", category: "plugin", message: /.../ }`.
- **Oxlint native and JS plugin rules** emit normalized `<plugin>/<rule-name>` categories such as `"typescript/no-explicit-any"`, `"eslint/no-restricted-imports"`, or `"my-plugin/no-raw-fetch"`.
- **Dual-linter handlers** accept an array in `match` (logical OR):

```ts
import { defineHandler, evidence } from "@zacharytamas/splint"

export const describeCauseHandler = defineHandler({
  id: "repo/describe-thrown-value",
  match: [
    "repo/describe-thrown-value",
    { linter: "biome", category: "plugin", message: /Use describeCause/ },
  ],
  weight: 2,
  plan: () => ({
    title: "Use centralized describeCause helper",
    intent: "String(err) throws on null-prototype objects or throwing getters.",
    evidence: [evidence.symbol("src/untrusted.ts", "describeCause")],
    checklist: ["Replace `String(err)` with `describeCause(err)` from `src/untrusted.ts`."],
  }),
})
```

## 5. Exemptions: `plan: () => null` vs. linter `overrides`

| Mechanism                                            | Suppresses IDE and `biome` / `oxlint`? | Suppresses `splint`? | Best for                                                                         |
| ---------------------------------------------------- | -------------------------------------- | -------------------- | -------------------------------------------------------------------------------- |
| Linter `overrides` (`biome.json` / `.oxlintrc.json`) | Yes                                    | Yes                  | Permanent, intentional low-level runtime boundaries (such as `src/untrusted.ts`) |
| Handler `plan: () => null`                           | No                                     | Yes                  | Scoping Splint repair packets and Stop hooks without weakening IDE diagnostics   |

## 6. Understanding blast-radius scoring

Splint ranks symbols highest blast radius first so agents fix high-impact module boundaries before leaf helpers:

```text
score = max(1, round(weightedViolations * callerFactor * kindFactor * visibilityFactor))
```

- **`weightedViolations`**: Sum of handler weights per distinct rule ID with diminishing repeat multipliers (`1.0` for the first hit, `+0.5` for the second, `+0.25` for each additional hit of the same rule in one symbol).
- **`callerFactor`**: `effectiveCallers > 0 ? effectiveCallers + 1 : 0.5`, where cross-file production callers count `1.0`, same-file callers count `0.25`, and test callers are excluded by default (`--include-test-callers` includes them).
- **`kindFactor`**: `0.5` for passive declarations (`interface`, `type_alias`), `1.0` for executable symbols (`function`, `method`, `class`, and so on).
- **`visibilityFactor`**: `0.6` for non-exported (`private`) symbols, `1.0` for exported symbols.

Graph context beyond 1-hop callers is shown to the agent but never scored:

- **2-hop transitive callers** (`evidence.callers()` default; opt out with `includeTransitive: false`): up to 5 production symbols that call a 1-hop caller, each with the 1-hop symbol it goes through. Leaderboards show the count as `N (+M 2-hop)`.
- **Edge confidence**: 1-hop callers resolved by name-matching (`fuzzy`, `function-ref`, or resolver confidence below 0.9) are tagged `[inferred]`; heuristic edges or confidence below 0.7 are tagged `[heuristic]`.
- **Unlinked call sites**: references with the symbol's name that CodeGraph could not resolve (such as `target.persistInvoice()` on an `any` or interface receiver). Names under 4 characters, common built-in method names, runtime namespaces (`JSON.`, `Effect.`), and names with more than 25 unlinked references are skipped.
- **Rationale notes**: `WHY:`, `NOTE:`, `IMPORTANT:`, `RATIONALE:`, `HACK:`, and `INVARIANT:` comments plus `ADR-` and `RFC-` references near the symbol or in the file header.
- **Circular imports** (`evidence.importCycles()`): import cycles through the diagnostic's file.

## 7. Configuring graph context and rationale comments

2-hop callers, edge confidence tags, unlinked dynamic call sites, and rationale comments work automatically with no config changes. You only need handler options when you want `evidence.importCycles()` on a custom rule or want to opt out of 2-hop traversal on a noisy rule:

```ts
import { defineHandler, evidence } from "@zacharytamas/splint"

export const customBoundaryHandler = defineHandler({
  id: "repo/no-untyped-bus-payload",
  match: "repo/no-untyped-bus-payload",
  weight: 3,
  plan: () => ({
    title: "Decode event bus payloads at the handler boundary",
    intent: "Passing untyped payloads across modules hides breaking schema changes.",
    evidence: [
      evidence.enclosingSymbol(),
      // Opt out of 2-hop callers on high-fan-in helpers when 1-hop callers are enough:
      evidence.callers({ includeTransitive: false, limit: 8 }),
      evidence.nearbyTypes({ scopes: ["caller-type", "same-file", "imported"] }),
      // Surface circular import chains through the diagnostic's file (default limit: 3):
      evidence.importCycles({ limit: 3 }),
    ],
  }),
})
```

### Authoring comments for design rationale and references

Splint extracts `### Design Rationale & References` automatically from comment-only lines without requiring handler config:

- **Recognized tags** (case-insensitive): `WHY:`, `NOTE:`, `IMPORTANT:`, `RATIONALE:`, `HACK:`, and `INVARIANT:`.
- **Recognized doc references**: `ADR-NNNN` (normalized to 4 digits, such as `ADR-14` becoming `ADR-0014`) and `RFC-NNNN` (such as `RFC 9110` becoming `RFC-9110`).
- **Scanned regions**:
  - Contiguous comment lines immediately above the enclosing symbol (up to 15 lines).
  - Comment-only lines inside the enclosing symbol's body.
  - File-header comments before the first code statement (up to 25 lines; a leading `#!` shebang on line 1 is skipped).
- **Supported comment styles**: `//` line comments, multiline `/* ... */` or JSDoc blocks (with or without leading `*`), and JSX `{/* ... */}` or multiline `{\n  // ...\n}` comments. Trailing inline comments on code lines (such as `return x // WHY: ...`) and comment-like text inside strings, template literals, or JSX text are ignored.
- **Ordering and cap**: Up to 6 notes per packet, ordered with symbol-scoped notes first and file-header notes second.

```ts
// See ADR-14 for boundary decoding rules.

/*
  WHY: upstream webhook payloads arrive as stringified amounts.
*/
export function parseInvoice(raw: string) {
  // INVARIANT: amountCents is always a non-negative integer
  return JSON.parse(raw) // NOTE: trailing code comments are ignored
}
```

## 8. Monorepo path semantics

Inside a git repository, running `splint check packages/api` discovers a root `splint.config.ts` automatically (walking up to `.git`, never outside the repository):

- Linting stays scoped to `packages/api`.
- Config paths (`exclude`, handler `include` and `exclude`, `linters[].configPath`, `evidence.symbol()`, and `evidence.moduleExports()`) resolve relative to `dirname(configPath)` (the repo root).
- CodeGraph indexes at the root config directory, so cross-package `evidence.symbol("packages/shared/src/helpers.ts", "decodePayload")` and cross-package callers resolve across packages.

## 9. Debugging setup and broken references

- Run `pnpm exec splint doctor .` (or `--json`) to verify config loading and schema validation, duplicate handler IDs across custom handlers and presets, detected linter configs and runnable binaries (including `oxlint-tsgolint` for `--oxlint-type-aware`), and read-only CodeGraph index health.
- If a handler references a renamed file or symbol in `evidence.symbol(...)` or `evidence.moduleExports(...)`, Splint omits the missing reference from packet headers, adds an `### Unresolved Evidence References` section with available symbol hints from that file, and emits `Warning [UnresolvedEvidence]` on `stderr`.
