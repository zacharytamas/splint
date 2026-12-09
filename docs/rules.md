# Rule and preset reference

By default, Splint enables `presets.all()`, which loads all 51 built-in rule handlers across Biome and Oxlint. Built-in handlers stay dormant unless your linter emits a matching rule, so choosing presets in `biome.json` or `oxlint.config.ts` is the only preset setup you need.

If you want to narrow or reorder built-in handlers in `splint.config.ts`, pass explicit factories from `presets.*` (or `presets: []` to disable all built-in handlers).

## Presets overview

| Splint Handler Preset (`splint.config.ts`) | Matching Biome Config (`biome.json`)               | Matching Oxlint Config (`oxlint.config.ts`)                         | Rules Included                                  |
| ------------------------------------------ | -------------------------------------------------- | ------------------------------------------------------------------- | ----------------------------------------------- |
| `presets.all()` _(default)_                | Combine any configs below                          | Combine any builders below                                          | All 51 built-in handlers                        |
| `presets.typescriptBoundary()`             | `@zacharytamas/splint/configs/typescript-boundary` | `oxlintConfigs.typescriptBoundary()` or `oxlintConfigs.typeAware()` | 25 TypeScript boundary handlers                 |
| `presets.antiSlop()`                       | `@zacharytamas/splint/configs/anti-slop`           | `oxlintConfigs.antiSlop()` (or `{ typeAware: true }`)               | `typescriptBoundary` + 6 core `anti-slop` rules |
| `presets.antiSlopStrict()`                 | `@zacharytamas/splint/configs/anti-slop-strict`    | _(Biome GritQL only for the 9 strict rules)_                        | `antiSlop` + 9 strict syntax heuristics         |
| `presets.architecture()` _(composable)_    | `@zacharytamas/splint/configs/architecture`        | `oxlintConfigs.architecture()` (or `{ typeAware: true }`)           | 5 cross-file module architecture handlers       |
| `presets.react()` _(composable)_           | `@zacharytamas/splint/configs/react`               | `oxlintConfigs.react()`                                             | 6 React hooks and render-stability handlers     |

### Why Biome and Oxlint import specifiers differ

- **Biome 2.6+** resolves `"extends": ["@zacharytamas/splint/configs/anti-slop"]` and `"plugins": ["@zacharytamas/splint/presets/anti-slop"]` natively through [`biome-manifest.json`](../biome-manifest.json) (exported as `./biome` in `package.json`). Direct JSON paths are also exported as `@zacharytamas/splint/biome/anti-slop`, `@zacharytamas/splint/biome/anti-slop-strict`, `@zacharytamas/splint/biome/architecture`, `@zacharytamas/splint/biome/react`, and `@zacharytamas/splint/biome/typescript-boundary`.
- **Oxlint TypeScript config (`oxlint.config.ts`)** imports typed builders directly from `@zacharytamas/splint/oxlint/configs` (`oxlintConfigs.antiSlop()`, and so on) and loads the JS plugin via `@zacharytamas/splint/oxlint/plugin`.
- **Oxlint JSON config (`.oxlintrc.json`)** resolves `"extends"` entries as file paths relative to `.oxlintrc.json` rather than Node `package.json` `"exports"`, so JSON configs reference `./node_modules/@zacharytamas/splint/tools/oxlint/anti-slop.json` (while `jsPlugins` resolves `@zacharytamas/splint/oxlint/plugin` via Node module resolution).

---

## `presets.typescriptBoundary()` (25 handlers)

