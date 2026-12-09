import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem, Layer, Path, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { LintDiagnostic, SplintReport } from "../src/domain.js"
import { defineConfig, evidence } from "../src/handlers.js"
import { analyzeRepository, enrichDiagnostics } from "../src/pipeline.js"
import { BiomeService } from "../src/services/BiomeService.js"
import { CodeGraphService } from "../src/services/CodeGraphService.js"
import { GitDiffService } from "../src/services/GitDiffService.js"
import { LinterService } from "../src/services/LinterService.js"
import { OxlintService } from "../src/services/OxlintService.js"
import { PACKAGE_ROOT_DIR, resolveLocalBinary } from "../src/services/ProcessRunner.js"
import { ReportFormatter } from "../src/services/ReportFormatter.js"

const AdapterLayer = Layer.mergeAll(BiomeService.layer, OxlintService.layer).pipe(
  Layer.provideMerge(NodeServices.layer),
)

const LiveLayer = Layer.mergeAll(
  LinterService.layer,
  CodeGraphService.layer,
  GitDiffService.layer,
  ReportFormatter.layer,
).pipe(Layer.provideMerge(AdapterLayer))

const decodeReportJson = Schema.decodeUnknownEffect(Schema.fromJsonString(SplintReport))

const ClaudeHookOutputSchema = Schema.Struct({
  decision: Schema.optional(Schema.String),
  reason: Schema.optional(Schema.String),
  systemMessage: Schema.optional(Schema.String),
})
const decodeClaudeHookJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ClaudeHookOutputSchema),
)

const runCliWithStdin = Effect.fn("e2e.runCliWithStdin")(function* (
  args: ReadonlyArray<string>,
  stdinText?: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const path = yield* Path.Path
  const cliEntry = path.join(PACKAGE_ROOT_DIR, "dist", "cli.js")

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const proc = ChildProcess.make(
        process.execPath,
        [cliEntry, ...args],
        stdinText !== undefined
          ? { stdin: { stream: Stream.make(new TextEncoder().encode(stdinText)) } }
          : { stdin: "ignore" },
      )
      const handle = yield* spawner.spawn(proc)
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
          handle.stderr.pipe(Stream.decodeText(), Stream.mkString),
          handle.exitCode,
        ],
        { concurrency: "unbounded" },
      )
      return { stdout, stderr, exitCode: Number(exitCode) }
    }),
  )
})

