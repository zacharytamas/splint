# Writing & Debugging Custom Handlers

Custom handlers in `splint.config.ts` turn raw linter diagnostics into domain-specific repair packets with canonical helpers, approved module exports, and live in-repo examples.

## 1. Discover Unmatched Diagnostics Automatically

Instead of inspecting raw Biome/Oxlint JSON by hand, run:

```bash
pnpm exec splint rank . --unmatched
```

`--unmatched` filters output to diagnostics that matched no handler and prints a pasteable `handlers: [ ... ]` block with `defineHandler({ ... })` skeletons, normalized matchers, and deduplicated IDs.

## 2. Matching Rules Across Biome & Oxlint

Handlers are evaluated in order (`config.handlers` first, then `config.presets`); **first match wins**.

- **Biome built-in rules** emit slash-delimited categories like `"lint/suspicious/noExplicitAny"` or `"lint/style/noRestrictedImports"`. You can match the full category or trailing rule name (`"noExplicitAny"`).
- **Biome GritQL plugins** always emit `category: "plugin"`, so match them with `{ linter: "biome", category: "plugin", message: /.../ }`.
- **Oxlint native & JS plugin rules** emit normalized `<plugin>/<rule-name>` categories like `"typescript/no-explicit-any"`, `"eslint/no-restricted-imports"`, or `"my-plugin/no-raw-fetch"`.
- **Dual-linter handlers** can accept an array in `match` (logical OR):

```ts
import { defineHandler, evidence } from "@zacharytamas/splint"

export const describeCauseHandler = defineHandler({
  id: "repo/describe-thrown-value",
  match: [
    "repo/describe-thrown-value", // Oxlint JS plugin rule ID
    { linter: "biome", category: "plugin", message: /Use describeCause/ }, // Biome GritQL plugin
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

## 3. Exemptions: `plan: () => null` vs. Linter `overrides`

| Mechanism                                            | Suppresses IDE & `biome`/`oxlint`? | Suppresses `splint`? | Best For                                                                      |
| ---------------------------------------------------- | ---------------------------------- | -------------------- | ----------------------------------------------------------------------------- |
| Linter `overrides` (`biome.json` / `.oxlintrc.json`) | Yes                                | Yes                  | Permanent, intentional low-level runtime boundaries (e.g. `src/untrusted.ts`) |
| Handler `plan: () => null`                           | No                                 | Yes                  | Scoping Splint repair packets / Stop hooks without weakening IDE diagnostics  |

## 4. Understanding Blast-Radius Scoring

Splint ranks symbols highest blast radius first so agents fix high-leverage module boundaries before leaf helpers:

```text
score = max(1, round(weightedViolations × callerFactor × kindFactor × visibilityFactor))
```

- **`weightedViolations`**: Sum of handler weights per distinct rule ID with diminishing repeat multipliers (`1.0` for 1st, `+0.5` for 2nd, `+0.25` for each additional hit of the same rule in one symbol).
- **`callerFactor`**: `effectiveCallers > 0 ? effectiveCallers + 1 : 0.5`, where cross-file production callers count `1.0`, same-file callers count `0.25`, and test callers are excluded by default (`--include-test-callers` includes them).
- **`kindFactor`**: `0.5` for passive declarations (`interface`, `type_alias`), `1.0` for executable symbols (`function`, `method`, `class`, etc.).
- **`visibilityFactor`**: `0.6` for non-exported (`private`) symbols, `1.0` for exported symbols.

Graph context beyond 1-hop callers is shown to the agent but never scored:

- **2-hop transitive callers** (`evidence.callers()` default; opt out with `includeTransitive: false`): up to 5 production symbols that call a 1-hop caller, each with the 1-hop symbol it goes through. Leaderboards show the count as `N (+M 2-hop)`.
- **Edge confidence**: 1-hop callers resolved by name-matching (`fuzzy`, `function-ref`, or resolver confidence below 0.9) are tagged `[inferred]`; heuristic edges or confidence below 0.7 are tagged `[heuristic]`.
- **Unlinked call sites**: references with the symbol's name that CodeGraph could not resolve (e.g. `target.persistInvoice()` on an `any` or interface receiver). Names under 4 characters, common built-in method names, runtime namespaces (`JSON.`, `Effect.`, ...), and names with more than 25 unlinked references are skipped.
- **Rationale notes**: `WHY:`/`NOTE:`/`IMPORTANT:`/`RATIONALE:`/`HACK:`/`INVARIANT:` comments and `ADR-`/`RFC-` references near the symbol or in the file header.
- **Circular imports** (`evidence.importCycles()`, included in both `presets.typescriptBoundary()` and `presets.antiSlop()`): import cycles through the diagnostic's file.

## 5. Configuring Graph Context & Rationale Comments

2-hop callers, edge confidence tags, unlinked dynamic call sites, and rationale comments work automatically with no config changes. You only need handler options when you want to request `evidence.importCycles()` on a custom rule or opt out of 2-hop traversal on a noisy rule:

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

### Authoring Comments for Design Rationale & References

Splint extracts `### Design Rationale & References` automatically from comment-only lines without requiring any handler config:

- **Recognized tags** (case-insensitive): `WHY:`, `NOTE:`, `IMPORTANT:`, `RATIONALE:`, `HACK:`, and `INVARIANT:`.
- **Recognized doc references**: `ADR-NNNN` (normalized to 4 digits, e.g. `ADR-14` -> `ADR-0014`) and `RFC-NNNN` (e.g. `RFC 9110` -> `RFC-9110`).
- **Scanned regions**:
  - Contiguous comment lines immediately above the enclosing symbol (up to 15 lines).
  - Comment-only lines inside the enclosing symbol's body.
  - File-header comments before the first code statement (up to 25 lines; a leading `#!` shebang on line 1 is skipped cleanly).
- **Supported comment styles**: `//` line comments, multiline `/* ... */` or JSDoc blocks (with or without leading `*`), and JSX `{/* ... */}` or multiline `{\n  // ...\n}` comments. Trailing inline comments on code lines (such as `return x // WHY: ...`) and comment-like text inside strings, template literals, or JSX text are intentionally ignored.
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

## 6. Monorepo Path Semantics

Inside a git repository, running `splint check packages/api` discovers a root `splint.config.ts` automatically (walking up to `.git`, never outside the repository):

- Linting stays scoped to `packages/api`.
- All config paths (`exclude`, handler `include`/`exclude`, `linters[].configPath`, and `evidence.symbol()` / `evidence.moduleExports()`) resolve consistently relative to `dirname(configPath)` (the repo root).
- CodeGraph indexes at the root config directory, so cross-package `evidence.symbol("packages/shared/src/helpers.ts", "decodePayload")` and cross-package callers resolve cleanly.

## 7. Debugging Setup & Broken References

- Run `pnpm exec splint doctor .` (or `--json`) to verify config loading/schema validation, duplicate handler IDs across custom handlers and presets, detected linter configs and runnable binaries (including `oxlint-tsgolint` for `--oxlint-type-aware`), and read-only CodeGraph index health.
- If a handler references a renamed file or symbol in `evidence.symbol(...)` or `evidence.moduleExports(...)`, Splint omits the dangling reference from packet headers, surfaces an `### Unresolved Evidence References` section (with available symbol hints from that file), and emits `Warning [UnresolvedEvidence]` on `stderr`.