| Handler ID                          | Biome Category                            | Oxlint Rule(s)                                                                          | Oxlint Type-Aware? | Weight | Evidence Fetched                                       |
| ----------------------------------- | ----------------------------------------- | --------------------------------------------------------------------------------------- | ------------------ | -----: | ------------------------------------------------------ |
| `ts/no-unsafe-type-assertion`       | `lint/nursery/noUnsafeTypeAssertion`      | `typescript/no-unsafe-type-assertion`                                                   | Yes                |      3 | Enclosing, Callers, Callees, NearbyTypes, ImportCycles |
| `ts/no-explicit-any`                | `lint/suspicious/noExplicitAny`           | `typescript/no-explicit-any`                                                            | No                 |      3 | Enclosing, Callers, Callees, NearbyTypes, ImportCycles |
| `ts/no-non-null-assertion`          | `lint/style/noNonNullAssertion`           | `typescript/no-non-null-assertion`                                                      | No                 |      3 | Enclosing, Callers, Callees                            |
| `ts/no-misleading-return-type`      | `lint/nursery/noMisleadingReturnType`     | —                                                                                       | —                  |      3 | Enclosing, Callers, Callees                            |
| `ts/no-banned-types`                | `lint/complexity/noBannedTypes`           | `typescript/no-empty-object-type`, `no-wrapper-object-types`, `no-unsafe-function-type` | No                 |      1 | Enclosing, Callers, Callees, NearbyTypes, ImportCycles |
| `ts/no-useless-type-constraint`     | `lint/complexity/noUselessTypeConstraint` | `typescript/no-unnecessary-type-constraint`                                             | No                 |      1 | Enclosing                                              |
| `ts/prefer-as-const`                | `lint/style/useAsConstAssertion`          | `typescript/prefer-as-const`                                                            | No                 |      1 | Enclosing                                              |
| `ts/prefer-reduce-type-parameter`   | `lint/style/useReduceTypeParameter`       | `typescript/prefer-reduce-type-parameter`                                               | Yes                |      1 | Enclosing                                              |
| `ts/no-unsafe-return`               | —                                         | `typescript/no-unsafe-return`                                                           | Yes                |      3 | Enclosing, Callers, Callees, NearbyTypes, ImportCycles |
| `ts/no-unsafe-assignment`           | —                                         | `typescript/no-unsafe-assignment`                                                       | Yes                |      3 | Enclosing, Callers, Callees, NearbyTypes, ImportCycles |
| `ts/no-unsafe-argument`             | —                                         | `typescript/no-unsafe-argument`                                                         | Yes                |      3 | Enclosing, Callers, Callees, NearbyTypes, ImportCycles |
| `ts/no-unsafe-call`                 | —                                         | `typescript/no-unsafe-call`                                                             | Yes                |      3 | Enclosing, Callers, Callees                            |
| `ts/no-unsafe-member-access`        | —                                         | `typescript/no-unsafe-member-access`                                                    | Yes                |      3 | Enclosing, Callers, Callees, NearbyTypes, ImportCycles |
| `ts/no-floating-promises`           | —                                         | `typescript/no-floating-promises`                                                       | Yes                |      3 | Enclosing, Callers, Callees                            |
| `ts/no-misused-promises`            | —                                         | `typescript/no-misused-promises`                                                        | Yes                |      3 | Enclosing, Callers, Callees                            |
| `ts/explicit-module-boundary-types` | —                                         | `typescript/explicit-module-boundary-types`                                             | No                 |      2 | Enclosing, Callers, Callees, NearbyTypes, ImportCycles |
| `ts/switch-exhaustiveness-check`    | —                                         | `typescript/switch-exhaustiveness-check`                                                | Yes                |      2 | Enclosing, Callers, Callees, NearbyTypes, ImportCycles |
| `ts/only-throw-error`               | —                                         | `typescript/only-throw-error`, `typescript/prefer-promise-reject-errors`                | Yes                |      2 | Enclosing, Callers, Callees                            |
| `ts/ban-ts-comment`                 | `lint/suspicious/noTsIgnore`              | `typescript/ban-ts-comment`                                                             | No                 |      3 | Enclosing, Callers, Callees, NearbyTypes, ImportCycles |
| `ts/no-unnecessary-type-parameters` | —                                         | `typescript/no-unnecessary-type-parameters`                                             | Yes                |      3 | Enclosing, Callers, Callees, NearbyTypes, ImportCycles |
| `ts/no-base-to-string`              | —                                         | `typescript/no-base-to-string`, `typescript/restrict-template-expressions`              | Yes                |      2 | Enclosing, Callers, Callees, NearbyTypes, ImportCycles |
| `ts/use-unknown-in-catch`           | —                                         | `typescript/use-unknown-in-catch-callback-variable`                                     | Yes                |      2 | Enclosing, Callers, Callees                            |
| `ts/use-error-cause`                | `lint/style/useErrorCause`                | `eslint/preserve-caught-error`                                                          | No                 |      2 | Enclosing, Callers, Callees                            |
| `ts/no-await-in-loop`               | `lint/performance/noAwaitInLoops`         | `eslint/no-await-in-loop`                                                               | No                 |      1 | Enclosing, Callers, Callees                            |
| `ts/no-useless-catch`               | `lint/complexity/noUselessCatch`          | `eslint/no-useless-catch`                                                               | No                 |      2 | Enclosing, Callers, Callees                            |

