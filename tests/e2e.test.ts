import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { Effect, Layer, Schema } from "effect"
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
      assert.strictEqual(first.blastRadiusScore, 9)
      assert.deepStrictEqual(
        first.callers.map((c) => c.symbolName),
        ["handleAuditLog", "handleBillingWebhook", "handleExportCsv"],
      )
      assert.isTrue(first.rules.includes("anti-slop/no-unknown-returns"))
      assert.isTrue(first.rules.includes("anti-slop/no-json-parse-assertion"))

      assert.strictEqual(second.symbolName, "extractInvoiceAmount")
      assert.strictEqual(second.inboundCallerCount, 2)
      assert.strictEqual(second.blastRadiusScore, 4)
      assert.deepStrictEqual(
        second.callers.map((c) => c.symbolName),
        ["handleBillingWebhook", "handleExportCsv"],
      )
      assert.isTrue(second.rules.includes("anti-slop/no-runtime-typeof"))
      assert.isTrue(second.nearbySchemas.some((s) => s.name === "InvoiceSchema"))
      assert.isTrue(second.nearbySchemas.some((s) => s.name === "Invoice"))

      assert.strictEqual(third.symbolName, "formatDebugSnapshot")
      assert.strictEqual(third.inboundCallerCount, 0)
      assert.strictEqual(third.blastRadiusScore, 3)
      assert.isTrue(first.blastRadiusScore > third.blastRadiusScore)
      assert.isTrue(second.blastRadiusScore > third.blastRadiusScore)

      assert.strictEqual(fourth.symbolName, "syncBillingEffect")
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
})
