---
"@zacharytamas/splint": minor
---

Classify 1-hop caller edges by resolver confidence (`exact`, `inferred`, `heuristic`) and surface unlinked dynamic call sites via `cg.getUnlinkedReferencesNamed(...)` in repair packets so agents see lower-confidence edges and hidden dynamic receivers before changing signatures.
