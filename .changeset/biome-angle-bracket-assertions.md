---
"@zacharytamas/splint": patch
---

Close the Biome GritQL gap for angle-bracket type assertions (`<T>x`) in `no-chained-type-assertions` and `no-json-parse-assertion`, matching the Oxlint plugin which already visited `TSTypeAssertion`.
