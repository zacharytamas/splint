import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import {
  AntiSlopDiagnostic,
  CalleeEdge,
  CallerEdge,
  locationKey,
  SchemaCandidate,
  SymbolContext,
  SymbolRef,
} from "../src/domain.js"
import { analyzeRepository } from "../src/pipeline.js"
import { BiomeService } from "../src/services/BiomeService.js"
import { MockCodeGraphLayer } from "../src/services/CodeGraphService.js"

describe("analyzeRepository pipeline with MockCodeGraphLayer", () => {
  it.effect(
    "hydrates diagnostics and ranks load-bearing slop first without spawning external tools",
    () =>
      Effect.gen(function* () {
        const diagnostics = [
          new AntiSlopDiagnostic({
            filePath: "src/leaf.ts",
            absolutePath: "/virtual/src/leaf.ts",
            line: 2,
            column: 10,
            endLine: 2,
            endColumn: 30,
            ruleId: "anti-slop/no-chained-type-assertions",
            category: "plugin",
            severity: "error",
            message: "This assertion chain discards type evidence.",
          }),
          new AntiSlopDiagnostic({
            filePath: "src/parser.ts",
            absolutePath: "/virtual/src/parser.ts",
            line: 3,
            column: 8,
            endLine: 9,
            endColumn: 2,
            ruleId: "anti-slop/no-unknown-returns",
            category: "plugin",
            severity: "error",
            message:
              "This function exposes `unknown` to its caller. Parse the value at its boundary and return a named domain type.",
          }),
          new AntiSlopDiagnostic({
            filePath: "src/parser.ts",
            absolutePath: "/virtual/src/parser.ts",
            line: 4,
            column: 19,
            endLine: 4,
            endColumn: 55,
            ruleId: "anti-slop/no-json-parse-assertion",
            category: "plugin",
            severity: "error",
            message:
              "Avoid asserting `JSON.parse(...)` directly. Decode JSON payloads with Effect `Schema.decodeUnknownEffect` and `Schema.fromJsonString` so malformed input becomes a typed error.",
          }),
        ]

        const parserContext = new SymbolContext({
          enclosingSymbol: new SymbolRef({
            id: "fn:parseInvoicePayload",
            name: "parseInvoicePayload",
            qualifiedName: "parseInvoicePayload",
            kind: "function",
            filePath: "src/parser.ts",
            startLine: 3,
            endLine: 9,
            signature: "(raw: string): unknown",
          }),
          callers: [
            new CallerEdge({
              symbolName: "handleBillingWebhook",
              kind: "function",
              filePath: "src/routes/billing.ts",
              startLine: 5,
              callLines: [6],
              relationships: ["calls"],
            }),
            new CallerEdge({
              symbolName: "handleExportCsv",
              kind: "function",
              filePath: "src/routes/export.ts",
              startLine: 3,
              callLines: [4],
              relationships: ["calls"],
            }),
            new CallerEdge({
              symbolName: "handleAuditLog",
              kind: "function",
              filePath: "src/routes/audit.ts",
              startLine: 3,
              callLines: [4],
              relationships: ["calls"],
            }),
          ],
          callees: [
            new CalleeEdge({
              symbolName: "InvoiceSchema",
              kind: "constant",
              filePath: "src/schemas.ts",
              startLine: 10,
              callLines: [6],
              relationships: ["references"],
            }),
          ],
          nearbySchemas: [
            new SchemaCandidate({
              name: "InvoiceSchema",
              kind: "constant",
              filePath: "src/schemas.ts",
              startLine: 10,
              signature: null,
              proximity: "imported",
            }),
          ],
        })

        const leafContext = new SymbolContext({
          enclosingSymbol: new SymbolRef({
            id: "fn:formatDebugSnapshot",
            name: "formatDebugSnapshot",
            qualifiedName: "formatDebugSnapshot",
            kind: "function",
            filePath: "src/leaf.ts",
            startLine: 1,
            endLine: 4,
            signature: "(input: string): string",
          }),
          callers: [],
          callees: [],
          nearbySchemas: [],
        })

        const contextsByLocation = new Map<string, SymbolContext>([
          [locationKey("src/parser.ts", 3), parserContext],
          [locationKey("src/parser.ts", 4), parserContext],
          [locationKey("src/leaf.ts", 2), leafContext],
        ])

        const TestLayer = Layer.mergeAll(
          BiomeService.layerMock(diagnostics),
          MockCodeGraphLayer({ contextsByLocation }),
        ).pipe(Layer.provideMerge(NodeServices.layer))

        const report = yield* analyzeRepository("/virtual").pipe(Effect.provide(TestLayer))

        assert.strictEqual(report.indexSummary.action, "mock")
        assert.strictEqual(report.totalDiagnostics, 3)
        assert.strictEqual(report.totalSymbols, 2)
        assert.strictEqual(report.packets[0]?.symbolName, "parseInvoicePayload")
        assert.strictEqual(report.packets[0]?.violations, 2)
        assert.strictEqual(report.packets[0]?.inboundCallerCount, 3)
        assert.strictEqual(report.packets[0]?.blastRadiusScore, 24)
        assert.strictEqual(report.packets[0]?.nearbySchemas[0]?.name, "InvoiceSchema")
        assert.strictEqual(report.packets[1]?.symbolName, "formatDebugSnapshot")
        assert.strictEqual(report.packets[1]?.inboundCallerCount, 0)
        assert.strictEqual(report.packets[1]?.blastRadiusScore, 2)
      }),
  )

  it.effect("short-circuits CodeGraph indexing when Biome reports zero violations", () =>
    Effect.gen(function* () {
      const TestLayer = Layer.mergeAll(
        BiomeService.layerMock([]),
        MockCodeGraphLayer({ contextsByLocation: new Map() }),
      ).pipe(Layer.provideMerge(NodeServices.layer))

      const report = yield* analyzeRepository("/virtual-clean").pipe(Effect.provide(TestLayer))

      assert.strictEqual(report.indexSummary.action, "skipped")
      assert.strictEqual(report.totalDiagnostics, 0)
      assert.strictEqual(report.totalSymbols, 0)
    }),
  )
})
