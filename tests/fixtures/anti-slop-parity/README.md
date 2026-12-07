# Anti-slop Biome ↔ Oxlint parity fixtures

Intentional rule violations used by `tests/anti-slop-parity.test.ts`.
Excluded from root `biome check` so dogfooding does not fight the corpus.
Do not "fix" these files — the parity test asserts both linters flag the same lines.
