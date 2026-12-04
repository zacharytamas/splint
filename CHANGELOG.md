# @zacharytamas/splint

All notable changes to `@zacharytamas/splint` are documented in this file.
Releases and changelog entries are managed automatically with [Changesets](https://github.com/changesets/changesets).

## 0.2.0

### Minor Changes

- Initial npm-ready release of `@zacharytamas/splint`:
  - Rule-aware linter diagnostic hydration CLI (`splint check`, `splint rank`, `splint hydrate`) backed by CodeGraph.
  - Auto-detection and adapters for Biome 2.6+ and Oxlint (including `--oxlint-type-aware`).
  - Declarative `splint.config.ts` handlers, `evidence.*` primitives, and built-in presets (`typescriptBoundary`, `antiSlop`, `antiSlopStrict`).
  - Native Biome 2.6 `biome-manifest.json` presets/plugins and shareable Oxlint configs + JS plugin.
  - Ratchet mode (`--changed` / `--diff`) and Claude Code `Stop` hook integration (`--hook claude`).
