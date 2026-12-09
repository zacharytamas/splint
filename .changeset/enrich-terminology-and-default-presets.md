---
"@zacharytamas/splint": minor
---

Breaking changes and onboarding improvements:

- Remove the `splint hydrate` CLI subcommand and fold piped stdin JSON support into `splint check --stdin` and `splint check --from <auto|biome|oxlint>` (`--from` implies `--stdin`).
- Rename remaining `hydrate*` TypeScript exports and types to `enrich*` / `RepairPlan`: `HydrationPlan` -> `RepairPlan`, `HydratedDiagnostic` -> `EnrichedDiagnostic`, `hydrateDiagnostics` -> `enrichDiagnostics`, `hydrateFromLinterJson` -> `enrichFromLinterJson`, `HydrateJsonOptions` -> `EnrichJsonOptions`, `LocationHydrationPlan` -> `LocationEnrichmentPlan`, `BatchHydrationRequest` -> `BatchEnrichmentRequest`, `BatchHydrationResult` -> `BatchEnrichmentResult`, `CodeGraphService.ensureIndexedAndHydrate` -> `ensureIndexedAndEnrich`, and `hydrateLocationContext` -> `enrichLocationContext`.
- Add `presets.all()` (all 51 built-in rule handlers) as the zero-config default whenever no `splint.config.*` exists or `presets` is omitted, backed by O(1) category-indexed handler matching (`compileHandlerIndex`).
- Reorganize documentation into a concise `README.md` with dedicated guides in `docs/getting-started.md`, `docs/agent-hooks.md`, `docs/cli.md`, `docs/rules.md`, and `docs/custom-handlers.md`.