---

## `presets.antiSlop()` (+ 6 core `anti-slop` rules)

Implemented with **full Biome GritQL and Oxlint JS plugin parity**:

| Handler ID                             | Biome Plugin Name                                 | Oxlint Rule ID                         | Weight | Evidence Fetched                                       | What It Catches                                                                                         |
| -------------------------------------- | ------------------------------------------------- | -------------------------------------- | -----: | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------- |
| `anti-slop/no-chained-type-assertions` | `@zacharytamas/splint/no-chained-type-assertions` | `anti-slop/no-chained-type-assertions` |      3 | Enclosing, Callers, Callees, NearbyTypes, ImportCycles | Double casts (`x as unknown as T`) that erase type incompatibility                                      |
| `anti-slop/no-unknown-returns`         | `@zacharytamas/splint/no-unknown-returns`         | `anti-slop/no-unknown-returns`         |      3 | Enclosing, Callers, Callees, NearbyTypes, ImportCycles | Exported functions and methods returning `unknown` or `Promise<unknown>`                                |
| `anti-slop/no-json-parse-assertion`    | `@zacharytamas/splint/no-json-parse-assertion`    | `anti-slop/no-json-parse-assertion`    |      3 | Enclosing, Callers, Callees, NearbyTypes, ImportCycles | Direct `JSON.parse(...) as T` casts without runtime validation                                          |
| `anti-slop/no-try-catch-in-effect-gen` | `@zacharytamas/splint/no-try-catch-in-effect-gen` | `anti-slop/no-try-catch-in-effect-gen` |      3 | Enclosing, Callers, Callees                            | Raw `try/catch` inside `Effect.gen` / `Effect.fn` (exempting `Effect.try` / `Effect.tryPromise` thunks) |
| `anti-slop/no-module-mocking`          | `@zacharytamas/splint/no-module-mocking`          | `anti-slop/no-module-mocking`          |      1 | Enclosing, Callers, Callees                            | `vi.mock` / `jest.mock` module monkey-patching instead of DI/service layers                             |
| `anti-slop/no-widen-then-assert`       | `@zacharytamas/splint/no-widen-then-assert`       | `anti-slop/no-widen-then-assert`       |      3 | Enclosing, Callers, Callees, NearbyTypes, ImportCycles | Widening a local binding (`const u: unknown = x`) only to assert it later (`u as T`)                    |

> **Note on `anti-slop/no-widen-then-assert`:** This rule intentionally tracks widened local bindings within the same function or module scope (without crossing closure boundaries) so Biome GritQL and Oxlint stay in exact parity. Under type-aware linters (`ts/no-unsafe-type-assertion`), it complements unsafe-assertion checking by catching `any` widenings (`const u: any = x; u as T`) and enforcing the invariant in syntax-only Oxlint configs.

---

## `presets.antiSlopStrict()` (+ 9 strict Biome GritQL rules)

Optional stricter syntax heuristics for codebases that want maximum boundary discipline:

| Handler ID                                     | Biome Plugin Name                                         | Weight | Evidence Fetched                                       | What It Catches                                                              |
| ---------------------------------------------- | --------------------------------------------------------- | -----: | ------------------------------------------------------ | ---------------------------------------------------------------------------- |
| `anti-slop/no-reflect-apply`                   | `@zacharytamas/splint/no-reflect-apply`                   |      1 | Enclosing, Callers, Callees                            | Untyped dynamic `Reflect.apply` dispatch                                     |
| `anti-slop/no-reflect-get`                     | `@zacharytamas/splint/no-reflect-get`                     |      1 | Enclosing, Callers, Callees, NearbyTypes, ImportCycles | Untyped dynamic `Reflect.get` property reads                                 |
| `anti-slop/no-runtime-typeof`                  | `@zacharytamas/splint/no-runtime-typeof`                  |      1 | Enclosing, Callers, Callees, NearbyTypes, ImportCycles | Ad-hoc `typeof` narrowing instead of boundary schemas or tagged unions       |
| `anti-slop/no-unsafe-dictionary-type`          | `@zacharytamas/splint/no-unsafe-dictionary-type`          |    0.5 | Enclosing, Callers, Callees, NearbyTypes, ImportCycles | `Record<string, unknown \| any \| object>` untyped dictionaries              |
| `anti-slop/no-known-value-widening`            | `@zacharytamas/splint/no-known-value-widening`            |      1 | Enclosing                                              | Explicit broad annotations (`: unknown`, `: object`) on already-known values |
| `anti-slop/no-object-parameters`               | `@zacharytamas/splint/no-object-parameters`               |      1 | Enclosing, Callers, Callees, NearbyTypes, ImportCycles | Bare `object` parameter types                                                |
| `anti-slop/no-unknown-type-aliases`            | `@zacharytamas/splint/no-unknown-type-aliases`            |      1 | Enclosing, Callers, Callees                            | Type aliases hiding `unknown` (`type Payload = unknown`)                     |
| `anti-slop/no-conditional-empty-object-spread` | `@zacharytamas/splint/no-conditional-empty-object-spread` |      1 | Enclosing                                              | `...(cond ? { k } : {})` conditional spreads                                 |
| `anti-slop/no-shape-in-symbol-names`           | `@zacharytamas/splint/no-shape-in-symbol-names`           |    0.5 | Enclosing, Callers                                     | Generic `*Shape` structural placeholder names                                |

