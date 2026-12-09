# splint

**Automatically tell coding agents how to heal your code.**

Splint turns Biome and Oxlint errors into call-graph repair packets with callers, types, and fix guidance.

A bare linter error tells an agent what failed on one line. The agent then spends 5 to 15 grep and file-read turns hunting for callers, domain types, and approved helpers before making its first edit.

Splint sits beside your existing Biome and Oxlint configs. It runs your configured rules, ranks broken symbols by blast radius using [CodeGraph](https://github.com/colbymchenry/codegraph), and outputs repair packets ready for your coding agent.

## Before and after

Without Splint, an agent only sees a rule name and a line number:

```text
packages/runtime/src/store/json.ts:8:47 anti-slop/no-unknown-returns
  This function exposes `unknown` to its caller.
```

With Splint, one call gives the agent the impact score, intent, design notes, and callers in a single packet:

````markdown
## #1 `parseJson` (function) - Blast Radius: 33

- **Location:** `packages/runtime/src/store/json.ts:8-14` `(text: string | undefined): unknown`
- **Score:** `round(3 weighted * 11 callerFactor * 1 kindFactor) = 33`

### Rule guidance (`anti-slop/no-unknown-returns`)

- **Intent:** Returning `unknown` across a module boundary pushes parsing onto every caller.
- **Preferred:** Decode and validate inside this function using a domain schema so callers receive a concrete contract.

### Design rationale and references

- [WHY] upstream payloads arrive as raw JSON strings before schema decoding (L7, symbol)
- [ADR-0014] See ADR-14 for boundary decoding rules (L1, file)

### 1-Hop production callers (10)

- `callEntries` (function) in `packages/runtime/src/execution/assemble.ts:278` (calls at L279)

  ```ts
    278 | function callEntries(message: Message) {
  > 279 |   const parsed = message.tool_calls == null ? undefined : parseJson(message.tool_calls)
    280 |   return Array.isArray(parsed)
  ```
- _2-hop transitive callers (3):_
  - `runTurn` (function) in `packages/runtime/src/execution/loop.ts:42` (via `callEntries`)
````

## Quick start

Requires Node.js >= 22.12, plus Biome (>= 2.6) or Oxlint (add `oxlint-tsgolint` if you enable Oxlint type-aware rules).

1. Install Splint as a dev dependency:

   ```bash
   pnpm add -D @zacharytamas/splint
   ```

2. Run `splint check` in your repository to generate Markdown repair packets:

   ```bash
   pnpm exec splint check . --format agent-md --limit 5
   ```

3. Optionally add a Claude Code end-of-turn `Stop` hook so errors in changed symbols block turn completion:

   ```bash
   pnpm exec splint init . --claude-hook
   ```

## How it works

Splint splits configuration into two clear responsibilities:

- **Your linter decides what fails.** Your existing `biome.json` (`biome.jsonc`) or Oxlint config (`.oxlintrc.json` or `oxlint.config.ts`) stays the single source of truth for rules, plugins, and file ignores. Splint detects both linters automatically and runs both in parallel when present.
- **Splint adds call-graph context and repair guidance.** All 51 built-in rule handlers (`presets.all()`) are active by default. Handlers only fire when your linter emits a matching rule, so you never configure presets twice.

Add an optional `splint.config.ts` (via `pnpm exec splint init .`) only when you want custom repo rule handlers, path exclusions, or explicit linter overrides.

## Built-in presets

Enable any of these shareable linter configs in Biome or Oxlint, and Splint pairs matching repair packets automatically:

| Preset                | Focus                                                                                                                                | Rules                        |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------- |
| `typescript-boundary` | Unsafe assertions, `any`, `!`, unsafe returns, floating promises                                                                     | 25 built-in TypeScript rules |
| `anti-slop`           | `typescript-boundary` plus 6 core boundary rules (`no-unknown-returns`, `no-json-parse-assertion`, `no-widen-then-assert`, and more) | 31 rules                     |
| `anti-slop-strict`    | `anti-slop` plus 9 strict Biome GritQL syntax checks (`no-runtime-typeof`, `no-unsafe-dictionary-type`, and more)                    | 40 rules                     |
| `architecture`        | Import cycles, barrel files, deprecated imports, private imports, cognitive complexity                                               | 5 rules                      |
| `react`               | Hook dependencies, rules of hooks, effect state sync, nested components, array index keys                                            | 6 rules                      |

See [Getting started](./docs/getting-started.md) to wire these into Biome or Oxlint, and [Rule and preset reference](./docs/rules.md) for every rule ID.

## Documentation

- [Getting started](./docs/getting-started.md) covers installation, Biome setup, Oxlint setup, and running both linters together.
- [Agent hooks and CI](./docs/agent-hooks.md) covers Claude Code `Stop` hooks, `AGENTS.md` snippets, GitHub Actions PR diff checks, and piping JSON over `--stdin`.
- [Rule and preset reference](./docs/rules.md) lists every built-in preset, Biome and Oxlint rule ID, score weight, and fetched CodeGraph evidence.
- [Custom handlers and config](./docs/custom-handlers.md) covers `splint.config.ts`, `evidence.*` builders, `--unmatched` handler generation, scoring, and rationale comments.
- [CLI reference](./docs/cli.md) documents `check`, `rank`, `doctor`, `init`, exit codes, and all CLI flags.

## Development

```bash
pnpm install
pnpm typecheck      # TypeScript 7 + Effect Language Service (@effect/tsgo)
pnpm lint           # Biome formatting + dogfooded anti-slop GritQL rules
pnpm build          # Clean and compile src/ to dist/
pnpm test           # @effect/vitest unit, MockCodeGraphLayer, rule, and e2e tests
pnpm verify:pack    # publint, attw, tarball audit, and isolated consumer smoke test
pnpm release:check  # Full pre-release verification suite
```

Try Splint against the included sample repository:

```bash
node dist/cli.js rank fixtures/sample-app
node dist/cli.js check fixtures/sample-app --format agent-md --limit 5 --exit-zero
```

See [AGENTS.md](./AGENTS.md) for Effect v4 conventions and [RELEASING.md](./RELEASING.md) for the release workflow.

## License and acknowledgements

Licensed under the [MIT License](./LICENSE).

The optional `anti-slop` rules (Biome GritQL plugins and the Oxlint JS plugin) adapt concepts and wording from [dmmulroy/anti-slop](https://github.com/dmmulroy/anti-slop) (MIT). See [tools/biome/anti-slop/THIRD_PARTY_NOTICES.md](./tools/biome/anti-slop/THIRD_PARTY_NOTICES.md).
