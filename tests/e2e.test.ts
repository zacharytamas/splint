import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem, Layer, Path, Schema } from "effect"
import { SlopReport } from "../src/domain.js"
import { analyzeRepository } from "../src/pipeline.js"
import { BiomeService } from "../src/services/BiomeService.js"
import { CodeGraphService } from "../src/services/CodeGraphService.js"
import { ReportFormatter } from "../src/services/ReportFormatter.js"

const LiveLayer = Layer.mergeAll(
  BiomeService.layer,
  CodeGraphService.layer,
  ReportFormatter.layer,
).pipe(Layer.provideMerge(NodeServices.layer))

const decodeReportJson = Schema.decodeUnknownEffect(Schema.fromJsonString(SlopReport))

describe("end-to-end analysis on fixtures/sample-app", () => {
  it.live("ranks load-bearing slop above leaf-node slop and hydrates 1-hop callers & schemas", () =>
    Effect.gen(function* () {
      const report = yield* analyzeRepository("fixtures/sample-app")
      const formatter = yield* ReportFormatter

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
      assert.strictEqual(first.blastRadiusScore, 36)
      assert.deepStrictEqual(
        first.callers.map((c) => c.symbolName),
        ["handleAuditLog", "handleBillingWebhook", "handleExportCsv"],
      )
      assert.isTrue(first.rules.includes("anti-slop/no-unknown-returns"))
      assert.isTrue(first.rules.includes("anti-slop/no-json-parse-assertion"))

      assert.strictEqual(second.symbolName, "extractInvoiceAmount")
      assert.strictEqual(second.inboundCallerCount, 2)
      assert.strictEqual(second.blastRadiusScore, 6)
      assert.deepStrictEqual(
        second.callers.map((c) => c.symbolName),
        ["handleBillingWebhook", "handleExportCsv"],
      )
      assert.isTrue(second.rules.includes("anti-slop/no-runtime-typeof"))
      assert.isTrue(second.nearbySchemas.some((s) => s.name === "InvoiceSchema"))
      assert.isTrue(second.nearbySchemas.some((s) => s.name === "Invoice"))

      assert.strictEqual(third.symbolName, "formatDebugSnapshot")
      assert.strictEqual(third.inboundCallerCount, 0)
      assert.strictEqual(third.blastRadiusScore, 4)
      assert.isTrue(first.blastRadiusScore > third.blastRadiusScore)
      assert.isTrue(second.blastRadiusScore > third.blastRadiusScore)

      assert.strictEqual(fourth.symbolName, "syncBillingEffect")
      assert.strictEqual(fourth.blastRadiusScore, 2)
      assert.isTrue(third.blastRadiusScore > fourth.blastRadiusScore)
      assert.isTrue(fourth.rules.includes("anti-slop/no-try-catch-in-effect-gen"))

      const leaderboard = formatter.formatLeaderboard(report)
      assert.isTrue(leaderboard.includes("SLOP-GRAPH BLAST-RADIUS LEADERBOARD"))
      assert.isTrue(leaderboard.includes("parseInvoicePayload"))

      const agentMd = formatter.formatAgentMarkdown(report)
      assert.isTrue(agentMd.includes("## #1 `parseInvoicePayload`"))
      assert.isTrue(agentMd.includes("handleBillingWebhook"))
      assert.isTrue(agentMd.includes("InvoiceSchema"))

      const jsonText = formatter.formatJson(report)
      const parsed = yield* decodeReportJson(jsonText)
      assert.strictEqual(parsed.totalDiagnostics, report.totalDiagnostics)
      assert.strictEqual(parsed.packets[0]?.symbolName, "parseInvoicePayload")
    }).pipe(Effect.provide(LiveLayer)),
  )

  it.live("scans external repos outside slop-graph even when they have their own biome.json", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const extDir = yield* fs.makeTempDirectoryScoped({ prefix: "slop-graph-ext-e2e-" })
        const srcDir = path.join(extDir, "src")
        const testDir = path.join(extDir, "test")
        yield* fs.makeDirectory(srcDir, { recursive: true })
        yield* fs.makeDirectory(testDir, { recursive: true })

        yield* fs.writeFileString(path.join(extDir, ".gitignore"), "dist/\n.codegraph/\n")
        yield* fs.writeFileString(
          path.join(extDir, "biome.json"),
          JSON.stringify({ linter: { enabled: true } }),
        )
        yield* fs.writeFileString(
          path.join(srcDir, "types.ts"),
          "export interface Order {\n  readonly id: string\n}\n",
        )
        yield* fs.writeFileString(
          path.join(srcDir, "step.ts"),
          "export interface ExecutionEvent {\n  readonly kind: string\n}\n",
        )
        yield* fs.writeFileString(
          path.join(srcDir, "parser.ts"),
          [
            'import type { Order } from "./types.js"',
            "export function parseOrder(raw: string): unknown {",
            "  const parsed = JSON.parse(raw) as Order",
            "  return parsed",
            "}",
          ].join("\n"),
        )
        yield* fs.writeFileString(
          path.join(srcDir, "handler.ts"),
          [
            'import { parseOrder } from "./parser.js"',
            "export function handleOrder(raw: string): string {",
            "  return String(parseOrder(raw))",
            "}",
          ].join("\n"),
        )
        yield* fs.writeFileString(
          path.join(testDir, "parser.test.ts"),
          [
            'import { parseOrder } from "../src/parser.js"',
            "export function testParseOrder(): string {",
            '  return String(parseOrder("{}"))',
            "}",
          ].join("\n"),
        )

        const report = yield* analyzeRepository(extDir)

        assert.isTrue(report.totalDiagnostics >= 3)
        assert.strictEqual(report.totalSymbols, 1)
        assert.strictEqual(report.packets[0]?.symbolName, "parseOrder")
        assert.strictEqual(report.packets[0]?.inboundCallerCount, 1)
        assert.strictEqual(report.packets[0]?.testCallerCount, 1)
        assert.strictEqual(report.packets[0]?.callers[0]?.symbolName, "handleOrder")
        assert.strictEqual(report.packets[0]?.testCallers[0]?.symbolName, "testParseOrder")
        assert.isTrue(report.packets[0]?.nearbySchemas.some((s) => s.name === "Order") ?? false)
        assert.isFalse(
          report.packets[0]?.nearbySchemas.some((s) => s.name === "ExecutionEvent") ?? true,
        )
      }),
    ).pipe(Effect.provide(LiveLayer)),
  )
})
