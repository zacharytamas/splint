import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import {
  AntiSlopDiagnostic,
  CalleeEdge,
  CallerEdge,
  HydratedDiagnostic,
  IndexSummary,
  SchemaCandidate,
  SlopReport,
  SymbolContext,
  SymbolRef,
} from "../src/domain.js"
import { classifyDiagnostic } from "../src/rulesCatalog.js"
import {
  buildSlopReport,
  computeBlastRadiusScore,
  extractLineSnippet,
  filterSlopReport,
  isTestFilePath,
} from "../src/scoring.js"
import { ReportFormatter } from "../src/services/ReportFormatter.js"

const decodeReportJson = Schema.decodeUnknownEffect(Schema.fromJsonString(SlopReport))

describe("scoring and rule classification", () => {
  it.effect("computes blastRadiusScore = violations * max(1, inboundCallerCount)", () =>
    Effect.sync(() => {
      assert.strictEqual(computeBlastRadiusScore(3, 0), 3)
      assert.strictEqual(computeBlastRadiusScore(3, 1), 3)
      assert.strictEqual(computeBlastRadiusScore(2, 2), 4)
      assert.strictEqual(computeBlastRadiusScore(3, 3), 9)
    }),
  )

  it.effect("classifies vendored biome-anti-slop, native Biome, and Effect v4 GritQL rules", () =>
    Effect.sync(() => {
      assert.strictEqual(
        classifyDiagnostic(
          "plugin",
          "This function exposes `unknown` to its caller. Parse the value at its boundary and return a named domain type.",
        )?.ruleId,
        "anti-slop/no-unknown-returns",
      )
      assert.strictEqual(
        classifyDiagnostic(
          "plugin",
          "Avoid asserting `JSON.parse(...)` directly. Decode JSON payloads with Effect `Schema.decodeUnknownEffect` and `Schema.fromJsonString` so malformed input becomes a typed error.",
        )?.ruleId,
        "anti-slop/no-json-parse-assertion",
      )
      assert.strictEqual(
        classifyDiagnostic(
          "plugin",
          "Avoid raw `try/catch` inside `Effect.gen` or `Effect.fn`. Wrap throwing code in `Effect.try` / `Effect.tryPromise` and recover with typed `Effect.catchTag` or `Effect.catch`.",
        )?.ruleId,
        "anti-slop/no-try-catch-in-effect-gen",
      )
      assert.strictEqual(
        classifyDiagnostic("lint/nursery/noUnsafeTypeAssertion", "Avoid unsafe type assertions.")
          ?.ruleId,
        "biome/noUnsafeTypeAssertion",
      )
      assert.isUndefined(classifyDiagnostic("format", "Formatter would have printed..."))
    }),
  )

  it.effect("ranks load-bearing symbols above leaf symbols with more violations", () =>
    Effect.gen(function* () {
      const loadBearingDiag = new HydratedDiagnostic({
        diagnostic: new AntiSlopDiagnostic({
          filePath: "src/parser.ts",
          absolutePath: "/repo/src/parser.ts",
          line: 4,
          column: 1,
          endLine: 4,
          endColumn: 40,
          ruleId: "anti-slop/no-unknown-returns",
          category: "plugin",
          severity: "error",
          message: "This function exposes `unknown` to its caller.",
        }),
        context: new SymbolContext({
          enclosingSymbol: new SymbolRef({
            id: "fn:parse",
            name: "parseOrder",
            qualifiedName: "parseOrder",
            kind: "function",
            filePath: "src/parser.ts",
            startLine: 3,
            endLine: 10,
            signature: "(raw: string): unknown",
          }),
          callers: [
            new CallerEdge({
              symbolName: "routeA",
              kind: "function",
              filePath: "src/routes/a.ts",
              startLine: 2,
              callLines: [5],
              relationships: ["calls"],
            }),
            new CallerEdge({
              symbolName: "routeB",
              kind: "function",
              filePath: "src/routes/b.ts",
              startLine: 2,
              callLines: [7],
              relationships: ["calls"],
            }),
            new CallerEdge({
              symbolName: "routeC",
              kind: "function",
              filePath: "src/routes/c.ts",
              startLine: 2,
              callLines: [9],
              relationships: ["calls"],
            }),
          ],
          callees: [],
          nearbySchemas: [
            new SchemaCandidate({
              name: "OrderSchema",
              kind: "constant",
              filePath: "src/schemas.ts",
              startLine: 1,
              signature: null,
              proximity: "imported",
            }),
          ],
        }),
        sourceSnippet: "> 4 | export function parseOrder(raw: string): unknown {",
        remediationHint: "Parse with OrderSchema.",
      })

      const leafDiagA = new HydratedDiagnostic({
        diagnostic: new AntiSlopDiagnostic({
          filePath: "src/leaf.ts",
          absolutePath: "/repo/src/leaf.ts",
          line: 2,
          column: 10,
          endLine: 2,
          endColumn: 30,
          ruleId: "anti-slop/no-chained-type-assertions",
          category: "plugin",
          severity: "error",
          message: "This assertion chain discards type evidence.",
        }),
        context: new SymbolContext({
          enclosingSymbol: new SymbolRef({
            id: "fn:leaf",
            name: "debugLeaf",
            qualifiedName: "debugLeaf",
            kind: "function",
            filePath: "src/leaf.ts",
            startLine: 1,
            endLine: 4,
            signature: "(x: string): string",
          }),
          callers: [],
          callees: [],
          nearbySchemas: [],
        }),
        sourceSnippet: "> 2 | return (x as unknown) as string",
        remediationHint: "Remove chained assertion.",
      })

      const leafDiagB = new HydratedDiagnostic({
        ...leafDiagA,
        diagnostic: new AntiSlopDiagnostic({
          ...leafDiagA.diagnostic,
          line: 3,
          ruleId: "biome/noUnsafeTypeAssertion",
        }),
      })

      const report = buildSlopReport({
        targetDir: "/repo",
        indexSummary: new IndexSummary({
          action: "mock",
          fileCount: 5,
          nodeCount: 20,
          edgeCount: 15,
        }),
        hydratedDiagnostics: [leafDiagA, leafDiagB, loadBearingDiag],
      })

      assert.strictEqual(report.totalDiagnostics, 3)
      assert.strictEqual(report.totalSymbols, 2)
      assert.strictEqual(report.packets[0]?.symbolName, "parseOrder")
      assert.strictEqual(report.packets[0]?.blastRadiusScore, 3)
      assert.strictEqual(report.packets[0]?.inboundCallerCount, 3)
      assert.strictEqual(report.packets[1]?.symbolName, "debugLeaf")
      assert.strictEqual(report.packets[1]?.blastRadiusScore, 2)

      const formatter = yield* ReportFormatter
      const md = formatter.formatAgentMarkdown(report)
      assert.isTrue(md.includes("OrderSchema"))
      assert.isTrue(md.includes("routeA"))

      const jsonText = formatter.formatJson(report)
      const roundTripped = yield* decodeReportJson(jsonText)
      assert.strictEqual(roundTripped.packets[0]?.symbolName, "parseOrder")

      const limitedMd = formatter.formatAgentMarkdown(report, 1)
      assert.isTrue(limitedMd.includes("showing top 1 of 2"))
      assert.isTrue(limitedMd.includes("## Rule Guide (Why These Rules Failed)"))
      assert.isTrue(limitedMd.includes("### `anti-slop/no-unknown-returns`"))
      assert.isFalse(limitedMd.includes("### `anti-slop/no-chained-type-assertions`"))
      assert.isTrue(limitedMd.includes("## #1 `parseOrder`"))
      assert.isFalse(limitedMd.includes("## #2 `debugLeaf`"))

      const limitedJson = yield* decodeReportJson(formatter.formatJson(report, 1))
      assert.strictEqual(limitedJson.totalSymbols, 2)
      assert.strictEqual(limitedJson.packets.length, 1)
      assert.strictEqual(limitedJson.packets[0]?.symbolName, "parseOrder")

      const byRule = filterSlopReport(report, { rule: "no-chained-type-assertions" })
      assert.strictEqual(byRule.totalSymbols, 1)
      assert.strictEqual(byRule.totalDiagnostics, 1)
      assert.strictEqual(byRule.packets[0]?.symbolName, "debugLeaf")
      assert.strictEqual(byRule.packets[0]?.rank, 1)

      const byCallers = filterSlopReport(report, { minCallers: 1 })
      assert.strictEqual(byCallers.totalSymbols, 1)
      assert.strictEqual(byCallers.packets[0]?.symbolName, "parseOrder")

      const byFile = filterSlopReport(report, { file: "src/leaf.ts" })
      assert.strictEqual(byFile.totalSymbols, 1)
      assert.strictEqual(byFile.packets[0]?.symbolName, "debugLeaf")
    }).pipe(Effect.provide(ReportFormatter.layer)),
  )

  it.effect("extracts numbered source snippets with > markers on offending lines", () =>
    Effect.sync(() => {
      const src = ["line1", "line2", "line3", "line4"].join("\n")
      const snippet = extractLineSnippet(src, 2, 3, new Set([2]), 1)
      assert.strictEqual(
        snippet,
        ["  1 | line1", "> 2 | line2", "  3 | line3", "  4 | line4"].join("\n"),
      )
    }),
  )

  it.effect(
    "excludes test callers from blast-radius score by default and elevates callees in checklist",
    () =>
      Effect.gen(function* () {
        assert.isTrue(isTestFilePath("test/execution/thread.test.ts"))
        assert.isTrue(isTestFilePath("packages/runtime/tests/foo.ts"))
        assert.isTrue(isTestFilePath("src/__tests__/helper.ts"))
        assert.isTrue(isTestFilePath("src/parser.spec.ts"))
        assert.isFalse(isTestFilePath("src/contest.ts"))
        assert.isFalse(isTestFilePath("src/routes/billing.ts"))

        const diag = new HydratedDiagnostic({
          diagnostic: new AntiSlopDiagnostic({
            filePath: "src/trigger.ts",
            absolutePath: "/repo/src/trigger.ts",
            line: 33,
            column: 5,
            endLine: 33,
            endColumn: 25,
            ruleId: "anti-slop/no-runtime-typeof",
            category: "plugin",
            severity: "error",
            message: "A `typeof` check narrows a representation without establishing its contract.",
          }),
          context: new SymbolContext({
            enclosingSymbol: new SymbolRef({
              id: "fn:createThread",
              name: "createThread",
              qualifiedName: "createThread",
              kind: "function",
              filePath: "src/trigger.ts",
              startLine: 25,
              endLine: 40,
              signature: "(agent: string): Thread",
            }),
            callers: [
              new CallerEdge({
                symbolName: "runChat",
                kind: "function",
                filePath: "src/cli/chat.ts",
                startLine: 100,
                callLines: [106],
                relationships: ["calls"],
              }),
              new CallerEdge({
                symbolName: "testThreadA",
                kind: "function",
                filePath: "test/execution/thread-a.test.ts",
                startLine: 10,
                callLines: [12],
                relationships: ["calls"],
              }),
              new CallerEdge({
                symbolName: "testThreadB",
                kind: "function",
                filePath: "test/execution/thread-b.test.ts",
                startLine: 20,
                callLines: [22],
                relationships: ["calls"],
              }),
            ],
            callees: [
              new CalleeEdge({
                symbolName: "toJson",
                kind: "function",
                filePath: "src/store/json.ts",
                startLine: 10,
                callLines: [32],
                relationships: ["calls"],
              }),
            ],
            nearbySchemas: [],
          }),
          sourceSnippet: "> 33 | if (typeof encoded !== 'string') return",
          remediationHint: "Fix boundary contract.",
        })

        const defaultReport = buildSlopReport({
          targetDir: "/repo",
          indexSummary: new IndexSummary({
            action: "mock",
            fileCount: 4,
            nodeCount: 10,
            edgeCount: 8,
          }),
          hydratedDiagnostics: [diag],
        })

        assert.strictEqual(defaultReport.packets[0]?.inboundCallerCount, 1)
        assert.strictEqual(defaultReport.packets[0]?.testCallerCount, 2)
        assert.strictEqual(defaultReport.packets[0]?.blastRadiusScore, 1)

        const withTests = buildSlopReport({
          targetDir: "/repo",
          indexSummary: defaultReport.indexSummary,
          hydratedDiagnostics: [diag],
          includeTestCallers: true,
        })
        assert.strictEqual(withTests.packets[0]?.blastRadiusScore, 3)

        const formatter = yield* ReportFormatter
        const md = formatter.formatAgentMarkdown(defaultReport)
        assert.isTrue(md.includes("### 1-Hop Production Callers (1)"))
        assert.isTrue(md.includes("Test callers (2 across 2 test files)"))
        assert.isTrue(
          md.includes("Inspect 1-hop outbound callees (`toJson` (`src/store/json.ts`))"),
        )
        assert.isTrue(md.includes("### Candidate Nearby Types & Schemas (0)"))

        const leaderboard = formatter.formatLeaderboard(defaultReport)
        assert.isTrue(leaderboard.includes("1 (+2t)"))
      }).pipe(Effect.provide(ReportFormatter.layer)),
  )
})
