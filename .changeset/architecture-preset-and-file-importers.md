---
"@zacharytamas/splint": minor
---

Add file-level importer enrichment (`evidence.fileImporters()`), callee `@deprecated`/JSDoc docstring extraction (`evidence.callees({ includeDocstrings: true })`, including top-level import lines where no enclosing function exists), and the composable `presets.architecture()` preset with paired Biome (`@zacharytamas/splint/configs/architecture`) and Oxlint (`oxlintConfigs.architecture()`) configs.
