# slop-graph

**Graph-Guided Anti-Slop Auto-Healer** for TypeScript repositories.

`slop-graph` combines two local-first tools into an Effect v4 CLI pipeline:

1. **[`biome-anti-slop`](https://github.com/NorbertBodziony/biome-anti-slop)** — opinionated Biome GritQL rules plus strict native Biome rules that reject low-evidence TypeScript patterns (`unknown` returns, ad-hoc `typeof` narrowing, chained type assertions, `Record<string, unknown>`, module mocking, etc.), extended with two experimental Effect v4 GritQL rules.
2. **[`codegraph`](https://github.com/colbymchenry/codegraph)** (`@colbymchenry/codegraph`) — a 100% local semantic code knowledge graph that indexes symbols, 1-hop callers/callees, and cross-file dependencies.

For every anti-slop diagnostic, `slop-graph` resolves the enclosing symbol, its 1-hop inbound callers, outbound callees, and nearby schema/type contracts, then emits:

- A **Blast-Radius Slop Leaderboard** (`slop-graph rank`) scored by `violations × max(1, inboundCallerCount)` so load-bearing boundary slop surfaces ahead of isolated leaf-node casts.
- **Graph-Hydrated Repair Packets** (`slop-graph check --format agent-md | json`) ready to pipe into a coding agent, post-edit hook, or CI check so low-evidence types can be fixed accurately on the first try.

---

## Quick Start

```bash
pnpm install
pnpm build

# 1. Rank anti-slop hotspots by blast radius on the included fixture repo
node dist/cli.js rank fixtures/sample-app

# 2. Emit agent-ready Markdown repair packets
node dist/cli.js check fixtures/sample-app --format agent-md

# 3. Emit machine-readable JSON (and exit 1 on violations for hooks/CI)
node dist/cli.js check fixtures/sample-app --format json --fail-on-violations
```

You can also run directly from TypeScript source during development:

```bash
pnpm dev rank fixtures/sample-app
pnpm dev check fixtures/sample-app --format agent-md
```

---

## CLI Reference

### `slop-graph rank [dir]`

Scans `[dir]` (defaults to `.`) with Biome anti-slop rules, ensures the target's `codegraph` index is initialized/up to date, and prints a blast-radius leaderboard.

| Flag                     | Description                                               | Default                                    |
| ------------------------ | --------------------------------------------------------- | ------------------------------------------ |
| `-l, --limit <n>`        | Maximum number of top-ranked symbols to display           | all                                        |
| `--rule <rule>`          | Filter diagnostics by rule ID or short name               | all rules                                  |
| `--min-callers <n>`      | Only include symbols with at least `n` production callers | `0`                                        |
| `--file <substring>`     | Only include files whose path contains `<substring>`      | all files                                  |
| `--include-test-callers` | Include test-file callers in blast-radius scoring         | `false`                                    |
| `--json`                 | Emit machine-readable JSON instead of a table             | `false`                                    |
| `--config <path>`        | Override the Biome configuration file                     | bundled `tools/biome/anti-slop/biome.json` |
| `--fail-on-violations`   | Exit with code `1` when violations are found              | `false`                                    |

### `slop-graph check [dir]`

Emits graph-hydrated repair packets ordered from highest blast radius to lowest.

| Flag                            | Description                                               | Default                                    |
| ------------------------------- | --------------------------------------------------------- | ------------------------------------------ |
| `-f, --format <agent-md\|json>` | Output format (`agent-md` or `json`)                      | `agent-md`                                 |
| `-l, --limit <n>`               | Maximum number of top-ranked repair packets to emit       | all                                        |
| `--rule <rule>`                 | Filter diagnostics by rule ID or short name               | all rules                                  |
| `--min-callers <n>`             | Only include symbols with at least `n` production callers | `0`                                        |
| `--file <substring>`            | Only include files whose path contains `<substring>`      | all files                                  |
| `--include-test-callers`        | Include test-file callers in blast-radius scoring         | `false`                                    |
| `--config <path>`               | Override the Biome configuration file                     | bundled `tools/biome/anti-slop/biome.json` |
| `--fail-on-violations`          | Exit with code `1` when violations are found              | `false`                                    |

### Post-Edit Hook / Pre-Commit Usage

Because `check --fail-on-violations` keeps `stdout` pure Markdown or JSON while setting exit code `1` on findings, it wires cleanly into agent hooks or git hooks:

```bash
# Example post-edit agent hook
slop-graph check ./src --format agent-md --fail-on-violations
```

---

## Sample Output

### Blast-Radius Leaderboard (`slop-graph rank fixtures/sample-app`)

```text
SLOP-GRAPH BLAST-RADIUS LEADERBOARD
Target: fixtures/sample-app
Graph:  6 files, 33 symbols, 51 edges (initialized)
Totals: 9 anti-slop violations across 4 symbols (cumulative blast radius: 17)

RANK  SCORE  VIOLS  CALLERS  SYMBOL                LOCATION                       RULES
---------------------------------------------------------------------------------------------------------
#1        9      3        3  parseInvoicePayload   src/invoiceParser.ts:3         no-json-parse-assertion, no-unknown-returns, noUnsafeTypeAssertion
#2        4      2        2  extractInvoiceAmount  src/invoiceParser.ts:11        no-runtime-typeof, no-unsafe-dictionary-type
#3        3      3        0  formatDebugSnapshot   src/debugLeaf.ts:1             no-chained-type-assertions, noUnsafeTypeAssertion
#4        1      1        0  syncBillingEffect     src/routes/billingRoute.ts:18  no-try-catch-in-effect-gen

Score formula: blastRadiusScore = violations * max(1, inboundCallerCount)
```

Notice that `extractInvoiceAmount` (2 violations × 2 callers = **4**) outranks `formatDebugSnapshot` (3 violations × 0 callers = **3**) despite having fewer raw lint errors.

### Graph-Hydrated Repair Packet Excerpt (`slop-graph check fixtures/sample-app --format agent-md`)

````markdown
## #1 `parseInvoicePayload` (function) — Blast Radius: 9

- **Location:** `src/invoiceParser.ts:3-9` `(raw: string): unknown`
- **Blast Radius Math:** `3 violations × max(1, 3 inbound callers) = 9`
- **Rules Triggered:** `anti-slop/no-json-parse-assertion`, `anti-slop/no-unknown-returns`, `biome/noUnsafeTypeAssertion`

### Offending Source

```ts
> 3 | export function parseInvoicePayload(raw: string): unknown {
> 4 |   const decoded = JSON.parse(raw) as { id?: string; amountCents?: number }
  5 |   return {
  6 |     schema: InvoiceSchema.id,
  7 |     payload: decoded
  8 |   }
  9 | }
```

### 1-Hop Inbound Callers (3)

- `handleAuditLog` (function) in `src/routes/auditRoute.ts:3` (calls at L4)
- `handleBillingWebhook` (function) in `src/routes/billingRoute.ts:6` (calls at L7)
- `handleExportCsv` (function) in `src/routes/exportRoute.ts:3` (calls at L4)

### Nearby Schemas & Domain Types (5)

- `Invoice` (interface, **imported**) in `src/schemas.ts:9`
- `InvoiceSchema` (constant, **imported**) in `src/schemas.ts:22`
- `BillingTier` (type_alias, **imported**) in `src/schemas.ts:1`
````

---

## Anti-Slop Ruleset

All GritQL rules live in `tools/biome/anti-slop/rules/` and are dogfooded on `slop-graph`'s own `src/` and `tests/` via the root `biome.json`.

### Vendored `biome-anti-slop` GritQL Rules (12)

- `no-chained-type-assertions`
- `no-conditional-empty-object-spread`
- `no-known-value-widening`
- `no-module-mocking`
- `no-object-parameters`
- `no-reflect-apply`
- `no-reflect-get`
- `no-runtime-typeof`
- `no-shape-in-symbol-names`
- `no-unknown-returns`
- `no-unknown-type-aliases`
- `no-unsafe-dictionary-type`

### Experimental Effect v4 GritQL Rules (2)

- `no-json-parse-assertion` — rejects `JSON.parse(...) as T` in favor of Effect `Schema.decodeUnknownEffect(Schema.fromJsonString(...))`.
- `no-try-catch-in-effect-gen` — rejects raw `try { ... } catch` blocks inside `Effect.gen`, `Effect.fn`, and `Effect.fnUntraced` in favor of `Effect.try` / `Effect.tryPromise` + `Effect.catchTag`.

### Strict Native Biome Rules (8)

`complexity/noBannedTypes`, `complexity/noUselessTypeConstraint`, `nursery/noMisleadingReturnType`, `nursery/noUnsafeTypeAssertion`, `style/noNonNullAssertion`, `style/useAsConstAssertion`, `style/useReduceTypeParameter`, `suspicious/noExplicitAny`.

---

## Architecture

Built with **Effect v4** (`effect`), **TypeScript 7**, and **`@effect/tsgo`**:

- `src/domain.ts` — Branded `Schema.Class` domain models and `Schema.TaggedError` error hierarchy (`BiomeError`, `CodeGraphError`, `ProcessExecutionError`).
- `src/rulesCatalog.ts` — Maps Biome native categories and GritQL `"plugin"` messages to canonical rule IDs and fix guidance.
- `src/services/BiomeService.ts` — `Context.Service` running `biome check --reporter=json` via `effect/process` and decoding stdout with `Schema.fromJsonString` (plus `BiomeService.layerMock`).
- `src/services/CodeGraphService.ts` — `Context.Service` managing `codegraph` indexing (`status`/`init`/`sync`/`index`), enclosing-symbol resolution, 1-hop callers/callees lookup, and nearby schema ranking (plus `MockCodeGraphLayer` for deterministic unit tests).
- `src/scoring.ts` & `src/pipeline.ts` — Aggregates diagnostics by enclosing symbol, computes `blastRadiusScore`, extracts numbered source snippets, and composes the analysis pipeline.
- `src/services/ReportFormatter.ts` — Renders the terminal leaderboard, Markdown repair packets, and schema-encoded JSON.
- `src/cli.ts` — `effect/cli` entrypoint wired with `NodeServices.layer` and `NodeRuntime.runMain`.

---

## Development

```bash
pnpm typecheck   # TypeScript 7 + Effect Language Service (@effect/tsgo)
pnpm lint        # Biome formatting + all 14 anti-slop GritQL rules
pnpm test        # @effect/vitest unit, MockCodeGraphLayer, and e2e tests
pnpm build       # Compile src/ -> dist/
```

See [AGENTS.md](./AGENTS.md) for Effect v4 conventions and agent guidelines.
