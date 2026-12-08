---
"@zacharytamas/splint": minor
---

Surface 2-hop transitive production callers via `cg.getImpactRadius(symbolId, 2)` on `evidence.callers()` (default enabled, opt out with `includeTransitive: false`). Leaderboards append `(+M 2-hop)` when transitive callers exist and repair packets list up to 5 transitive callers with their bridging 1-hop symbol without altering the 1-hop blast-radius score formula.
