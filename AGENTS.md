# slop-graph Agent Guide

## Effect v4 Documentation (Mandatory)

Before writing or modifying any Effect code in this repository, read:

- `node_modules/effect/AGENTS.md`
- Relevant examples under `node_modules/effect/ai-docs/src/` (especially `01_effect/`, `09_testing/`, `60_child-process/`, and `70_cli/`)
- `node_modules/effect/src/` for any v4 APIs not covered in the guide

Key conventions:

- Use Effect v4 (`effect` 4.x) APIs: `Context.Service`, `Schema.TaggedError`, `Schema.Class`, `Effect.fn`, `Effect.fnUntraced`, `ChildProcess`/`ChildProcessSpawner` from `effect/process`, and `Command`/`Argument`/`Flag` from `effect/cli`.
- Parse all external/untrusted JSON (Biome diagnostics, CodeGraph CLI output) through Effect `Schema` — never `JSON.parse(...) as T`.
- Avoid raw `try/catch` inside `Effect.gen` / `Effect.fn`; wrap throwing code in `Effect.try` or `Effect.tryPromise` and recover with `Effect.catchTag`.

## Typechecking (`@effect/tsgo`)

Run typechecking with the Effect Language Service on TypeScript 7:

```bash
pnpm typecheck
```
Build compiled output with:

```bash
pnpm build
```

## Linting & Anti-Slop Dogfooding (`@biomejs/biome`)

This repo dogfoods all vendored `biome-anti-slop` GritQL rules plus two Effect v4 GritQL rules located in `tools/biome/anti-slop/rules/`:

```bash
pnpm lint
```
Do not weaken or disable anti-slop rules to bypass diagnostics — fix the underlying type boundary instead.

## Testing (`@effect/vitest`)

Run unit and end-to-end tests:

```bash
pnpm test
```
Use `MockCodeGraphLayer` for fast deterministic unit tests; never use `vi.mock` (rejected by `no-module-mocking.grit`).