describe("end-to-end splint analysis", () => {
  it.live(
    "runs repo-native biome.json + splint.config.ts on fixtures/sample-app with shared evidence",
    () =>
      Effect.gen(function* () {
        const report = yield* analyzeRepository("fixtures/sample-app")
        const formatter = yield* ReportFormatter

        assert.isNotNull(report.configSource)
        assert.isTrue(report.totalDiagnostics >= 9)
        assert.strictEqual(report.totalSymbols, 4)

        const first = report.packets[0]
        const second = report.packets[1]
        const third = report.packets[2]
        const fourth = report.packets[3]

        assert.isDefined(first)
        assert.isDefined(second)
        assert.isDefined(third)
        assert.isDefined(fourth)

        assert.strictEqual(first.symbolName, "parseInvoicePayload")
        assert.strictEqual(first.inboundCallerCount, 3)
        assert.strictEqual(first.crossFileCallerCount, 3)
        assert.strictEqual(first.isExported, true)
        assert.isTrue(first.callers.every((c) => c.snippet !== null && c.snippet !== undefined))
        assert.deepStrictEqual(
          first.callers.map((c) => c.symbolName),
          ["handleAuditLog", "handleBillingWebhook", "handleExportCsv"],
        )
        assert.isTrue(first.rules.includes("sample-app/invoice-unknown-return"))
        assert.isTrue(first.rules.includes("anti-slop/no-json-parse-assertion"))
        assert.isTrue(first.callers.every((c) => c.confidence === "exact"))
        assert.deepStrictEqual(
          first.transitiveCallers?.map((c) => [c.symbolName, c.viaSymbol, c.filePath]),
          [["syncBillingEffect", "handleBillingWebhook", "src/routes/billingRoute.ts"]],
        )
        assert.strictEqual(first.transitiveCallerCount, 1)

        assert.isTrue(report.sharedEvidence.symbols.some((s) => s.symbolName === "Invoice"))
        assert.isTrue(
          report.sharedEvidence.moduleExports.some(
            (m) =>
              m.filePath === "src/schemas.ts" && m.exports.some((e) => e.name === "InvoiceSchema"),
          ),
        )
        assert.isTrue(
          report.sharedEvidence.exampleImporters.some(
            (ex) => ex.specifier === "./schemas.js" && ex.examples.length > 0,
          ),
        )

        assert.strictEqual(second.symbolName, "extractInvoiceAmount")
        assert.strictEqual(second.inboundCallerCount, 2)
        assert.strictEqual(third.symbolName, "formatDebugSnapshot")
        assert.strictEqual(third.inboundCallerCount, 0)
        assert.strictEqual(fourth.symbolName, "syncBillingEffect")
        assert.isTrue(first.blastRadiusScore > second.blastRadiusScore)
        assert.isTrue(second.blastRadiusScore > third.blastRadiusScore)

        const agentMd = formatter.formatAgentMarkdown(report)
        assert.isTrue(agentMd.includes("| 3 (+1 2-hop) | `parseInvoicePayload` |"))
        assert.isTrue(
          agentMd.includes(
            "  - `syncBillingEffect` (function) in `src/routes/billingRoute.ts:18` (via `handleBillingWebhook`)",
          ),
        )
        assert.isTrue(agentMd.includes("## Shared Reference Evidence"))
        assert.isTrue(agentMd.includes("### Symbol `Invoice`"))
        assert.isTrue(agentMd.includes("### Module Exports — `src/schemas.ts`"))
        assert.isTrue(agentMd.includes("### Example Usages of `./schemas.js`"))

        const jsonText = formatter.formatJson(report)
        const parsed = yield* decodeReportJson(jsonText)
        assert.strictEqual(parsed.totalDiagnostics, report.totalDiagnostics)
      }).pipe(Effect.provide(LiveLayer)),
  )

  it.live(
    "enriches custom repo GritQL + noRestrictedImports rules using the target repo's own biome.json and splint.config.ts",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const extDir = yield* fs.makeTempDirectoryScoped({ prefix: "splint-custom-repo-" })
          const srcDir = path.join(extDir, "src")
          const lintDir = path.join(extDir, "lint")
          yield* fs.makeDirectory(srcDir, { recursive: true })
          yield* fs.makeDirectory(lintDir, { recursive: true })

          yield* fs.writeFileString(
            path.join(lintDir, "use-describe-cause.grit"),
            [
              "language js(typescript)",
              "`String($err)` as $call where {",
              "  $err <: `err`,",
              '  register_diagnostic(span=$call, message="Use describeCause from src/untrusted.ts instead of String(err).", severity="error")',
              "}",
            ].join("\n"),
          )

          yield* fs.writeFileString(
            path.join(extDir, "biome.json"),
            JSON.stringify(
              {
                root: true,
                plugins: ["./lint/use-describe-cause.grit"],
                linter: {
                  enabled: true,
                  rules: {
                    preset: "none",
                    style: {
                      noRestrictedImports: {
                        level: "error",
                        options: {
                          patterns: [
                            {
                              group: ["node:fs"],
                              message: "Use src/platform.ts instead of importing node:fs directly.",
                            },
                          ],
                        },
                      },
                    },
                  },
                },
              },
              null,
              2,
            ),
          )

          yield* fs.writeFileString(
            path.join(extDir, "splint.config.ts"),
            [
              "export default {",
              "  handlers: [",
              "    {",
              '      id: "repo/describe-cause",',
              '      match: { category: "plugin", message: "Use describeCause" },',
              "      weight: 2,",
              "      plan: () => ({",
              '        title: "Use centralized describeCause helper",',
              '        intent: "String(err) throws on null-prototype objects.",',
              '        evidence: [{ _tag: "Symbol", filePath: "src/untrusted.ts", symbolName: "describeCause" }],',
              '        checklist: ["Replace String(err) with describeCause(err)."],',
              "      }),",
              "    },",
              "    {",
              '      id: "repo/platform-fs",',
              '      match: { category: "lint/style/noRestrictedImports", message: "src/platform.ts" },',
              "      weight: 3,",
              "      plan: () => ({",
              '        title: "Route filesystem access through src/platform.ts",',
              '        intent: "Keep runtime adapters swappable.",',
              "        evidence: [",
              '          { _tag: "ModuleExports", filePath: "src/platform.ts" },',
              '          { _tag: "ExampleImporters", specifier: "./platform.js", limit: 1 },',
              "        ],",
              "      }),",
              "    },",
              "  ],",
              "}",
            ].join("\n"),
          )

          yield* fs.writeFileString(
            path.join(srcDir, "untrusted.ts"),
            'export const describeCause = (cause: unknown): string => "safe"\n',
          )
          yield* fs.writeFileString(
            path.join(srcDir, "platform.ts"),
            "export const readText = (p: string): string => p\nexport const writeText = (p: string, body: string): void => { void p; void body }\n",
          )
          yield* fs.writeFileString(
            path.join(srcDir, "goodCaller.ts"),
            'import { readText } from "./platform.js"\nexport const loadConfig = () => readText("app.json")\n',
          )
          yield* fs.writeFileString(
            path.join(srcDir, "badCaller.ts"),
            [
              'import fs from "node:fs"',
              "export function broken(err: unknown): string {",
              "  void fs",
              "  return String(err)",
              "}",
            ].join("\n"),
          )

          const report = yield* analyzeRepository(extDir)

          assert.strictEqual(report.totalDiagnostics, 2)
          assert.isTrue(report.sharedEvidence.symbols.some((s) => s.symbolName === "describeCause"))
          assert.isTrue(
            report.sharedEvidence.moduleExports.some(
              (m) =>
                m.filePath === "src/platform.ts" && m.exports.some((e) => e.name === "readText"),
            ),
          )
          assert.isTrue(
            report.sharedEvidence.exampleImporters.some(
              (ex) =>
                ex.specifier === "./platform.js" &&
                ex.examples.some((item) => item.filePath === "src/goodCaller.ts"),
            ),
          )
        }),
      ).pipe(Effect.provide(LiveLayer)),
  )

  it.live(
    "surfaces unlinked call sites, inferred edges, rationale comments, and import cycles from a live index",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "splint-graph-intel-" })
          yield* fs.makeDirectory(path.join(dir, "src"), { recursive: true })
          const files: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
            [
              "src/store.ts",
              [
                "// Invoice persistence adapters.",
                "// See ADR-0014 for the storage contract.",
                "",
                "export class InvoiceStore {",
                "  // WHY: ids arrive already normalized by the router",
                "  persistInvoice(id: string): string {",
                "    return id",
                "  }",
                "}",
                "",
                "export class ArchiveStore {",
                "  persistInvoice(id: string): string {",
                '    return "archive:" + id',
                "  }",
                "}",
              ],
            ],
            [
              "src/dynamic.ts",
              [
                "export function flushAll(target: any): string {",
                '  return target.persistInvoice("x")',
                "}",
              ],
            ],
            [
              "src/ledger.ts",
              ["export class Ledger {", "  settleLedger(): number {", "    return 1", "  }", "}"],
            ],
            [
              "src/settle.ts",
              ["export function settleAny(x: any): number {", "  return x.settleLedger()", "}"],
            ],
            [
              "src/cycleA.ts",
              [
                'import { bValue } from "./cycleB.js"',
                "export const aValue = (): number => bValue() + 1",
              ],
            ],
            [
              "src/cycleB.ts",
              [
                'import { aValue } from "./cycleA.js"',
                "export const bValue = (): number => 1",
                "export const bLoop = (): number => aValue()",
              ],
            ],
          ]
          for (const [rel, lines] of files) {
            yield* fs.writeFileString(path.join(dir, rel), `${lines.join("\n")}\n`)
          }

          const diagAt = (filePath: string, line: number) =>
            new LintDiagnostic({
              filePath,
              absolutePath: path.join(dir, filePath),
              line,
              column: 1,
              endLine: line,
              endColumn: 2,
              ruleId: "lint/test/graph",
              category: "lint/test/graph",
              severity: "error",
              message: "Synthetic graph diagnostic",
              sourceLine: null,
              linter: "biome",
              help: null,
            })

          const report = yield* enrichDiagnostics({
            targetDir: dir,
            diagnostics: [
              diagAt("src/store.ts", 7),
              diagAt("src/ledger.ts", 3),
              diagAt("src/cycleA.ts", 2),
            ],
            config: defineConfig({
              handlers: [
                {
                  id: "repo/graph",
                  match: "lint/test/graph",
                  plan: () => ({
                    evidence: [
                      evidence.enclosingSymbol(),
                      evidence.callers({ includeTests: false }),
                      evidence.importCycles(),
                    ],
                  }),
                },
              ],
            }),
            configSource: null,
            linters: ["biome"],
          })

          const byName = new Map(report.packets.map((p) => [p.symbolName, p]))
          const persist = byName.get("persistInvoice")
          assert.isDefined(persist)
          assert.deepStrictEqual(
            persist.unlinkedCallSites?.map((r) => [r.referenceName, r.filePath, r.line]),
            [["target.persistInvoice", "src/dynamic.ts", 2]],
          )
          assert.deepStrictEqual(
            persist.rationaleNotes?.map((n) => [n.kind, n.tag, n.line, n.scope]),
            [
              ["rationale", "WHY", 5, "symbol"],
              ["doc-ref", "ADR-0014", 2, "file"],
            ],
          )

          const settle = byName.get("settleLedger")
          assert.isDefined(settle)
          assert.deepStrictEqual(
            settle.callers.map((c) => [c.symbolName, c.confidence]),
            [["settleAny", "inferred"]],
          )

          const cyclic = byName.get("aValue")
          assert.isDefined(cyclic)
          assert.deepStrictEqual(
            cyclic.importCycles?.map((c) => c.files),
            [["src/cycleA.ts", "src/cycleB.ts"]],
          )

          const formatter = yield* ReportFormatter
          const md = formatter.formatAgentMarkdown(report)
          assert.isTrue(md.includes("### Design Rationale & References"))
          assert.isTrue(
            md.includes("- [WHY] ids arrive already normalized by the router (L5, symbol)"),
          )
          assert.isTrue(
            md.includes("- [ADR-0014] See ADR-0014 for the storage contract. (L2, file)"),
          )
          assert.isTrue(md.includes("### Indirect & Unlinked Callers"))
          assert.isTrue(md.includes("  - `target.persistInvoice` in `src/dynamic.ts:2`"))
          assert.isTrue(md.includes("in `src/settle.ts:1` (calls at L2) [inferred]"))
          assert.isTrue(md.includes("### Circular Imports"))
          assert.isTrue(md.includes("- `src/cycleA.ts` -> `src/cycleB.ts` -> `src/cycleA.ts`"))
        }),
      ).pipe(Effect.provide(LiveLayer)),
  )

  it.live("prevents infinite Claude Stop hook loops when stdin reports stop_hook_active=true", () =>
    Effect.gen(function* () {
      const result = yield* runCliWithStdin(
        ["check", "fixtures/sample-app", "--hook", "claude"],
        JSON.stringify({ stop_hook_active: true }),
      )
      assert.strictEqual(result.exitCode, 0)
      const payload = yield* decodeClaudeHookJson(result.stdout.trim())
      assert.strictEqual(payload.decision, undefined)
      assert.isDefined(payload.systemMessage)
      assert.isTrue(payload.systemMessage.includes("hook loop"))
    }).pipe(Effect.provide(LiveLayer)),
  )

  it.live(
    "fails open with a visible systemMessage and stderr when --hook claude hits an internal error",
    () =>
      Effect.gen(function* () {
        const result = yield* runCliWithStdin([
          "check",
          "/tmp/splint-does-not-exist-xyz-12345",
          "--changed",
          "--hook",
          "claude",
        ])
        assert.strictEqual(result.exitCode, 0)
        const payload = yield* decodeClaudeHookJson(result.stdout.trim())
        assert.strictEqual(payload.decision, undefined)
        assert.isDefined(payload.systemMessage)
        assert.isTrue(payload.systemMessage.includes("Splint Stop hook skipped due to"))
        assert.isTrue(result.stderr.includes("Splint Stop hook skipped due to"))
      }).pipe(Effect.provide(LiveLayer)),
  )

  it.live("enriches Biome JSON piped over stdin via `splint check --stdin`", () =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const biomeBin = yield* resolveLocalBinary("biome")
      const biomeOut = yield* Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* spawner.spawn(
            ChildProcess.make(biomeBin, ["lint", "--reporter=json", "."], {
              cwd: "fixtures/sample-app",
            }),
          )
          const [stdout, exitCode] = yield* Effect.all(
            [handle.stdout.pipe(Stream.decodeText(), Stream.mkString), handle.exitCode],
            { concurrency: "unbounded" },
          )
          return { stdout, exitCode: Number(exitCode) }
        }),
      )
      assert.isTrue(biomeOut.stdout.includes('"diagnostics"'))

      const result = yield* runCliWithStdin(
        ["check", "--stdin", "fixtures/sample-app", "--limit", "1"],
        biomeOut.stdout,
      )
      assert.strictEqual(result.exitCode, 1)
      assert.isTrue(result.stdout.includes("#1"))
      assert.isTrue(result.stdout.includes("parseInvoicePayload"))
      assert.isTrue(result.stdout.includes("## Shared Reference Evidence"))

      const exitZeroResult = yield* runCliWithStdin(
        ["check", "--stdin", "fixtures/sample-app", "--limit", "1", "--exit-zero"],
        biomeOut.stdout,
      )
      assert.strictEqual(exitZeroResult.exitCode, 0)

      const checkFail = yield* runCliWithStdin(["check", "fixtures/sample-app", "--limit", "1"])
      assert.strictEqual(checkFail.exitCode, 1)

      const checkZero = yield* runCliWithStdin([
        "check",
        "fixtures/sample-app",
        "--limit",
        "1",
        "--exit-zero",
      ])
      assert.strictEqual(checkZero.exitCode, 0)

      const checkToolErr = yield* runCliWithStdin([
        "check",
        "/tmp/splint-does-not-exist-xyz-12345",
        "--changed",
      ])
      assert.strictEqual(checkToolErr.exitCode, 2)
      assert.isTrue(checkToolErr.stderr.includes("Error ["))

      const conflictResult = yield* runCliWithStdin(
        ["check", "--stdin", "--diff", "fixtures/sample-app"],
        biomeOut.stdout,
      )
      assert.strictEqual(conflictResult.exitCode, 2)
      assert.isTrue(conflictResult.stderr.includes("cannot be combined"))

      const conflictHookResult = yield* runCliWithStdin(
        ["check", "--stdin", "--diff", "fixtures/sample-app", "--hook", "claude"],
        biomeOut.stdout,
      )
      assert.strictEqual(conflictHookResult.exitCode, 0)
      const conflictHookPayload = yield* decodeClaudeHookJson(conflictHookResult.stdout.trim())
      assert.strictEqual(conflictHookPayload.decision, undefined)
      assert.isTrue(
        conflictHookPayload.systemMessage?.includes("Splint check hook skipped due to") === true,
      )
    }).pipe(Effect.provide(LiveLayer)),
  )

  it.live(
    "auto-detects and enriches piped Oxlint JSON via `splint check --stdin` and `--from`",
    () =>
      Effect.gen(function* () {
        const oxlintPayload = JSON.stringify({
          diagnostics: [
            {
              message: "Unsafe return of an `any` typed value.",
              code: "typescript(no-unsafe-return)",
              severity: "error",
              help: "Decode the payload into a concrete type before returning.",
              filename: "src/invoiceParser.ts",
              labels: [
                {
                  span: {
                    offset: 120,
                    length: 14,
                    line: 6,
                    column: 3,
                  },
                },
              ],
            },
          ],
          number_of_files: 4,
          number_of_rules: 12,
        })

        const result = yield* runCliWithStdin(
          ["check", "--stdin", "fixtures/sample-app", "--limit", "1"],
          oxlintPayload,
        )
        assert.strictEqual(result.exitCode, 1)
        assert.isTrue(result.stdout.includes("`oxlint`"))
        assert.isTrue(result.stdout.includes("parseInvoicePayload"))
        assert.isTrue(result.stdout.includes("ts/no-unsafe-return"))
        assert.isTrue(result.stdout.includes("oxlint-disable"))
        assert.isFalse(result.stdout.includes("blind `biome-ignore`"))

        const fromImpliesStdinResult = yield* runCliWithStdin(
          ["check", "--from", "oxlint", "fixtures/sample-app", "--limit", "1", "--exit-zero"],
          oxlintPayload,
        )
        assert.strictEqual(fromImpliesStdinResult.exitCode, 0)
        assert.isTrue(fromImpliesStdinResult.stdout.includes("parseInvoicePayload"))
      }).pipe(Effect.provide(LiveLayer)),
  )

  it.live(
    "loads Biome 2.6 biome-manifest.json configs and plugin presets via extends and overrides",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const extDir = yield* fs.makeTempDirectoryScoped({ prefix: "splint-biome-manifest-" })
          const srcDir = path.join(extDir, "src")
          const lintDir = path.join(extDir, "lint")
          const nodeModulesDir = path.join(extDir, "node_modules", "@zacharytamas")
          yield* fs.makeDirectory(srcDir, { recursive: true })
          yield* fs.makeDirectory(lintDir, { recursive: true })
          yield* fs.makeDirectory(nodeModulesDir, { recursive: true })
          yield* fs.symlink(PACKAGE_ROOT_DIR, path.join(nodeModulesDir, "splint"))

          yield* fs.writeFileString(
            path.join(extDir, "package.json"),
            JSON.stringify({ name: "manifest-consumer", type: "module" }),
          )
          yield* fs.writeFileString(
            path.join(lintDir, "ban-legacy-helper.grit"),
            [
              "language js(typescript)",
              "`legacyHelper($...)` as $call where {",
              '  register_diagnostic(span=$call, message="Use modernHelper instead of legacyHelper.", severity="error")',
              "}",
            ].join("\n"),
          )
          yield* fs.writeFileString(
            path.join(extDir, "splint.config.ts"),
            [
              'import { defineConfig, defineHandler, evidence, presets } from "@zacharytamas/splint"',
              "export default defineConfig({",
              "  presets: [presets.antiSlop()],",
              "  handlers: [",
              "    defineHandler({",
              '      id: "repo/no-legacy-helper",',
              '      match: { category: "plugin", message: "Use modernHelper" },',
              "      weight: 2,",
              "      plan: () => ({",
              '        title: "Replace legacyHelper",',
              '        intent: "legacyHelper is deprecated.",',
              "        evidence: [evidence.enclosingSymbol()],",
              "      }),",
              "    }),",
              "  ],",
              "})",
            ].join("\n"),
          )
          yield* fs.writeFileString(
            path.join(srcDir, "app.ts"),
            [
              "declare function legacyHelper(): string",
              "export interface BagCarrier {",
              "  readonly bag: Record<string, unknown>",
              "  readonly other: string",
              "}",
              "export function parseThing(raw: string): unknown {",
              "  void legacyHelper()",
              "  return JSON.parse(raw) as { id: string }",
              "}",
            ].join("\n"),
          )

          // Mode 1: core extends ["@zacharytamas/splint/configs/anti-slop"] + repo overrides plugin
          // High-signal core rules fire; noisy strict-only rules (no-unsafe-dictionary-type) stay off.
          yield* fs.writeFileString(
            path.join(extDir, "biome.json"),
            JSON.stringify(
              {
                root: true,
                extends: ["@zacharytamas/splint/configs/anti-slop"],
                overrides: [{ includes: ["src/**"], plugins: ["./lint/ban-legacy-helper.grit"] }],
              },
              null,
              2,
            ),
          )
          const extendsReport = yield* analyzeRepository(extDir)
          const extendsRules = extendsReport.packets.flatMap((p) => p.rules)
          assert.isTrue(extendsRules.includes("anti-slop/no-unknown-returns"))
          assert.isTrue(extendsRules.includes("anti-slop/no-json-parse-assertion"))
          assert.isTrue(extendsRules.includes("repo/no-legacy-helper"))
          assert.isFalse(extendsRules.includes("anti-slop/no-unsafe-dictionary-type"))
          assert.isTrue(
            extendsReport.ruleGuide.some(
              (entry) => entry.ruleId === "anti-slop/no-unknown-returns",
            ),
          )

          // Mode 2: scoped overrides using strict preset `@zacharytamas/splint/presets/anti-slop-strict`
          // Also verifies member-level naming (`BagCarrier.bag`) on passive interfaces.
          yield* fs.writeFileString(
            path.join(extDir, "splint.config.ts"),
            [
              'import { defineConfig, defineHandler, evidence, presets } from "@zacharytamas/splint"',
              "export default defineConfig({",
              "  presets: [presets.antiSlopStrict()],",
              "  handlers: [",
              "    defineHandler({",
              '      id: "repo/no-legacy-helper",',
              '      match: { category: "plugin", message: "Use modernHelper" },',
              "      weight: 2,",
              "      plan: () => ({",
              '        title: "Replace legacyHelper",',
              '        intent: "legacyHelper is deprecated.",',
              "        evidence: [evidence.enclosingSymbol()],",
              "      }),",
              "    }),",
              "  ],",
              "})",
            ].join("\n"),
          )
          yield* fs.writeFileString(
            path.join(extDir, "biome.json"),
            JSON.stringify(
              {
                root: true,
                overrides: [
                  {
                    includes: ["src/**"],
                    plugins: [
                      "@zacharytamas/splint/presets/anti-slop-strict",
                      "./lint/ban-legacy-helper.grit",
                    ],
                  },
                ],
              },
              null,
              2,
            ),
          )
          const pluginPresetReport = yield* analyzeRepository(extDir)
          const pluginPresetRules = pluginPresetReport.packets.flatMap((p) => p.rules)
          assert.isTrue(pluginPresetRules.includes("anti-slop/no-unknown-returns"))
          assert.isTrue(pluginPresetRules.includes("anti-slop/no-unsafe-dictionary-type"))
          assert.isTrue(pluginPresetRules.includes("repo/no-legacy-helper"))
          assert.isTrue(pluginPresetReport.packets.some((p) => p.symbolName === "BagCarrier.bag"))
        }),
      ).pipe(Effect.provide(LiveLayer)),
  )

  it.live(
    "guards `splint check --stdin` against interactive TTY stdin while preserving non-TTY empty stdin and fail-open Claude hooks",
    () =>
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const path = yield* Path.Path
        const cliEntry = path.join(PACKAGE_ROOT_DIR, "dist", "cli.js")

        const runWithSimulatedTty = (cliArgs: ReadonlyArray<string>) =>
          Effect.scoped(
            Effect.gen(function* () {
              const script = [
                'Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });',
                `process.argv = [process.execPath, ${JSON.stringify(cliEntry)}, ...${JSON.stringify(cliArgs)}];`,
                `await import(${JSON.stringify(`file://${cliEntry}`)});`,
              ].join("\n")
              const handle = yield* spawner.spawn(
                ChildProcess.make(process.execPath, ["--input-type=module", "-e", script], {
                  stdin: "ignore",
                }),
              )
              const [stdout, stderr, exitCode] = yield* Effect.all(
                [
                  handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
                  handle.stderr.pipe(Stream.decodeText(), Stream.mkString),
                  handle.exitCode,
                ],
                { concurrency: "unbounded" },
              )
              return { stdout, stderr, exitCode: Number(exitCode) }
            }),
          )

        // 1. Interactive TTY stdin exits 2 with a clear stderr error and usage examples.
        const ttyResult = yield* runWithSimulatedTty(["check", "--stdin", "fixtures/sample-app"])
        assert.strictEqual(ttyResult.exitCode, 2)
        assert.strictEqual(ttyResult.stdout.trim(), "")
        assert.isTrue(ttyResult.stderr.includes("Error [StdinIsInteractiveError]:"))
        assert.isTrue(ttyResult.stderr.includes("splint check --stdin"))
        assert.isTrue(ttyResult.stderr.includes("biome lint"))

        // 2. Interactive TTY stdin with `--hook claude` fails open with a visible notice.
        const ttyHookResult = yield* runWithSimulatedTty([
          "check",
          "--stdin",
          "fixtures/sample-app",
          "--hook",
          "claude",
        ])
        assert.strictEqual(ttyHookResult.exitCode, 0)
        const hookPayload = yield* decodeClaudeHookJson(ttyHookResult.stdout.trim())
        assert.strictEqual(hookPayload.decision, undefined)
        assert.isDefined(hookPayload.systemMessage)
        assert.isTrue(hookPayload.systemMessage.includes("Splint check hook skipped due to"))
        assert.isTrue(ttyHookResult.stderr.includes("Splint check hook skipped due to"))

        // 3. Non-TTY empty stdin (stdin: "ignore" / piped empty output) keeps existing behavior.
        const emptyPipeResult = yield* runCliWithStdin(
          ["check", "--stdin", "fixtures/sample-app"],
          "",
        )
        assert.strictEqual(emptyPipeResult.exitCode, 0)
        assert.isTrue(emptyPipeResult.stdout.includes("No actionable diagnostics detected."))

        const ignoredStdinResult = yield* runCliWithStdin([
          "check",
          "--stdin",
          "fixtures/sample-app",
        ])
        assert.strictEqual(ignoredStdinResult.exitCode, 0)
        assert.isTrue(ignoredStdinResult.stdout.includes("No actionable diagnostics detected."))
      }).pipe(Effect.provide(LiveLayer)),
  )

  it.live(
    "supports repeatable and comma-separated --exclude flags across rank, check, and check --stdin",
    () =>
      Effect.gen(function* () {
        // 1. rank with repeatable --exclude
        const rankRepeatable = yield* runCliWithStdin([
          "rank",
          "fixtures/sample-app",
          "--json",
          "--exclude",
          "src/invoiceParser.ts",
          "--exclude",
          "src/debugFormatter.ts",
        ])
        assert.strictEqual(rankRepeatable.exitCode, 0)
        const rankReport = yield* decodeReportJson(rankRepeatable.stdout)
        const rankFiles = new Set(rankReport.packets.map((p) => p.filePath))
        assert.isFalse(rankFiles.has("src/invoiceParser.ts"))
        assert.isFalse(rankFiles.has("src/debugFormatter.ts"))
        assert.isTrue(rankFiles.size > 0)
        assert.isTrue(rankReport.excludedDiagnostics > 0)

        // 2. rank with comma-separated --exclude produces the same exclusion set
        const rankComma = yield* runCliWithStdin([
          "rank",
          "fixtures/sample-app",
          "--json",
          "--exclude",
          "src/invoiceParser.ts,src/debugFormatter.ts",
        ])
        assert.strictEqual(rankComma.exitCode, 0)
        const rankCommaReport = yield* decodeReportJson(rankComma.stdout)
        assert.strictEqual(rankCommaReport.totalDiagnostics, rankReport.totalDiagnostics)
        assert.strictEqual(rankCommaReport.excludedDiagnostics, rankReport.excludedDiagnostics)

        // 3. check with repeatable --exclude
        const checkRepeatable = yield* runCliWithStdin([
          "check",
          "fixtures/sample-app",
          "--format",
          "json",
          "--exit-zero",
          "--exclude",
          "src/invoiceParser.ts",
          "--exclude",
          "src/debugFormatter.ts",
        ])
        assert.strictEqual(checkRepeatable.exitCode, 0)
        const checkReport = yield* decodeReportJson(checkRepeatable.stdout)
        const checkFiles = new Set(checkReport.packets.map((p) => p.filePath))
        assert.isFalse(checkFiles.has("src/invoiceParser.ts"))
        assert.isFalse(checkFiles.has("src/debugFormatter.ts"))
        assert.isTrue(checkFiles.size > 0)

        // 4. check --stdin with repeatable --exclude
        const oxlintPayload = JSON.stringify({
          diagnostics: [
            {
              message: "Unsafe return of an `any` typed value.",
              code: "typescript(no-unsafe-return)",
              severity: "error",
              filename: "src/invoiceParser.ts",
              labels: [{ span: { offset: 100, length: 10, line: 6, column: 3 } }],
            },
            {
              message: "Unsafe return of an `any` typed value.",
              code: "typescript(no-unsafe-return)",
              severity: "error",
              filename: "src/debugFormatter.ts",
              labels: [{ span: { offset: 50, length: 10, line: 3, column: 3 } }],
            },
            {
              message: "Unsafe return of an `any` typed value.",
              code: "typescript(no-unsafe-return)",
              severity: "error",
              filename: "src/amountExtractor.ts",
              labels: [{ span: { offset: 50, length: 10, line: 4, column: 3 } }],
            },
          ],
          number_of_files: 3,
          number_of_rules: 1,
        })
        const stdinRepeatable = yield* runCliWithStdin(
          [
            "check",
            "--stdin",
            "fixtures/sample-app",
            "--format",
            "json",
            "--exit-zero",
            "--exclude",
            "src/invoiceParser.ts",
            "--exclude",
            "src/debugFormatter.ts",
          ],
          oxlintPayload,
        )
        assert.strictEqual(stdinRepeatable.exitCode, 0)
        const stdinReport = yield* decodeReportJson(stdinRepeatable.stdout)
        assert.strictEqual(stdinReport.excludedDiagnostics, 2)
        assert.strictEqual(stdinReport.totalDiagnostics, 1)
        assert.deepStrictEqual(
          stdinReport.packets.map((p) => p.filePath),
          ["src/amountExtractor.ts"],
        )
      }).pipe(Effect.provide(LiveLayer)),
  )

  it.live(
    "resolves root splint.config.ts exclude, handler include, and cross-package evidence refs when targeting a monorepo package",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const repoDir = yield* fs.makeTempDirectoryScoped({ prefix: "splint-monorepo-" })
          const pkgADir = path.join(repoDir, "packages", "a")
          const pkgBDir = path.join(repoDir, "packages", "b")
          const sharedDir = path.join(repoDir, "packages", "shared")

          yield* fs.makeDirectory(path.join(repoDir, ".git"), { recursive: true })
          yield* fs.makeDirectory(path.join(pkgADir, "src"), { recursive: true })
          yield* fs.makeDirectory(path.join(pkgBDir, "src"), { recursive: true })
          yield* fs.makeDirectory(path.join(sharedDir, "src"), { recursive: true })

          yield* fs.writeFileString(
            path.join(repoDir, "package.json"),
            JSON.stringify({ name: "monorepo-fixture", type: "module" }, null, 2),
          )
          yield* fs.writeFileString(
            path.join(repoDir, "biome.json"),
            JSON.stringify(
              {
                root: true,
                linter: {
                  enabled: true,
                  rules: {
                    preset: "none",
                    suspicious: {
                      noExplicitAny: "error",
                    },
                  },
                },
              },
              null,
              2,
            ),
          )
          yield* fs.writeFileString(
            path.join(repoDir, "splint.config.ts"),
            [
              'import { defineConfig, evidence } from "@zacharytamas/splint"',
              "export default defineConfig({",
              '  exclude: ["packages/a/src/generated/**"],',
              "  handlers: [",
              "    {",
              '      id: "monorepo/pkg-a-no-any",',
              '      match: "lint/suspicious/noExplicitAny",',
              '      include: ["packages/a/src/**"],',
              "      weight: 3,",
              "      plan: () => ({",
              '        title: "Use shared decoder in pkg-a",',
              '        intent: "Keep package A strongly typed.",',
              "        evidence: [",
              "          evidence.enclosingSymbol(),",
              '          evidence.symbol("packages/shared/src/helpers.ts", "decodePayload"),',
              "        ],",
              "      }),",
              "    },",
              "  ],",
              "})",
            ].join("\n"),
          )

          yield* fs.makeDirectory(path.join(pkgADir, "src", "generated"), { recursive: true })
          yield* fs.writeFileString(
            path.join(pkgADir, "src", "generated", "gen.ts"),
            "export const genValue: any = 1\n",
          )
          yield* fs.writeFileString(
            path.join(pkgADir, "src", "handler.ts"),
            "export function handleInput(raw: any): string {\n  return String(raw)\n}\n",
          )
          yield* fs.writeFileString(
            path.join(pkgBDir, "src", "other.ts"),
            "export const otherLeak: any = 2\n",
          )
          yield* fs.writeFileString(
            path.join(sharedDir, "src", "helpers.ts"),
            "export const decodePayload = (input: string): string => input.trim()\n",
          )

          const report = yield* analyzeRepository(pkgADir)

          assert.strictEqual(report.configSource, path.join(repoDir, "splint.config.ts"))
          assert.strictEqual(report.excludedDiagnostics, 1)
          assert.strictEqual(report.totalDiagnostics, 1)
          assert.strictEqual(report.packets[0]?.filePath, "packages/a/src/handler.ts")
          assert.deepStrictEqual(report.packets[0]?.rules, ["monorepo/pkg-a-no-any"])
          assert.isTrue(
            report.sharedEvidence.symbols.some(
              (s) =>
                s.filePath === "packages/shared/src/helpers.ts" && s.symbolName === "decodePayload",
            ),
          )
        }),
      ).pipe(Effect.provide(LiveLayer)),
  )

  it.live(
    "runs `splint doctor`, emits `--unmatched` handler scaffolding, and warns on dangling `evidence.symbol()` refs",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path

          // 1. `splint doctor` succeeds on fixtures/sample-app
          const healthyDoctor = yield* runCliWithStdin(["doctor", "fixtures/sample-app", "--json"])
          assert.strictEqual(healthyDoctor.exitCode, 0)
          assert.isTrue(healthyDoctor.stdout.includes('"ok": true'))

          // 2. Temp repo with an unmatched custom rule + a handler referencing a missing symbol
          const extDir = yield* fs.makeTempDirectoryScoped({ prefix: "splint-authoring-dx-" })
          yield* fs.makeDirectory(path.join(extDir, ".git"), { recursive: true })
          yield* fs.makeDirectory(path.join(extDir, "src"), { recursive: true })
          yield* fs.makeDirectory(path.join(extDir, "lint"), { recursive: true })
          yield* fs.writeFileString(
            path.join(extDir, "package.json"),
            JSON.stringify({ name: "authoring-dx-fixture", type: "module" }, null, 2),
          )

          yield* fs.writeFileString(
            path.join(extDir, "lint", "no-console-debug.grit"),
            [
              "language js(typescript)",
              "`console.debug($msg)` as $call where {",
              '  register_diagnostic(span=$call, message="Use structuredLogger.debug instead of console.debug.", severity="error")',
              "}",
            ].join("\n"),
          )
          yield* fs.writeFileString(
            path.join(extDir, "biome.json"),
            JSON.stringify(
              {
                root: true,
                plugins: ["./lint/no-console-debug.grit"],
                linter: {
                  enabled: true,
                  rules: {
                    preset: "none",
                    suspicious: {
                      noExplicitAny: "error",
                    },
                  },
                },
              },
              null,
              2,
            ),
          )
          yield* fs.writeFileString(
            path.join(extDir, "src", "helpers.ts"),
            "export const formatError = (value: string): string => value\n",
          )
          yield* fs.writeFileString(
            path.join(extDir, "src", "app.ts"),
            ["export function run(x: any): void {", "  console.debug(x)", "}"].join("\n"),
          )
          yield* fs.writeFileString(
            path.join(extDir, "splint.config.ts"),
            [
              'import { defineConfig, evidence } from "@zacharytamas/splint"',
              "export default defineConfig({",
              "  handlers: [",
              "    {",
              '      id: "repo/no-any",',
              '      match: "lint/suspicious/noExplicitAny",',
              "      plan: () => ({",
              '        title: "Avoid any",',
              '        intent: "Keep types explicit.",',
              "        evidence: [",
              "          evidence.enclosingSymbol(),",
              '          evidence.symbol("src/helpers.ts", "formatErroz"),',
              "        ],",
              "      }),",
              "    },",
              "  ],",
              "})",
            ].join("\n"),
          )

          const checkRes = yield* runCliWithStdin([
            "check",
            extDir,
            "--format",
            "agent-md",
            "--exit-zero",
          ])
          assert.strictEqual(checkRes.exitCode, 0)
          assert.isFalse(
            checkRes.stdout.includes("References (see Shared Reference Evidence above)"),
          )
          assert.isTrue(checkRes.stdout.includes("### Unresolved Evidence References"))
          assert.isTrue(checkRes.stdout.includes("symbol:src/helpers.ts::formatErroz"))
          assert.isTrue(checkRes.stdout.includes("Available symbols: `formatError`"))
          assert.isTrue(checkRes.stderr.includes("Warning [UnresolvedEvidence]"))

          const unmatchedRes = yield* runCliWithStdin(["rank", extDir, "--unmatched"])
          assert.strictEqual(unmatchedRes.exitCode, 0)
          assert.isTrue(unmatchedRes.stdout.includes("Suggested `splint.config.ts` Handlers"))
          assert.isTrue(unmatchedRes.stdout.includes("handlers: ["))
          assert.isTrue(unmatchedRes.stdout.includes("defineHandler({"))
          assert.isTrue(
            unmatchedRes.stdout.includes("Use structuredLogger.debug instead of console.debug."),
          )
          assert.isFalse(unmatchedRes.stdout.includes("repo/no-any"))

          // `--unmatched` combined with `--max-chars` keeps total output (including scaffolding) within budget
          const unmatchedAgentFull = yield* runCliWithStdin([
            "check",
            extDir,
            "--unmatched",
            "--format",
            "agent-md",
            "--exit-zero",
          ])
          assert.strictEqual(unmatchedAgentFull.exitCode, 0)
          assert.isTrue(unmatchedAgentFull.stdout.includes("Suggested `splint.config.ts` Handlers"))
          const unmatchedTightBudget = Math.max(
            120,
            Math.floor(unmatchedAgentFull.stdout.length * 0.7),
          )
          const unmatchedAgentBudgeted = yield* runCliWithStdin([
            "check",
            extDir,
            "--unmatched",
            "--format",
            "agent-md",
            "--max-chars",
            String(unmatchedTightBudget),
            "--exit-zero",
          ])
          assert.strictEqual(unmatchedAgentBudgeted.exitCode, 0)
          assert.isTrue(unmatchedAgentBudgeted.stdout.trimEnd().length <= unmatchedTightBudget)
          const tightFenceCount = unmatchedAgentBudgeted.stdout
            .split(/\r?\n/)
            .filter((line) => line.trimStart().startsWith("```")).length
          assert.strictEqual(tightFenceCount % 2, 0)

          const unmatchedTinyBudget = 200
          const unmatchedAgentTiny = yield* runCliWithStdin([
            "check",
            extDir,
            "--unmatched",
            "--format",
            "agent-md",
            "--max-chars",
            String(unmatchedTinyBudget),
            "--exit-zero",
          ])
          assert.strictEqual(unmatchedAgentTiny.exitCode, 0)
          assert.isTrue(unmatchedAgentTiny.stdout.trimEnd().length <= unmatchedTinyBudget)
          assert.isFalse(unmatchedAgentTiny.stdout.includes("defineHandler({"))
          const tinyFenceCount = unmatchedAgentTiny.stdout
            .split(/\r?\n/)
            .filter((line) => line.trimStart().startsWith("```")).length
          assert.strictEqual(tinyFenceCount % 2, 0)

          // `--unmatched` combined with `--hook claude` fails open with a notice instead of dropping blocking violations
          const hookUnmatched = yield* runCliWithStdin([
            "check",
            extDir,
            "--unmatched",
            "--hook",
            "claude",
          ])
          assert.strictEqual(hookUnmatched.exitCode, 0)
          const hookUnmatchedPayload = yield* decodeClaudeHookJson(hookUnmatched.stdout.trim())
          assert.strictEqual(hookUnmatchedPayload.decision, undefined)
          assert.isTrue(hookUnmatchedPayload.systemMessage?.includes("--unmatched") === true)

          // `splint doctor` exits 1 when splint.config.ts is invalid
          yield* fs.writeFileString(
            path.join(extDir, "splint.config.ts"),
            "export default { unknownKey: true }\n",
          )
          const doctorErr = yield* runCliWithStdin(["doctor", extDir])
          assert.strictEqual(doctorErr.exitCode, 1)
          assert.isTrue(doctorErr.stdout.includes("[ERR]  Config:"))

          // `splint check --max-chars` respects character budget and rejects non-positive values
          const fullCheck = yield* runCliWithStdin([
            "check",
            "fixtures/sample-app",
            "--format",
            "agent-md",
            "--exit-zero",
          ])
          assert.strictEqual(fullCheck.exitCode, 0)
          const budget = Math.floor(fullCheck.stdout.length / 2)
          const budgetedCheck = yield* runCliWithStdin([
            "check",
            "fixtures/sample-app",
            "--format",
            "agent-md",
            "--max-chars",
            String(budget),
            "--exit-zero",
          ])
          assert.strictEqual(budgetedCheck.exitCode, 0)
          assert.isTrue(budgetedCheck.stdout.trimEnd().length <= budget)
          assert.isTrue(budgetedCheck.stdout.includes("--max-chars"))

          const badMaxChars = yield* runCliWithStdin([
            "check",
            "fixtures/sample-app",
            "--max-chars",
            "0",
          ])
          assert.isTrue(badMaxChars.exitCode !== 0)
          assert.isTrue(badMaxChars.stderr.includes("Expected a positive integer for --max-chars"))

          // Invalid `--max-chars 0` also fails at parse time in `--hook claude` mode (never silently skipped with exit 0)
          const badHookMaxChars = yield* runCliWithStdin([
            "check",
            "fixtures/sample-app",
            "--hook",
            "claude",
            "--max-chars",
            "0",
          ])
          assert.isTrue(badHookMaxChars.exitCode !== 0)
          assert.isTrue(
            badHookMaxChars.stderr.includes("Expected a positive integer for --max-chars"),
          )

          // `splint init` scaffolds a fresh repo that immediately passes `splint doctor`
          const initDir = yield* fs.makeTempDirectoryScoped({ prefix: "splint-cli-init-" })
          yield* fs.makeDirectory(path.join(initDir, ".git"), { recursive: true })
          yield* fs.writeFileString(
            path.join(initDir, "package.json"),
            JSON.stringify({ name: "cli-init-app", type: "module" }, null, 2),
          )
          yield* fs.writeFileString(
            path.join(initDir, "biome.json"),
            JSON.stringify({ root: true, linter: { enabled: true } }, null, 2),
          )
          const initRes = yield* runCliWithStdin(["init", initDir, "--claude-hook", "--json"])
          assert.strictEqual(initRes.exitCode, 0)
          assert.isTrue(initRes.stdout.includes('"action": "created"'))
          const postInitDoctor = yield* runCliWithStdin(["doctor", initDir, "--json"])
          assert.strictEqual(postInitDoctor.exitCode, 0)
          assert.isTrue(postInitDoctor.stdout.includes('"ok": true'))
        }),
      ).pipe(Effect.provide(LiveLayer)),
  )

  it.live(
    "fetches the full 25-ref unlinked window and scopes passive-type unlinked lookups to memberName",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "splint-unlinked-" })
          yield* fs.makeDirectory(path.join(dir, ".git"), { recursive: true })
          yield* fs.makeDirectory(path.join(dir, "src"), { recursive: true })
          yield* fs.makeDirectory(path.join(dir, "tests"), { recursive: true })
          yield* fs.writeFileString(
            path.join(dir, "package.json"),
            JSON.stringify({ name: "unlinked-fixture", type: "module" }, null, 2),
          )
          yield* fs.writeFileString(
            path.join(dir, "biome.json"),
            JSON.stringify(
              {
                root: true,
                linter: {
                  enabled: true,
                  rules: {
                    recommended: false,
                    suspicious: { noExplicitAny: "error" },
                  },
                },
              },
              null,
              2,
            ),
          )
          yield* fs.writeFileString(
            path.join(dir, "src", "payments.ts"),
            "export function dispatchPayment(raw: any) {\n  return raw\n}\n",
          )
          yield* fs.writeFileString(
            path.join(dir, "src", "ledger.ts"),
            "export interface LedgerContract {\n  settleEntry: any\n}\n",
          )
          // 9 test-file unlinked calls (exceeding the old fetch limit of 8) plus 1 prod call.
          yield* fs.writeFileString(
            path.join(dir, "tests", "a_payments.test.ts"),
            [
              "export function exerciseMocks(mock: unknown) {",
              "  const client = mock as Record<string, (...args: ReadonlyArray<unknown>) => void>",
              "  client.dispatchPayment(1)",
              "  client.dispatchPayment(2)",
              "  client.dispatchPayment(3)",
              "  client.dispatchPayment(4)",
              "  client.dispatchPayment(5)",
              "  client.dispatchPayment(6)",
              "  client.dispatchPayment(7)",
              "  client.dispatchPayment(8)",
              "  client.dispatchPayment(9)",
              "}",
            ].join("\n"),
          )
          yield* fs.writeFileString(
            path.join(dir, "src", "z_runtime.ts"),
            [
              "export function runDynamic(bus: unknown) {",
              "  const target = bus as Record<string, (...args: ReadonlyArray<unknown>) => void>",
              "  target.dispatchPayment('ok')",
              "  target.LedgerContract()",
              "}",
            ].join("\n"),
          )

          const res = yield* runCliWithStdin(["check", dir, "--format", "json", "--exit-zero"])
          assert.strictEqual(res.exitCode, 0)
          const report = yield* decodeReportJson(res.stdout)

          const dispatchPacket = report.packets.find((p) => p.symbolName === "dispatchPayment")
          assert.isDefined(dispatchPacket)
          assert.isTrue(
            (dispatchPacket.unlinkedCallSites ?? []).some(
              (ref) =>
                ref.filePath === "src/z_runtime.ts" &&
                ref.referenceName.includes("dispatchPayment"),
            ),
          )

          const ledgerPacket = report.packets.find(
            (p) => p.symbolName === "LedgerContract.settleEntry",
          )
          assert.isDefined(ledgerPacket)
          assert.strictEqual(ledgerPacket.unlinkedCallSites?.length ?? 0, 0)
        }),
      ).pipe(Effect.provide(LiveLayer)),
  )

  it.live(
    "enriches presets.architecture() with live fileImporters, importCycles, and @deprecated callee docstrings",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "splint-arch-" })
          yield* fs.makeDirectory(path.join(dir, ".git"), { recursive: true })
          yield* fs.makeDirectory(path.join(dir, "src"), { recursive: true })
          yield* fs.makeDirectory(path.join(dir, "tests"), { recursive: true })
          yield* fs.writeFileString(
            path.join(dir, "package.json"),
            JSON.stringify({ name: "arch-fixture", type: "module" }, null, 2),
          )
          yield* fs.writeFileString(
            path.join(dir, "biome.json"),
            JSON.stringify(
              {
                root: true,
                linter: {
                  enabled: true,
                  rules: {
                    recommended: false,
                    performance: { noBarrelFile: "error" },
                    suspicious: {
                      noImportCycles: "error",
                      noDeprecatedImports: "error",
                    },
                  },
                },
              },
              null,
              2,
            ),
          )
          const indexModuleUrl = new URL("../dist/index.js", import.meta.url).href
          yield* fs.writeFileString(
            path.join(dir, "splint.config.mjs"),
            [
              `import { defineConfig, presets } from ${JSON.stringify(indexModuleUrl)}`,
              "export default defineConfig({",
              "  presets: [presets.architecture()],",
              "})",
            ].join("\n"),
          )
          yield* fs.writeFileString(
            path.join(dir, "src", "legacy.ts"),
            [
              "/**",
              " * Legacy default invoice handler.",
              " * @deprecated Use createInvoiceV2 instead.",
              " */",
              "export default function legacyDefault(id: string): string {",
              '  return "def:" + id',
              "}",
              "/**",
              " * Formats an invoice.",
              " * @deprecated Use formatInvoiceV2 instead.",
              " */",
              "export function formatInvoice(id: string): string {",
              "  return id",
              "}",
              "/**",
              " * Legacy tax helper.",
              " * @deprecated Use computeTaxV2 instead.",
              " */",
              "export function legacyTax(id: string): string {",
              '  return "tax:" + id',
              "}",
              "export function formatInvoiceV2(id: string): string {",
              '  return "v2:" + id',
              "}",
            ].join("\n"),
          )
          yield* fs.writeFileString(
            path.join(dir, "src", "legacyIdent.ts"),
            [
              "/**",
              " * Legacy identifier default export.",
              " * @deprecated Use newIdentHelper instead.",
              " */",
              "function legacyIdentHelper(id: string): string {",
              '  return "ident:" + id',
              "}",
              "export default legacyIdentHelper",
            ].join("\n"),
          )
          yield* fs.writeFileString(
            path.join(dir, "src", "index.ts"),
            [
              'export { formatInvoice as fi, formatInvoiceV2 } from "./legacy.js"',
              'export * from "./legacy.js"',
            ].join("\n"),
          )
          yield* fs.writeFileString(
            path.join(dir, "src", "consumer.ts"),
            [
              "import legacyDefault, {",
              "  formatInvoice,",
              "} from './legacy.js'",
              "import legacyIdentHelper from './legacyIdent.js'",
              "import {",
              "  fi,",
              "  formatInvoiceV2,",
              "  legacyTax,",
              "} from './index.js'",
              "export function render(id: string): string {",
              "  return legacyDefault(id) + formatInvoice(id) + legacyIdentHelper(id) + fi(id) + formatInvoiceV2(id) + legacyTax(id)",
              "}",
            ].join("\n"),
          )
          yield* fs.writeFileString(
            path.join(dir, "tests", "consumer.test.ts"),
            [
              'import { formatInvoiceV2 } from "../src/index.js"',
              "export const testRef = formatInvoiceV2('1')",
            ].join("\n"),
          )
          yield* fs.writeFileString(
            path.join(dir, "src", "cycleA.ts"),
            [
              "import *",
              '  as cycleB from "./cycleB.js"',
              "export type PingKind = string",
              "export function pingA(): PingKind { return cycleB.pingB() }",
            ].join("\n"),
          )
          yield* fs.writeFileString(
            path.join(dir, "src", "cycleB.ts"),
            [
              "import {",
              "  /* type-only */ type PingKind, // inline comment",
              '} /* between */ from "./cycleA.js"',
              'import { pingA } from "./cycleA.js"',
              "export function pingB(): PingKind { return pingA() }",
            ].join("\n"),
          )

          const jsonRes = yield* runCliWithStdin(["check", dir, "--format", "json", "--exit-zero"])
          assert.strictEqual(jsonRes.exitCode, 0)
          const report = yield* decodeReportJson(jsonRes.stdout)

          // 1. Barrel file (`src/index.ts`) gets File Importers (`src/consumer.ts` with full multi-line statement + 1 test file)
          const barrelPacket = report.packets.find(
            (p) => p.filePath === "src/index.ts" && p.rules.includes("arch/no-barrel-file"),
          )
          assert.isDefined(barrelPacket)
          const consumerImporter = barrelPacket.fileImporters?.importers.find(
            (imp) => imp.filePath === "src/consumer.ts",
          )
          assert.isDefined(consumerImporter)
          assert.isTrue(
            (consumerImporter.importStatement ?? "").includes("formatInvoiceV2") &&
              (consumerImporter.importStatement ?? "").includes("./index.js"),
          )
          assert.strictEqual(barrelPacket.fileImporters?.totalProd, 1)
          assert.strictEqual(barrelPacket.fileImporters?.totalTest, 1)

          // 2. Import cycle (`src/cycleA.ts`) gets Circular Imports + File Importers (preferring runtime import over earlier `import type`) + split namespace callee (`cycleB.ts`)
          const cyclePacket = report.packets.find(
            (p) => p.filePath === "src/cycleA.ts" && p.rules.includes("arch/no-import-cycles"),
          )
          assert.isDefined(cyclePacket)
          assert.isTrue((cyclePacket.importCycles?.length ?? 0) > 0)
          const cycleBImporter = (cyclePacket.fileImporters?.importers ?? []).find(
            (imp) => imp.filePath === "src/cycleB.ts",
          )
          assert.isDefined(cycleBImporter)
          assert.strictEqual(cycleBImporter.importLine, 4)
          assert.isTrue((cycleBImporter.importStatement ?? "").includes("import { pingA }"))
          assert.isTrue(
            cyclePacket.callees.some((c) => c.filePath === "src/cycleB.ts" && c.kind === "file"),
          )

          // 3. Real CodeGraph import callee enrichment: default function, named multi-line, ident default, aliased barrel, and export *
          const depPackets = report.packets.filter(
            (p) => p.filePath === "src/consumer.ts" && p.rules.includes("arch/no-deprecated"),
          )
          const depCalleeByName = new Map(
            depPackets.flatMap((p) => p.callees.map((c) => [c.symbolName, c] as const)),
          )
          assert.isTrue(
            (depCalleeByName.get("legacyDefault")?.docstring ?? "").includes(
              "@deprecated Use createInvoiceV2",
            ),
          )
          assert.isTrue(
            (depCalleeByName.get("formatInvoice")?.docstring ?? "").includes(
              "@deprecated Use formatInvoiceV2",
            ),
          )
          assert.isTrue(
            (depCalleeByName.get("legacyIdentHelper")?.docstring ?? "").includes(
              "@deprecated Use newIdentHelper",
            ),
          )
          assert.isTrue(
            (depCalleeByName.get("legacyTax")?.docstring ?? "").includes(
              "@deprecated Use computeTaxV2",
            ),
          )
          // Multi-line import diagnostic on `formatInvoice` (line 2) narrows to ONLY `formatInvoice` (not `legacyDefault`)
          const formatInvoicePacket = depPackets.find((p) => p.startLine === 2)
          assert.isDefined(formatInvoicePacket)
          assert.deepStrictEqual(
            formatInvoicePacket.callees.map((c) => c.symbolName),
            ["formatInvoice"],
          )

          // 4. Agent Markdown renders File Importers and callee *Doc:* lines cleanly
          const mdRes = yield* runCliWithStdin([
            "check",
            dir,
            "--format",
            "agent-md",
            "--exit-zero",
          ])
          assert.strictEqual(mdRes.exitCode, 0)
          assert.isTrue(mdRes.stdout.includes("### File Importers (1 (+1 test file))"))
          assert.isTrue(mdRes.stdout.includes("*Doc:* @deprecated Use formatInvoiceV2 instead."))
          assert.isTrue(mdRes.stdout.includes("*Doc:* @deprecated Use createInvoiceV2 instead."))
        }),
      ).pipe(Effect.provide(LiveLayer)),
  )

  it.live(
    "enriches presets.react() with live JSX component callers, hook callees, and nearby types across Biome and Oxlint",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "splint-react-" })
          yield* fs.makeDirectory(path.join(dir, ".git"), { recursive: true })
          yield* fs.makeDirectory(path.join(dir, "src"), { recursive: true })
          yield* fs.writeFileString(
            path.join(dir, "package.json"),
            JSON.stringify({ name: "react-fixture", type: "module" }, null, 2),
          )
          yield* fs.writeFileString(
            path.join(dir, "biome.json"),
            JSON.stringify(
              {
                root: true,
                formatter: { enabled: false },
                linter: {
                  enabled: true,
                  rules: {
                    preset: "none",
                    correctness: {
                      useExhaustiveDependencies: "error",
                      useHookAtTopLevel: "error",
                      noNestedComponentDefinitions: "error",
                    },
                    suspicious: {
                      noArrayIndexKey: "error",
                    },
                  },
                },
              },
              null,
              2,
            ),
          )
          yield* fs.writeFileString(
            path.join(dir, ".oxlintrc.json"),
            JSON.stringify(
              {
                plugins: ["react"],
                rules: {
                  "react/exhaustive-deps": "error",
                  "react/rules-of-hooks": "error",
                  "react/set-state-in-effect": "error",
                  "react/no-deriving-state-in-effects": "error",
                  "react/no-unstable-nested-components": "error",
                  "react/no-array-index-key": "error",
                },
              },
              null,
              2,
            ),
          )
          const indexModuleUrl = new URL("../dist/index.js", import.meta.url).href
          yield* fs.writeFileString(
            path.join(dir, "splint.config.mjs"),
            [
              `import { defineConfig, presets } from ${JSON.stringify(indexModuleUrl)}`,
              "export default defineConfig({",
              '  linters: ["biome"],',
              "  presets: [presets.react()],",
              "})",
            ].join("\n"),
          )
          yield* fs.writeFileString(
            path.join(dir, "src", "api.ts"),
            [
              "export interface InvoiceLineItem {",
              "  readonly id: string",
              "  readonly label: string",
              "}",
              "export async function fetchInvoice(id: string): Promise<ReadonlyArray<InvoiceLineItem>> {",
              "  return [{ id, label: id }]",
              "}",
            ].join("\n"),
          )
          yield* fs.writeFileString(
            path.join(dir, "src", "InvoiceCard.tsx"),
            [
              'import { useEffect, useState } from "react"',
              'import { fetchInvoice, type InvoiceLineItem } from "./api.js"',
              "export interface InvoiceCardProps {",
              "  readonly invoiceId: string",
              "  readonly currency: string",
              "  readonly items: ReadonlyArray<InvoiceLineItem>",
              "}",
              "export function InvoiceCard({ invoiceId, currency, items }: InvoiceCardProps) {",
              '  const [summary, setSummary] = useState("")',
              "  useEffect(() => {",
              "    setSummary(invoiceId + currency)",
              "    void fetchInvoice(invoiceId)",
              "  }, [invoiceId])",
              "  function Badge() {",
              "    return <span>{summary}</span>",
              "  }",
              "  return (",
              "    <div>",
              "      <Badge />",
              "      {items.map((item, idx) => <p key={idx}>{item.label}</p>)}",
              "    </div>",
              "  )",
              "}",
            ].join("\n"),
          )
          yield* fs.writeFileString(
            path.join(dir, "src", "Dashboard.tsx"),
            [
              'import { InvoiceCard } from "./InvoiceCard.js"',
              'import type { InvoiceLineItem } from "./api.js"',
              "export function Dashboard({ id, items }: { readonly id: string; readonly items: ReadonlyArray<InvoiceLineItem> }) {",
              '  return <InvoiceCard invoiceId={id} currency="USD" items={items} />',
              "}",
            ].join("\n"),
          )

          // 1. Biome run via `splint check` enriches JSX callers (`Dashboard`), callees (`fetchInvoice`), and nearby types (`InvoiceLineItem`)
          const biomeRes = yield* runCliWithStdin(["check", dir, "--format", "json", "--exit-zero"])
          assert.strictEqual(biomeRes.exitCode, 0)
          const biomeReport = yield* decodeReportJson(biomeRes.stdout)
          const cardPacket = biomeReport.packets.find(
            (p) => p.filePath === "src/InvoiceCard.tsx" && p.symbolName === "InvoiceCard",
          )
          assert.isDefined(cardPacket)
          assert.isTrue(cardPacket.rules.includes("react/exhaustive-deps"))
          assert.isTrue(cardPacket.rules.includes("react/no-array-index-key"))
          assert.isTrue(
            biomeReport.packets.some(
              (p) =>
                p.filePath === "src/InvoiceCard.tsx" &&
                p.rules.includes("react/no-nested-components"),
            ),
          )
          assert.isTrue(
            cardPacket.callers.some(
              (c) => c.symbolName === "Dashboard" && c.filePath === "src/Dashboard.tsx",
            ),
          )
          assert.isTrue(
            cardPacket.callees.some(
              (c) => c.symbolName === "fetchInvoice" && c.filePath === "src/api.ts",
            ),
          )
          assert.isTrue(cardPacket.nearbyTypes.some((t) => t.name === "InvoiceLineItem"))

          // 2. Oxlint run piped into `splint check --stdin` matches `react/set-state-in-effect`, `react-hooks/exhaustive-deps`, and `react/no-nested-components`
          const oxlintBin = path.join(PACKAGE_ROOT_DIR, "node_modules/.bin/oxlint")
          const oxlintProc = ChildProcess.make(oxlintBin, ["--format=json", "src"], {
            cwd: dir,
            stdin: "ignore",
          })
          const oxlintHandle = yield* spawner.spawn(oxlintProc)
          const [oxlintStdout] = yield* Effect.all(
            [oxlintHandle.stdout.pipe(Stream.decodeText(), Stream.mkString), oxlintHandle.exitCode],
            { concurrency: "unbounded" },
          )
          assert.isTrue(oxlintStdout.trim().length > 0)

          const stdinRes = yield* runCliWithStdin(
            ["check", "--stdin", dir, "--format", "json", "--exit-zero"],
            oxlintStdout,
          )
          assert.strictEqual(stdinRes.exitCode, 0)
          const oxlintReport = yield* decodeReportJson(stdinRes.stdout)
          const oxlintCardPacket = oxlintReport.packets.find(
            (p) => p.filePath === "src/InvoiceCard.tsx" && p.symbolName === "InvoiceCard",
          )
          assert.isDefined(oxlintCardPacket)
          assert.isTrue(oxlintCardPacket.rules.includes("react/set-state-in-effect"))
          assert.isTrue(oxlintCardPacket.rules.includes("react/exhaustive-deps"))
          assert.isTrue(oxlintCardPacket.rules.includes("react/no-array-index-key"))
          assert.isTrue(
            oxlintReport.packets.some(
              (p) =>
                p.filePath === "src/InvoiceCard.tsx" &&
                p.rules.includes("react/no-nested-components"),
            ),
          )
          assert.isTrue(
            oxlintCardPacket.callers.some(
              (c) => c.symbolName === "Dashboard" && c.filePath === "src/Dashboard.tsx",
            ),
          )
        }),
      ).pipe(Effect.provide(LiveLayer)),
  )
})
