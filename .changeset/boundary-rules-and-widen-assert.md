---
"@zacharytamas/splint": minor
---

Expand built-in `typescriptBoundary` and `antiSlop` presets with 7 additional native TypeScript/correctness handlers (`ts/ban-ts-comment`, `ts/no-unnecessary-type-parameters`, `ts/no-base-to-string`, `ts/use-unknown-in-catch`, `ts/use-error-cause`, `ts/no-await-in-loop`, `ts/no-useless-catch`), tighten `ts/no-floating-promises` guidance, add `anti-slop/no-widen-then-assert` with Biome GritQL and Oxlint JS plugin parity, and sync all shareable Biome and Oxlint configs.
