---
"@zacharytamas/splint": minor
---

Add `evidence.importCycles({ limit? })` backed by a batched `cg.findCircularDependencies()` query and wire it into `BOUNDARY_EVIDENCE` so boundary-rule packets include circular imports involving the diagnostic's file.
