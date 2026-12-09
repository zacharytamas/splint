# Getting started

This guide shows you how to install Splint, wire its shareable presets into Biome or Oxlint, and verify your setup.

## Prerequisites

- Node.js >= 22.12
- Biome (>= 2.6) or Oxlint (install `oxlint-tsgolint` as well if you enable Oxlint type-aware rules)

Install Splint as a dev dependency:

```bash
pnpm add -D @zacharytamas/splint
```

## Verify your environment and run a first check

Splint auto-detects Biome and Oxlint configs from your target directory up to the `.git` root. On the first run that finds diagnostics, CodeGraph builds a local gitignored `.codegraph/` index and reuses it on later runs.

1. Check your environment, linter binaries, and CodeGraph health:

   ```bash
   pnpm exec splint doctor .
   ```

2. Print the blast-radius leaderboard to see which symbols carry the highest caller impact:

   ```bash
   pnpm exec splint rank .
   ```

3. Generate agent-ready Markdown repair packets for the top 5 hotspots:

   ```bash
   pnpm exec splint check . --format agent-md --limit 5
   ```

`splint check` exits `0` when clean, `1` when error-level diagnostics remain, and `2` on tool or configuration errors.

## Using Biome

Splint ships a native Biome 2.6 [`biome-manifest.json`](../biome-manifest.json), so your IDE, `biome check`, and `splint check` share the same rules without copying `.grit` files.

### Extend a preset in `biome.json`

Pick the core `anti-slop` preset (`typescript-boundary` plus 6 core GritQL rules):

```json
{
  "extends": ["@zacharytamas/splint/configs/anti-slop"]
}
```

Or pick another base preset:

- **Stricter syntax heuristics** (`anti-slop` plus 9 strict GritQL rules):

  ```json
  {
    "extends": ["@zacharytamas/splint/configs/anti-slop-strict"]
  }
  ```

- **Built-in TypeScript boundary rules only** (no GritQL plugins):

  ```json
  {
    "extends": ["@zacharytamas/splint/configs/typescript-boundary"]
  }
  ```

### Compose `architecture` and `react` presets

Add composable presets alongside your base preset in `extends`:

```json
{
  "extends": [
    "@zacharytamas/splint/configs/anti-slop",
    "@zacharytamas/splint/configs/architecture",
    "@zacharytamas/splint/configs/react"
  ]
}
```

### Scope presets in `overrides` or cherry-pick rules

To keep relative `.grit` plugins in a `biome.json` `overrides` block, reference the plugin preset instead of `extends`:

```json
{
  "overrides": [
    {
      "includes": ["packages/runtime/src/**", "!packages/runtime/src/untrusted.ts"],
      "plugins": ["./packages/runtime/lint/my-rule.grit", "@zacharytamas/splint/presets/anti-slop"]
    }
  ]
}
```

You can also enable individual GritQL plugins directly:

```json
{
  "plugins": [
    "@zacharytamas/splint/no-unknown-returns",
    "@zacharytamas/splint/no-chained-type-assertions"
  ]
}
```

## Using Oxlint

Splint ships shareable Oxlint configs (TypeScript and JSON) plus a JS plugin in standard ESLint v9 `{ meta, rules }` format implementing the 6 core `anti-slop` rules.

### TypeScript config (`oxlint.config.ts`)

Import typed config builders from `@zacharytamas/splint/oxlint/configs`:

```ts
import { defineConfig } from "oxlint"
import { oxlintConfigs } from "@zacharytamas/splint/oxlint/configs"

export default defineConfig({
  extends: [
    oxlintConfigs.antiSlop({ typeAware: true }),
    oxlintConfigs.architecture({ typeAware: true }),
    oxlintConfigs.react(),
  ],
})
```

Available builders:

- `oxlintConfigs.typescriptBoundary()` enables syntax-only TypeScript boundary rules.
- `oxlintConfigs.typeAware()` adds `oxlint-tsgolint` type-aware boundary rules (requires `oxlint-tsgolint` installed).
- `oxlintConfigs.antiSlop({ typeAware? })` enables `typescriptBoundary` (or `typeAware` when `true`) plus the 6 core `anti-slop` JS plugin rules.
- `oxlintConfigs.architecture({ typeAware? })` enables `import/no-cycle`, `oxc/no-barrel-file`, and `typescript/no-deprecated` when `typeAware: true`.
- `oxlintConfigs.react()` enables React hooks, effect discipline, and render-stability rules.

When running Oxlint type-aware rules through Splint, pass `--oxlint-type-aware` on the CLI or set `{ name: "oxlint", typeAware: true }` in `splint.config.ts`.

### JSON config (`.oxlintrc.json`)

Oxlint resolves JSON `"extends"` entries as file paths relative to `.oxlintrc.json` instead of `package.json` exports, so point to the JSON files under `node_modules`:

```json
{
  "extends": [
    "./node_modules/@zacharytamas/splint/tools/oxlint/anti-slop.json",
    "./node_modules/@zacharytamas/splint/tools/oxlint/architecture.json",
    "./node_modules/@zacharytamas/splint/tools/oxlint/react.json"
  ]
}
```

Available JSON files under `node_modules/@zacharytamas/splint/tools/oxlint/`:

- `typescript-boundary.json`
- `type-aware.json`
- `anti-slop.json`
- `architecture.json`
- `react.json`

### Enable the JS plugin directly

You can also load only the `anti-slop` JS plugin rules via `jsPlugins`:

```json
{
  "jsPlugins": ["@zacharytamas/splint/oxlint/plugin"],
  "rules": {
    "anti-slop/no-unknown-returns": "error",
    "anti-slop/no-chained-type-assertions": "error"
  }
}
```

## Using Biome and Oxlint together

When a repository has both a Biome config and an Oxlint config, `splint check` and `splint rank` run both linters in parallel and merge diagnostics into unified symbol packets. Use `--linter biome` or `--linter oxlint` on the CLI (or set `linters` in `splint.config.ts`) to run only one linter.

## Adding an optional `splint.config.ts`

You do not need a `splint.config.ts` to use any built-in preset. All 51 built-in handlers (`presets.all()`) are enabled automatically, and handlers stay dormant unless your linter emits a matching rule.

Create a `splint.config.ts` (or `splint.config.mts` in CommonJS packages) when you want to:

- Add custom handlers for repo-specific plugin rules or `noRestrictedImports`.
- Exclude paths from Splint output without changing your linter config.
- Pin `linters` or `--oxlint-type-aware` defaults.
- Narrow built-in presets explicitly (or pass `presets: []` to opt out).

Run `pnpm exec splint init .` to scaffold the config file. See [Custom handlers and config](./custom-handlers.md) for the full configuration guide.
