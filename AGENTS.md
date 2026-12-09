# splint Agent Guide

## Effect v4 Documentation (Mandatory)

Before writing or modifying any Effect code in this repository, read:

- `node_modules/effect/AGENTS.md`
- Relevant examples under `node_modules/effect/ai-docs/src/` (especially `01_effect/`, `09_testing/`, `60_child-process/`, and `70_cli/`)
- `node_modules/effect/src/` for any v4 APIs not covered in the guide

Key conventions:

- Use Effect v4 (`effect` 4.x) APIs: `Context.Service`, `Schema.TaggedError`, `Schema.Class`, `Effect.fn`, `Effect.fnUntraced`, `ChildProcess`/`ChildProcessSpawner` from `effect/process`, and `Command`/`Argument`/`Flag` from `effect/cli`.
- Parse all external/untrusted JSON (Biome/Oxlint diagnostics, CodeGraph worker output) through Effect `Schema` — never `JSON.parse(...) as T`.
- Use Effect `Predicate` helpers (`Predicate.isObject`, `Predicate.isString`, `Predicate.isFunction`, `Predicate.hasProperty`) instead of ad-hoc `typeof` checks.
- Avoid raw `try/catch` inside `Effect.gen` / `Effect.fn`; wrap throwing code in `Effect.try` or `Effect.tryPromise` and recover with `Effect.catchTag`.
- Agent-facing repair copy that mentions ignore directives or exemption configs must go through `resolveLinterMetadata(...)` (enforced in `src/presets/**` and `ReportFormatter`).
- Piped JSON enrichment goes through `enrichFromLinterJson` only — do not reintroduce `hydrateFromBiomeJson` or `hydrateFromLinterJson` (enforced by repo-guard).

## Typechecking (`@effect/tsgo`)

```bash
pnpm typecheck
pnpm build
```

## Linting & Anti-Slop Dogfooding (`@biomejs/biome`)

This repo dogfoods all vendored `biome-anti-slop` GritQL rules plus two Effect v4 GritQL rules located in `tools/biome/anti-slop/rules/`:

```bash
pnpm lint
```

Do not weaken or disable anti-slop rules to bypass diagnostics — fix the underlying type boundary instead.

## Testing (`@effect/vitest`)

```bash
pnpm test
```

Use `MockCodeGraphLayer`, `LinterService.layerMock`, `BiomeService.layerMock`, `OxlintService.layerMock`, and `GitDiffService.layerMock` for fast deterministic unit tests; never use `vi.mock` (rejected by `no-module-mocking.grit`).
