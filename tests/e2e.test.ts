import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem, Layer, Path, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { SplintReport } from "../src/domain.js"
import { analyzeRepository } from "../src/pipeline.js"
import { BiomeService } from "../src/services/BiomeService.js"
import { CodeGraphService } from "../src/services/CodeGraphService.js"
import { GitDiffService } from "../src/services/GitDiffService.js"
import { PACKAGE_ROOT_DIR, resolveLocalBinary } from "../src/services/ProcessRunner.js"
import { ReportFormatter } from "../src/services/ReportFormatter.js"

const LiveLayer = Layer.mergeAll(
  BiomeService.layer,
  CodeGraphService.layer,
  GitDiffService.layer,
  ReportFormatter.layer,
).pipe(Layer.provideMerge(NodeServices.layer))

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
        assert.deepStrictEqual(
          first.callers.map((c) => c.symbolName),
          ["handleAuditLog", "handleBillingWebhook", "handleExportCsv"],
        )
        assert.isTrue(first.rules.includes("sample-app/invoice-unknown-return"))
        assert.isTrue(first.rules.includes("anti-slop/no-json-parse-assertion"))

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
    "hydrates custom repo GritQL + noRestrictedImports rules using the target repo's own biome.json and splint.config.ts",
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

  it.live("hydrates Biome JSON piped over stdin via the `hydrate` CLI subcommand", () =>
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
        ["hydrate", "fixtures/sample-app", "--limit", "1"],
        biomeOut.stdout,
      )
      assert.strictEqual(result.exitCode, 0)
      assert.isTrue(result.stdout.includes("#1"))
      assert.isTrue(result.stdout.includes("parseInvoicePayload"))
      assert.isTrue(result.stdout.includes("## Shared Reference Evidence"))
    }).pipe(Effect.provide(LiveLayer)),
  )
})
