# @zacharytamas/splint

All notable changes to `@zacharytamas/splint` are documented in this file.
Releases and changelog entries are managed automatically with [Changesets](https://github.com/changesets/changesets).

## 0.5.1

### Patch Changes

- [#36](https://github.com/zacharytamas/splint/pull/36) [`613176d`](https://github.com/zacharytamas/splint/commit/613176dc8351480846d144896509bd3f6abe31a1) - Close the Biome GritQL gap for angle-bracket type assertions (`<T>x`) in `no-chained-type-assertions` and `no-json-parse-assertion`, matching the Oxlint plugin which already visited `TSTypeAssertion`.

## 0.5.0

### Minor Changes

- [#35](https://github.com/zacharytamas/splint/pull/35) [`caab2b7`](https://github.com/zacharytamas/splint/commit/caab2b7e282b4bfd7c65f255f2334ca6269e3406) - Add file-level importer enrichment (`evidence.fileImporters()`), callee `@deprecated`/JSDoc docstring extraction (`evidence.callees({ includeDocstrings: true })`, including top-level import lines where no enclosing function exists), and the composable `presets.architecture()` preset with paired Biome (`@zacharytamas/splint/configs/architecture`) and Oxlint (`oxlintConfigs.architecture()`) configs.

- [#30](https://github.com/zacharytamas/splint/pull/30) [`f678967`](https://github.com/zacharytamas/splint/commit/f6789679ca51020526e584d107ab1a3e9fdf27c3) - Expand built-in `typescriptBoundary` and `antiSlop` presets with 7 additional native TypeScript/correctness handlers (`ts/ban-ts-comment`, `ts/no-unnecessary-type-parameters`, `ts/no-base-to-string`, `ts/use-unknown-in-catch`, `ts/use-error-cause`, `ts/no-await-in-loop`, `ts/no-useless-catch`), tighten `ts/no-floating-promises` guidance, add `anti-slop/no-widen-then-assert` with Biome GritQL and Oxlint JS plugin parity, and sync all shareable Biome and Oxlint configs.

- [#35](https://github.com/zacharytamas/splint/pull/35) [`caab2b7`](https://github.com/zacharytamas/splint/commit/caab2b7e282b4bfd7c65f255f2334ca6269e3406) - Breaking changes and onboarding improvements:
  - Remove the `splint hydrate` CLI subcommand and fold piped stdin JSON support into `splint check --stdin` and `splint check --from <auto|biome|oxlint>` (`--from` implies `--stdin`).
  - Rename remaining `hydrate*` TypeScript exports and types to `enrich*` / `RepairPlan`: `HydrationPlan` -> `RepairPlan`, `HydratedDiagnostic` -> `EnrichedDiagnostic`, `hydrateDiagnostics` -> `enrichDiagnostics`, `hydrateFromLinterJson` -> `enrichFromLinterJson`, `HydrateJsonOptions` -> `EnrichJsonOptions`, `LocationHydrationPlan` -> `LocationEnrichmentPlan`, `BatchHydrationRequest` -> `BatchEnrichmentRequest`, `BatchHydrationResult` -> `BatchEnrichmentResult`, `CodeGraphService.ensureIndexedAndHydrate` -> `ensureIndexedAndEnrich`, and `hydrateLocationContext` -> `enrichLocationContext`.
  - Add `presets.all()` (all 51 built-in rule handlers) as the zero-config default whenever no `splint.config.*` exists or `presets` is omitted, backed by O(1) category-indexed handler matching (`compileHandlerIndex`).
  - Reorganize documentation into a concise `README.md` with dedicated guides in `docs/getting-started.md`, `docs/agent-hooks.md`, `docs/cli.md`, `docs/rules.md`, and `docs/custom-handlers.md`.

- [#33](https://github.com/zacharytamas/splint/pull/33) [`189822a`](https://github.com/zacharytamas/splint/commit/189822ae3723ea5b9ea03951aecccd7694f70f1e) - Add composable `presets.react()` handler preset with paired shareable Biome (`@zacharytamas/splint/configs/react`) and Oxlint (`oxlintConfigs.react()`, `@zacharytamas/splint/oxlint/react`) configs covering React hooks, effect discipline, and render stability (`exhaustive-deps`, `rules-of-hooks`, `set-state-in-effect`, `no-deriving-state-in-effects`, `no-nested-components`, and `no-array-index-key`) backed by live CodeGraph JSX caller and hook callee enrichment.

## 0.4.0

### Minor Changes

- [#24](https://github.com/zacharytamas/splint/pull/24) [`43b362e`](https://github.com/zacharytamas/splint/commit/43b362e5e16cfdb6ff94eee9b4a1caa198d6d213) - Classify 1-hop caller edges by resolver confidence (`exact`, `inferred`, `heuristic`) and surface unlinked dynamic call sites via `cg.getUnlinkedReferencesNamed(...)` in repair packets so agents see lower-confidence edges and hidden dynamic receivers before changing signatures.

- [#22](https://github.com/zacharytamas/splint/pull/22) [`04e6d74`](https://github.com/zacharytamas/splint/commit/04e6d7454735bce454c8fba79142e8ae48f423eb) - Add `evidence.importCycles({ limit? })` backed by a batched `cg.findCircularDependencies()` query and wire it into `BOUNDARY_EVIDENCE` so boundary-rule packets include circular imports involving the diagnostic's file.

- [#25](https://github.com/zacharytamas/splint/pull/25) [`ff84262`](https://github.com/zacharytamas/splint/commit/ff84262a8b966f2ad5c3c690d13edf6dcb7babf9) - Extract inline rationale comments (`WHY:`, `NOTE:`, `IMPORTANT:`, `RATIONALE:`, `HACK:`, `INVARIANT:`) and `ADR-NNNN` / `RFC-NNNN` citations from comment lines around each flagged symbol and its file header, rendering a `### Design Rationale & References` section on repair packets when present.

- [#23](https://github.com/zacharytamas/splint/pull/23) [`44e1b5f`](https://github.com/zacharytamas/splint/commit/44e1b5fd68ecb70e6124b95e1cc98d563bcc9d39) - Surface 2-hop transitive production callers via `cg.getImpactRadius(symbolId, 2)` on `evidence.callers()` (default enabled, opt out with `includeTransitive: false`). Leaderboards append `(+M 2-hop)` when transitive callers exist and repair packets list up to 5 transitive callers with their bridging 1-hop symbol without altering the 1-hop blast-radius score formula.

## 0.3.0

### Minor Changes

- [#9](https://github.com/zacharytamas/splint/pull/9) [`896d86f`](https://github.com/zacharytamas/splint/commit/896d86ff015eee855bf149636d2805a0845a79e0) Thanks [@zacharytamas](https://github.com/zacharytamas)! - Remove the unused public `hydrateFromBiomeJson` API. Use `hydrateFromLinterJson` with `format: "biome"` (or `"auto"`) instead.

- [#17](https://github.com/zacharytamas/splint/pull/17) [`9e20162`](https://github.com/zacharytamas/splint/commit/9e20162f521d660d7e12b2e1c1e0ef54798cd711) Thanks [@zacharytamas](https://github.com/zacharytamas)! - Add onboarding, context-budget, terminal polish, and documentation DX upgrades:
  - Add `splint init [dir]` (`--preset`, `--claude-hook`, `--dry-run`, `--force`, `--json`) to scaffold `splint.config.ts` (or `.mts` for CommonJS packages), respect ancestor configs in monorepos, print tailored Biome/Oxlint setup steps for the repo's package manager, and safely merge the Claude Code `Stop` hook into the repo root `.claude/settings.json` without clobbering existing settings or non-command hooks (e.g. `type: "prompt"`).
  - Add `--max-chars <n>` on `splint check` and `splint hydrate` (Markdown / `--hook claude` modes) to binary-search and pack complete top-ranked symbol packets within a character budget (preserving Markdown code fences whenever at least one packet fits, falling back cleanly for ultra-small budgets).
  - Add `NO_COLOR`-aware subtle ANSI styling for interactive `splint rank` leaderboards and a TTY-only stderr status line (with `-q, --quiet` opt-out).
  - Add [docs/rules.md](docs/rules.md) (complete Biome/Oxlint rule & preset matrix), [docs/custom-handlers.md](docs/custom-handlers.md) (authoring, exemptions, scoring, monorepos), and `AGENTS.md` / GitHub Actions PR-ratchet recipes in `README.md`.

- [#16](https://github.com/zacharytamas/splint/pull/16) [`2746cbc`](https://github.com/zacharytamas/splint/commit/2746cbc21282944cd788d9335433b6943f76c669) Thanks [@zacharytamas](https://github.com/zacharytamas)! - Add handler authoring, diagnostics, and IDE documentation improvements:
  - Add `splint doctor [dir]` (with `--json`) to inspect `splint.config.*` resolution/validation, duplicate handler IDs (across custom handlers and presets), detected linters/binaries (including `oxlint-tsgolint` availability for `--oxlint-type-aware`), and read-only CodeGraph index health.
  - Add `--unmatched` across `rank`, `check`, and `hydrate` to filter to diagnostics that matched no handler and append pasteable `handlers: [ ... ]` starter `defineHandler({ ... })` snippets.
  - Surface unresolved `evidence.symbol()` and `evidence.moduleExports()` references explicitly (with available symbol hints, Markdown warnings, and stderr notices) instead of silently omitting them while leaving dangling `References:` keys on repair packets.
  - Add full TSDoc/JSDoc documentation (with `@example` blocks) across `defineConfig`, `defineHandler`, `evidence.*`, `presets.*`, and `oxlintConfigs.*`.

### Patch Changes

- [#15](https://github.com/zacharytamas/splint/pull/15) [`ef5672f`](https://github.com/zacharytamas/splint/commit/ef5672fba03c6fab553fe6e4a0a641f7575fc037) Thanks [@zacharytamas](https://github.com/zacharytamas)! - Improve config and CLI developer experience:
  - Walk upwards within a git repository (stopping at `.git`) when auto-discovering `splint.config.{ts,mts,mjs,js}` in monorepos, and resolve config `exclude`, handler `include`/`exclude`, `linters[].configPath`, and `evidence.symbol()` / `evidence.moduleExports()` consistently relative to the discovered config directory. Outside git repositories, discovery stays scoped to the target directory.
  - Always display the active config source in `splint rank` and `splint check` output, including when falling back to `presets.typescriptBoundary()`.
  - Validate `splint.config.*` through a single Effect `Schema` with pinpoint path diagnostics and a hint when a preset factory is passed without calling it.
  - Make `--exclude` genuinely repeatable across `rank`, `check`, and `hydrate` (`--exclude a --exclude b` in addition to `--exclude a,b`).
  - Guard `splint hydrate` against interactive TTY stdin (exiting with code `2` and pipe usage examples, or failing open under `--hook claude`).

- [#7](https://github.com/zacharytamas/splint/pull/7) [`e23de4d`](https://github.com/zacharytamas/splint/commit/e23de4d492f6e71c1231c361128fc3e11f5ac9e4) Thanks [@zacharytamas](https://github.com/zacharytamas)! - Exempt `try/catch` inside `Effect.try` / `Effect.tryPromise` thunks from Biome `no-try-catch-in-effect-gen`, matching the Oxlint anti-slop plugin.

- [#8](https://github.com/zacharytamas/splint/pull/8) [`3ae8e6a`](https://github.com/zacharytamas/splint/commit/3ae8e6a1210770195cbc5ec48081fa453845c271) Thanks [@zacharytamas](https://github.com/zacharytamas)! - Flag raw `try/catch` inside unnamed `Effect.fn(function* () { ... })` in Biome `no-try-catch-in-effect-gen`, matching the Oxlint anti-slop plugin.

- [#6](https://github.com/zacharytamas/splint/pull/6) [`2060fd5`](https://github.com/zacharytamas/splint/commit/2060fd5ac58de69934df0fe5452403850ff5327e) Thanks [@zacharytamas](https://github.com/zacharytamas)! - Make Biome `no-unknown-returns` skip private/protected/# class field initializers, matching the Oxlint anti-slop plugin.

## 0.2.0

### Minor Changes

- Initial npm-ready release of `@zacharytamas/splint`:
  - Rule-aware linter diagnostic hydration CLI (`splint check`, `splint rank`, `splint hydrate`) backed by CodeGraph.
  - Auto-detection and adapters for Biome 2.6+ and Oxlint (including `--oxlint-type-aware`).
  - Declarative `splint.config.ts` handlers, `evidence.*` primitives, and built-in presets (`typescriptBoundary`, `antiSlop`, `antiSlopStrict`).
  - Native Biome 2.6 `biome-manifest.json` presets/plugins and shareable Oxlint configs + JS plugin.
  - Ratchet mode (`--changed` / `--diff`) and Claude Code `Stop` hook integration (`--hook claude`).
