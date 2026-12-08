# Bugbot review rules

## Stack

This repository builds `@zacharytamas/splint`, a TypeScript ESM CLI running on Node 22 or newer with `@effect/tsgo`, Effect v4 (`effect` 4.x and `@effect/platform-node` 4.x), Biome 2, Oxlint, CodeGraph, and `@effect/vitest`.

Use Effect v4 APIs (`Context.Service`, `Schema.TaggedError`, `Schema.Class`, `Effect.fn`, `effect/cli`, and `effect/process`). Do not suggest Effect v3 APIs or `@effect/cli` and `@effect/platform` imports.

## Flag when

- External JSON from Biome, Oxlint, or `tools/codegraph/hydrate-worker.mjs` is coerced, defaulted, or sliced in a way that silently drops diagnostics or shifts line and column numbers instead of decoding through Effect `Schema`.
- Subprocess handling in `src/services/` confuses lint-violation exit codes with process crashes, drops stderr on failure, leaks child or worker processes, or mishandles working directories and argument passing.
- Effect code swallows typed errors, turns expected failures into defects, leaks scoped resources, or bypasses service layers (`LinterService`, `CodeGraphService`, `GitDiffService`) with direct I/O.
- Changes in `src/hydrationLogic.ts`, `src/pipeline.ts`, `src/scoring.ts`, or `src/presets/antiSlop.ts` break priority scoring, drop CodeGraph call-site context, or produce repair guidance that contradicts the active linter.
- Changes to anti-slop rules in `tools/biome/anti-slop/`, `src/oxlint/plugin.ts`, or `tools/oxlint/` diverge in parity without matching tests, or leave `package.json` `exports` and `files` out of sync.
- Changes to `src/cli.ts`, `src/index.ts`, or `package.json` break published subpath exports, CLI flags, exit codes, or machine-readable output formats.

## Do not flag

- Formatting, import order, type assertions, `any`, `typeof` checks, `vi.mock`, `JSON.parse(...) as T`, raw `try` and `catch` blocks in `Effect.gen`, hardcoded linter wording in presets or `ReportFormatter`, and legacy `hydrateFromBiomeJson` references. CI enforces these in `.github/workflows/ci.yml` via `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`, and `pnpm verify:pack`.
- Intentional anti-patterns and broken code inside `fixtures/` and `tests/fixtures/anti-slop-parity/`. Those files exist to trigger Biome and Oxlint rules during tests.
- Deliberate rule-triggering code snippets inside `tests/` that verify linter diagnostics or repo-guard rules.
- Vendored license and notice files under `tools/biome/anti-slop/`.