---

## `presets.architecture()` (5 cross-file architecture handlers)

Included automatically in `presets.all()`, or composable alongside `presets.typescriptBoundary()` and `presets.antiSlop()`:

| Handler ID                  | Biome Category                                   | Oxlint Rule(s)                                            | Oxlint Type-Aware? | Weight | Evidence Fetched                                           |
| --------------------------- | ------------------------------------------------ | --------------------------------------------------------- | ------------------ | -----: | ---------------------------------------------------------- |
| `arch/no-import-cycles`     | `lint/suspicious/noImportCycles`                 | `import/no-cycle`                                         | No                 |      3 | Enclosing, ImportCycles, FileImporters, Callees            |
| `arch/no-barrel-file`       | `lint/performance/noBarrelFile`                  | `oxc/no-barrel-file`                                      | No                 |      2 | Enclosing, FileImporters, Callees                          |
| `arch/no-deprecated`        | `lint/suspicious/noDeprecatedImports`            | `typescript/no-deprecated`                                | Yes                |      2 | Enclosing, Callees (with `@deprecated` docblocks), Callers |
| `arch/no-private-imports`   | `lint/correctness/noPrivateImports`              | —                                                         | —                  |      2 | Enclosing, Callees (with docblocks)                        |
| `arch/cognitive-complexity` | `lint/complexity/noExcessiveCognitiveComplexity` | _(matches `sonarjs/cognitive-complexity` when installed)_ | No                 |      2 | Enclosing, Callers, Callees                                |

> **Note on `arch/no-deprecated`:** Under Biome (`lint/suspicious/noDeprecatedImports`), diagnostics sit on top-level `import` statements where no enclosing function exists, so the `Callers` list is empty while outbound `Callees` show the imported symbol's `@deprecated` docblock. Under Oxlint (`typescript/no-deprecated`), call-site diagnostics inside functions populate both `Callers` and `Callees`.

---

## `presets.react()` (6 React hooks and render-stability handlers)

Included automatically in `presets.all()`, or composable alongside other presets:

| Handler ID                           | Biome Category                                  | Oxlint Rule(s)                                                   | Oxlint Type-Aware? | Weight | Evidence Fetched                |
| ------------------------------------ | ----------------------------------------------- | ---------------------------------------------------------------- | ------------------ | -----: | ------------------------------- |
| `react/exhaustive-deps`              | `lint/correctness/useExhaustiveDependencies`    | `react-hooks/exhaustive-deps` (`react/exhaustive-deps`)          | No                 |      3 | Enclosing, Callers, Callees     |
| `react/rules-of-hooks`               | `lint/correctness/useHookAtTopLevel`            | `react-hooks/rules-of-hooks` (`react/rules-of-hooks`)            | No                 |      3 | Enclosing, Callers, Callees     |
| `react/set-state-in-effect`          | —                                               | `react/set-state-in-effect`                                      | No                 |      2 | Enclosing, Callers, Callees     |
| `react/no-deriving-state-in-effects` | —                                               | `react/no-deriving-state-in-effects`                             | No                 |      2 | Enclosing, Callers, Callees     |
| `react/no-nested-components`         | `lint/correctness/noNestedComponentDefinitions` | `react/no-unstable-nested-components`, `react/static-components` | No                 |      2 | Enclosing, Callers, Callees     |
| `react/no-array-index-key`           | `lint/suspicious/noArrayIndexKey`               | `react/no-array-index-key`                                       | No                 |      1 | Enclosing, Callers, NearbyTypes |
