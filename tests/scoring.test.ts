import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import {
  CalleeEdge,
  CallerEdge,
  ExportedSymbolSummary,
  FileImporterEdge,
  HydratedDiagnostic,
  ImportCycle,
  IndexSummary,
  LintDiagnostic,
  moduleExportsRefKey,
  RationaleNote,
  ResolvedModuleExportsEvidence,
  ResolvedSymbolEvidence,
  RuleGuideEntry,
  SchemaCandidate,
  SharedEvidence,
  SplintReport,
  SymbolContext,
  SymbolRef,
  symbolRefKey,
  TransitiveCallerEdge,
  UnlinkedReference,
  UnresolvedEvidenceRef,
} from "../src/domain.js"
import {
  buildSplintReport,
  computeBlastRadiusScore,
  countBlockingDiagnostics,
  extractLineSnippet,
  filterSplintReport,
  isTestFilePath,
} from "../src/scoring.js"
import { ReportFormatter } from "../src/services/ReportFormatter.js"

const decodeReportJson = Schema.decodeUnknownEffect(Schema.fromJsonString(SplintReport))
const ClaudeHookSchema = Schema.Struct({
  decision: Schema.Literal("block"),
  reason: Schema.String,
})
const decodeClaudeHook = Schema.decodeUnknownEffect(Schema.fromJsonString(ClaudeHookSchema))

describe("scoring, formatting, and Claude Stop hook output", () => {
  it.effect(
    "computes weighted blastRadiusScore with caller factor, passive kind discount, and visibility factor",
    () =>
      Effect.sync(() => {
        assert.strictEqual(computeBlastRadiusScore(3, 0), 2)
        assert.strictEqual(computeBlastRadiusScore(3, 1), 6)
        assert.strictEqual(computeBlastRadiusScore(3, 3), 12)
        assert.strictEqual(computeBlastRadiusScore(3, 3, "function", false), 7)
        assert.strictEqual(computeBlastRadiusScore(1, 20, "interface"), 11)
        assert.strictEqual(computeBlastRadiusScore(3, 16, "function"), 51)
      }),
  )

  it.effect(
    "ranks high-weight runtime casts above passive interfaces and deduplicates shared evidence",
    () =>
      Effect.gen(function* () {
        const symKey = symbolRefKey("src/untrusted.ts", "describeCause")
        const expKey = moduleExportsRefKey("src/schemas.ts")

        const highDiag = new HydratedDiagnostic({
          diagnostic: new LintDiagnostic({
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
            sourceLine: "export function parseOrder(raw: string): unknown {",
            linter: "biome",
            help: null,
          }),
          handlerId: "anti-slop/no-unknown-returns",
          matchedHandler: true,
          ruleWeight: 3,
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
                snippet: "> 5 | const order = parseOrder(req.body)",
              }),
              new CallerEdge({
                symbolName: "testRouteA",
                kind: "function",
                filePath: "test/routes/a.test.ts",
                startLine: 2,
                callLines: [5],
                relationships: ["calls"],
              }),
            ],
            callees: [
              new CalleeEdge({
                symbolName: "toJson",
                kind: "function",
                filePath: "src/json.ts",
                startLine: 10,
                callLines: [4],
                relationships: ["calls"],
                signature: "(value: unknown): string | NotJson",
              }),
            ],
            nearbyTypes: [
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
          referenceKeys: [symKey, expKey],
          sourceSnippet: "> 4 | export function parseOrder(raw: string): unknown {",
          remediationHint: "Parse with OrderSchema.",
          checklist: ["Decode JSON with OrderSchema inside `parseOrder`."],
        })

        const leafDiag = new HydratedDiagnostic({
          diagnostic: new LintDiagnostic({
            filePath: "src/leaf.ts",
            absolutePath: "/repo/src/leaf.ts",
            line: 2,
            column: 10,
            endLine: 2,
            endColumn: 30,
            ruleId: "anti-slop/no-shape-in-symbol-names",
            category: "plugin",
            severity: "error",
            message: "Rename this symbol.",
            sourceLine: "export const orderShape = 1",
            linter: "biome",
            help: null,
          }),
          handlerId: "anti-slop/no-shape-in-symbol-names",
          matchedHandler: true,
          ruleWeight: 0.5,
          context: new SymbolContext({
            enclosingSymbol: new SymbolRef({
              id: "var:shape",
              name: "orderShape",
              qualifiedName: "orderShape",
              kind: "constant",
              filePath: "src/leaf.ts",
              startLine: 2,
              endLine: 2,
              signature: null,
            }),
            callers: [],
            callees: [],
            nearbyTypes: [],
          }),
          referenceKeys: [],
          sourceSnippet: "> 2 | export const orderShape = 1",
          remediationHint: "Rename symbol.",
          checklist: [],
        })

        const report = buildSplintReport({
          targetDir: "/repo",
          configSource: "/repo/splint.config.ts",
          indexSummary: new IndexSummary({
            action: "mock",
            fileCount: 5,
            nodeCount: 20,
            edgeCount: 15,
          }),
          hydratedDiagnostics: [leafDiag, highDiag],
          ruleGuide: [
            new RuleGuideEntry({
              ruleId: "anti-slop/no-unknown-returns",
              title: "Never return unknown",
              intent: "Parse at boundary.",
              avoid: "Do not return any.",
              preferred: "Return concrete type.",
              weight: 3,
            }),
          ],
          sharedEvidence: new SharedEvidence({
            symbols: [
              new ResolvedSymbolEvidence({
                refKey: symKey,
                filePath: "src/untrusted.ts",
                symbolName: "describeCause",
                kind: "function",
                startLine: 3,
                endLine: 10,
                signature: "(cause: unknown): string",
                docstring: null,
                source: "export const describeCause = (cause: unknown): string => ...",
              }),
            ],
            moduleExports: [
              new ResolvedModuleExportsEvidence({
                refKey: expKey,
                filePath: "src/schemas.ts",
                exports: [
                  new ExportedSymbolSummary({
                    name: "OrderSchema",
                    kind: "constant",
                    startLine: 1,
                    signature: null,
                  }),
                ],
              }),
            ],
            exampleImporters: [],
            unresolvedReferences: [],
          }),
        })

        assert.strictEqual(report.packets[0]?.symbolName, "parseOrder")
        assert.strictEqual(report.packets[0]?.inboundCallerCount, 1)
        assert.strictEqual(report.packets[0]?.testCallerCount, 1)
        assert.strictEqual(report.packets[1]?.symbolName, "orderShape")

        const formatter = yield* ReportFormatter
        const leaderboard = formatter.formatLeaderboard(report, 1)
        assert.isTrue(leaderboard.includes("Config: /repo/splint.config.ts"))

        const md = formatter.formatAgentMarkdown(report, 1)
        assert.isTrue(md.includes("- **Config:** `/repo/splint.config.ts`"))
        assert.isTrue(md.includes("## Shared Reference Evidence"))
        assert.isTrue(md.includes("Symbol `describeCause`"))
        assert.isTrue(md.includes("Module Exports — `src/schemas.ts`"))
        assert.isTrue(md.includes("Decode JSON with OrderSchema inside `parseOrder`."))
        assert.isTrue(md.includes("> 5 | const order = parseOrder(req.body)"))
        assert.isFalse(md.includes("## #2 `orderShape`"))

        const jsonText = formatter.formatJson(report, 1)
        const decoded = yield* decodeReportJson(jsonText)
        assert.strictEqual(decoded.packets.length, 1)

        const hookJson = formatter.formatClaudeHook(report, 1)
        const hookPayload = yield* decodeClaudeHook(hookJson)
        assert.strictEqual(hookPayload.decision, "block")
        assert.isTrue(hookPayload.reason.includes("parseOrder"))

        const filtered = filterSplintReport(report, { minCallers: 1 })
        assert.strictEqual(filtered.totalSymbols, 1)
        assert.strictEqual(filtered.packets[0]?.symbolName, "parseOrder")

        const withTests = filterSplintReport(report, { includeTestCallers: true })
        const withTestsMd = formatter.formatAgentMarkdown(withTests, 1)
        assert.isTrue(withTestsMd.includes("3 callerFactor"))
        assert.isTrue(withTestsMd.includes("includes 1 test caller(s)"))
      }).pipe(Effect.provide(ReportFormatter.layer)),
  )

  it.effect("classifies test file paths cleanly and formats numbered snippets", () =>
    Effect.sync(() => {
      assert.isTrue(isTestFilePath("test/execution/thread.test.ts"))
      assert.isTrue(isTestFilePath("src/__tests__/a.ts"))
      assert.isFalse(isTestFilePath("src/contest.ts"))

      const snippet = extractLineSnippet("a\nb\nc", 2, 2, new Set([2]), 1)
      assert.strictEqual(snippet, "  1 | a\n> 2 | b\n  3 | c")
    }),
  )

  it.effect(
    "treats warning-only reports as non-blocking by default and blocking with failOnWarnings",
    () =>
      Effect.gen(function* () {
        const warnDiag = new HydratedDiagnostic({
          diagnostic: new LintDiagnostic({
            filePath: "src/warn.ts",
            absolutePath: "/repo/src/warn.ts",
            line: 2,
            column: 1,
            endLine: 2,
            endColumn: 20,
            ruleId: "lint/style/useTemplate",
            category: "lint/style/useTemplate",
            severity: "warning",
            message: "Prefer template literals.",
            sourceLine: 'export const x = "a" + b',
            linter: "biome",
            help: null,
          }),
          handlerId: "lint/style/useTemplate",
          matchedHandler: true,
          ruleWeight: 1,
          context: new SymbolContext({
            enclosingSymbol: new SymbolRef({
              id: "c:x",
              name: "x",
              qualifiedName: "x",
              kind: "constant",
              filePath: "src/warn.ts",
              startLine: 2,
              endLine: 2,
              signature: null,
              isExported: true,
            }),
            callers: [],
            callees: [],
            nearbyTypes: [],
          }),
          referenceKeys: [],
          sourceSnippet: '> 2 | export const x = "a" + b',
          remediationHint: null,
          checklist: [],
        })

        const report = buildSplintReport({
          targetDir: "/repo",
          configSource: null,
          indexSummary: new IndexSummary({
            action: "mock",
            fileCount: 1,
            nodeCount: 1,
            edgeCount: 0,
          }),
          hydratedDiagnostics: [warnDiag],
          ruleGuide: [],
          sharedEvidence: new SharedEvidence({
            symbols: [],
            moduleExports: [],
            exampleImporters: [],
            unresolvedReferences: [],
          }),
        })

        assert.strictEqual(countBlockingDiagnostics(report, false), 0)
        assert.strictEqual(countBlockingDiagnostics(report, true), 1)

        const formatter = yield* ReportFormatter
        assert.strictEqual(formatter.formatClaudeHook(report), "")
        const blockingHook = formatter.formatClaudeHook(report, undefined, {
          failOnWarnings: true,
        })
        const parsed = yield* decodeClaudeHook(blockingHook)
        assert.strictEqual(parsed.decision, "block")

        const md = formatter.formatAgentMarkdown(report)
        assert.isTrue(md.includes("- **Config:** default (`presets.typescriptBoundary()`)"))
        assert.isTrue(md.includes("(0 errors, 1 warning)"))
        assert.isTrue(md.includes("(warning) Prefer template literals."))

        const leaderboard = formatter.formatLeaderboard(report)
        assert.isTrue(leaderboard.includes("Config: (default: presets.typescriptBoundary())"))
      }).pipe(Effect.provide(ReportFormatter.layer)),
  )

  it.effect(
    "filters unmatched diagnostics, generates starter handler scaffolding, and warns on unresolved evidence refs",
    () =>
      Effect.gen(function* () {
        const matchedDiag = new HydratedDiagnostic({
          diagnostic: new LintDiagnostic({
            filePath: "src/api.ts",
            absolutePath: "/repo/src/api.ts",
            line: 10,
            column: 1,
            endLine: 10,
            endColumn: 20,
            ruleId: "ts/no-explicit-any",
            category: "lint/suspicious/noExplicitAny",
            severity: "error",
            message: "Unexpected any.",
            sourceLine: "export const a: any = 1",
            linter: "biome",
            help: null,
          }),
          handlerId: "ts/no-explicit-any",
          matchedHandler: true,
          ruleWeight: 3,
          context: new SymbolContext({
            enclosingSymbol: new SymbolRef({
              id: "fn-api",
              name: "handleApi",
              qualifiedName: "handleApi",
              kind: "function",
              filePath: "src/api.ts",
              startLine: 8,
              endLine: 14,
              signature: "()",
              isExported: true,
            }),
            callers: [],
            callees: [],
            nearbyTypes: [],
          }),
          referenceKeys: ["symbol:src/helpers.ts::missingHelper"],
          sourceSnippet: "> 10 | export const a: any = 1",
          remediationHint: null,
          checklist: [],
        })

        const unmatchedPluginDiagA = new HydratedDiagnostic({
          diagnostic: new LintDiagnostic({
            filePath: "src/worker.ts",
            absolutePath: "/repo/src/worker.ts",
            line: 4,
            column: 3,
            endLine: 4,
            endColumn: 25,
            ruleId: "plugin/avoid-calling-foo-abc123",
            category: "plugin",
            severity: "error",
            message: "Avoid calling `foo()` directly; use the gateway.",
            sourceLine: "  foo()",
            linter: "biome",
            help: null,
          }),
          handlerId: "plugin/avoid-calling-foo-abc123",
          matchedHandler: false,
          ruleWeight: 1,
          context: new SymbolContext({
            enclosingSymbol: null,
            callers: [],
            callees: [],
            nearbyTypes: [],
          }),
          referenceKeys: [],
          sourceSnippet: "> 4 |   foo()",
          remediationHint: null,
          checklist: [],
        })

        const unmatchedPluginDiagB = new HydratedDiagnostic({
          diagnostic: new LintDiagnostic({
            filePath: "src/worker.ts",
            absolutePath: "/repo/src/worker.ts",
            line: 8,
            column: 3,
            endLine: 8,
            endColumn: 25,
            ruleId: "plugin/avoid-calling-bar-def456",
            category: "plugin",
            severity: "error",
            message: "Avoid calling `bar()` directly; use the gateway.",
            sourceLine: "  bar()",
            linter: "biome",
            help: null,
          }),
          handlerId: "plugin/avoid-calling-bar-def456",
          matchedHandler: false,
          ruleWeight: 1,
          context: new SymbolContext({
            enclosingSymbol: null,
            callers: [],
            callees: [],
            nearbyTypes: [],
          }),
          referenceKeys: [],
          sourceSnippet: "> 8 |   bar()",
          remediationHint: null,
          checklist: [],
        })

        // Distinct plugin message whose first 4 words collide with `avoid-calling-foo` to verify unique ID allocation.
        const collidingPluginDiag = new HydratedDiagnostic({
          diagnostic: new LintDiagnostic({
            filePath: "src/worker.ts",
            absolutePath: "/repo/src/worker.ts",
            line: 12,
            column: 3,
            endLine: 12,
            endColumn: 25,
            ruleId: "plugin/avoid-calling-foo-999999",
            category: "plugin",
            severity: "error",
            message: "Avoid calling `foo()` inside render loops.",
            sourceLine: "  foo()",
            linter: "biome",
            help: null,
          }),
          handlerId: "plugin/avoid-calling-foo-999999",
          matchedHandler: false,
          ruleWeight: 1,
          context: new SymbolContext({
            enclosingSymbol: null,
            callers: [],
            callees: [],
            nearbyTypes: [],
          }),
          referenceKeys: [],
          sourceSnippet: "> 12 |   foo()",
          remediationHint: null,
          checklist: [],
        })

        const report = buildSplintReport({
          targetDir: "/repo",
          configSource: "/repo/splint.config.ts",
          indexSummary: new IndexSummary({
            action: "mock",
            fileCount: 2,
            nodeCount: 2,
            edgeCount: 0,
          }),
          hydratedDiagnostics: [
            matchedDiag,
            unmatchedPluginDiagA,
            unmatchedPluginDiagB,
            collidingPluginDiag,
          ],
          ruleGuide: [],
          sharedEvidence: new SharedEvidence({
            symbols: [],
            moduleExports: [],
            exampleImporters: [],
            unresolvedReferences: [
              new UnresolvedEvidenceRef({
                refKey: "symbol:src/helpers.ts::missingHelper",
                kind: "symbol",
                reason: "Symbol `missingHelper` was not found in `src/helpers.ts`.",
              }),
            ],
          }),
        })

        const formatter = yield* ReportFormatter

        const md = formatter.formatAgentMarkdown(report)
        assert.isFalse(md.includes("References (see Shared Reference Evidence above)"))
        assert.isTrue(md.includes("### Unresolved Evidence References"))
        assert.isTrue(md.includes("symbol:src/helpers.ts::missingHelper"))

        const warnings = formatter.formatUnresolvedWarnings(report)
        assert.strictEqual(warnings.length, 1)
        assert.isTrue(warnings[0]?.includes("Warning [UnresolvedEvidence]"))

        const unmatchedReport = filterSplintReport(report, { unmatchedOnly: true })
        assert.strictEqual(unmatchedReport.totalDiagnostics, 3)
        assert.strictEqual(unmatchedReport.packets[0]?.filePath, "src/worker.ts")

        const scaffolding = formatter.formatUnmatchedScaffolding(unmatchedReport)
        assert.isTrue(scaffolding.includes("handlers: ["))
        assert.isTrue(scaffolding.includes("defineHandler({"))
        assert.isTrue(scaffolding.includes("// 2 diagnostic(s)"))
        assert.isTrue(
          scaffolding.includes("message: /Avoid calling `[^`]+` directly; use the gateway\\./"),
        )
        assert.isTrue(scaffolding.includes('message: "Avoid calling `foo()` inside render loops."'))
        const generatedRegex = /Avoid calling `[^`]+` directly; use the gateway\./
        assert.isTrue(generatedRegex.test(unmatchedPluginDiagA.diagnostic.message))
        assert.isTrue(generatedRegex.test(unmatchedPluginDiagB.diagnostic.message))
        assert.isFalse(generatedRegex.test(collidingPluginDiag.diagnostic.message))
        assert.isTrue(scaffolding.includes('id: "repo/avoid-calling-foo"'))
        assert.isTrue(scaffolding.includes('id: "repo/avoid-calling-foo-2"'))

        // --max-chars budget packs complete packets with balanced code fences, header-only fallback, and hard clip
        const countFenceLines = (mdText: string): number =>
          mdText.split("\n").filter((line) => line.trim().startsWith("```")).length

        const fullMd = formatter.formatAgentMarkdown(report)
        const tightBudget = Math.max(400, Math.floor(fullMd.length * 0.7))
        const budgetedMd = formatter.formatAgentMarkdown(report, undefined, {
          maxChars: tightBudget,
        })
        assert.isTrue(budgetedMd.length <= tightBudget)
        assert.isTrue(budgetedMd.includes("--max-chars"))
        assert.strictEqual(countFenceLines(budgetedMd) % 2, 0)

        // Header-only fallback when budget fits the header but not packet #1
        const headerOnlyBudget = 950
        const headerOnlyMd = formatter.formatAgentMarkdown(report, undefined, {
          maxChars: headerOnlyBudget,
        })
        assert.isTrue(headerOnlyMd.length <= headerOnlyBudget)
        assert.isTrue(headerOnlyMd.includes("--max-chars"))
        assert.strictEqual(countFenceLines(headerOnlyMd) % 2, 0)

        // Ultra-small budget triggers hard clip and strictly stays within budget
        const tinyBudget = 120
        const tinyMd = formatter.formatAgentMarkdown(report, undefined, {
          maxChars: tinyBudget,
        })
        assert.isTrue(tinyMd.length <= tinyBudget)

        // Hook mode honors maxChars budget
        const hookBudgeted = formatter.formatClaudeHook(report, undefined, {
          maxChars: tightBudget,
        })
        const hookBudgetedPayload = yield* decodeClaudeHook(hookBudgeted)
        assert.strictEqual(hookBudgetedPayload.decision, "block")
        assert.isTrue(hookBudgetedPayload.reason.includes("--max-chars"))

        // Plain leaderboard has zero ANSI escapes; color: true adds ANSI styling
        const plainBoard = formatter.formatLeaderboard(report)
        const coloredBoard = formatter.formatLeaderboard(report, undefined, { color: true })
        assert.isFalse(plainBoard.includes("\x1b["))
        assert.isTrue(coloredBoard.includes("\x1b["))
      }).pipe(Effect.provide(ReportFormatter.layer)),
  )

  it.effect(
    "accumulates graph evidence onto packets, preserves it through filtering, and renders it in Markdown",
    () =>
      Effect.gen(function* () {
        const symbol = (name: string, filePath: string, startLine: number) =>
          new SymbolRef({
            id: `fn:${name}`,
            name,
            qualifiedName: name,
            kind: "function",
            filePath,
            startLine,
            endLine: startLine + 5,
            signature: null,
            isExported: true,
          })
        const hydrated = (
          filePath: string,
          line: number,
          handlerId: string,
          context: SymbolContext,
        ) =>
          new HydratedDiagnostic({
            diagnostic: new LintDiagnostic({
              filePath,
              absolutePath: `/repo/${filePath}`,
              line,
              column: 1,
              endLine: line,
              endColumn: 5,
              ruleId: handlerId,
              category: handlerId,
              severity: "error",
              message: `Violation of ${handlerId}`,
              sourceLine: null,
              linter: "biome",
              help: null,
            }),
            handlerId,
            matchedHandler: true,
            ruleWeight: 1,
            context,
            referenceKeys: [],
            sourceSnippet: null,
            remediationHint: null,
            checklist: [],
          })
        const caller = (symbolName: string, confidence?: "exact" | "inferred" | "heuristic") =>
          new CallerEdge({
            symbolName,
            kind: "function",
            filePath: `src/${symbolName}.ts`,
            startLine: 1,
            callLines: [2],
            relationships: ["calls"],
            confidence,
          })
        const transitive = new TransitiveCallerEdge({
          symbolName: "syncBilling",
          kind: "function",
          filePath: "src/routes/billing.ts",
          startLine: 18,
          viaSymbol: "handleBilling",
          relationships: ["calls"],
        })
        const unlinked = new UnlinkedReference({
          referenceName: "target.parse",
          referenceKind: "calls",
          filePath: "src/dynamic.ts",
          line: 2,
        })
        const why = new RationaleNote({
          kind: "rationale",
          tag: "WHY",
          text: "upstream sends strings",
          line: 2,
          scope: "symbol",
        })
        const adr = new RationaleNote({
          kind: "doc-ref",
          tag: "ADR-0014",
          text: "See ADR-0014",
          line: 1,
          scope: "file",
        })
        const cycle = new ImportCycle({ files: ["src/parse.ts", "src/route.ts"] })
        const cycleThree = new ImportCycle({
          files: ["src/parse.ts", "src/a.ts", "src/b.ts"],
        })

        const parseContext = (rationaleNotes: ReadonlyArray<RationaleNote>) =>
          new SymbolContext({
            enclosingSymbol: symbol("parse", "src/parse.ts", 3),
            callers: [caller("exactCaller", "exact"), caller("guessCaller", "inferred")],
            totalProdCallers: 3,
            callees: [],
            nearbyTypes: [],
            transitiveCallers: [transitive],
            totalTransitiveProdCallers: 2,
            unlinkedCallSites: [unlinked],
            totalUnlinkedCallSites: 3,
            rationaleNotes: [...rationaleNotes],
            importCycles: [cycle, cycleThree],
          })

        const report = buildSplintReport({
          targetDir: "/repo",
          configSource: null,
          indexSummary: new IndexSummary({
            action: "mock",
            fileCount: 3,
            nodeCount: 9,
            edgeCount: 9,
          }),
          hydratedDiagnostics: [
            hydrated("src/parse.ts", 4, "rule/a", parseContext([why])),
            hydrated("src/parse.ts", 5, "rule/b", parseContext([why, adr])),
            hydrated(
              "src/lonely.ts",
              2,
              "rule/a",
              new SymbolContext({
                enclosingSymbol: symbol("lonely", "src/lonely.ts", 1),
                callers: [caller("heuristicCaller", "heuristic")],
                callees: [],
                nearbyTypes: [],
              }),
            ),
            hydrated(
              "src/orphan.ts",
              2,
              "rule/a",
              new SymbolContext({
                enclosingSymbol: symbol("orphan", "src/orphan.ts", 1),
                callers: [],
                callees: [],
                nearbyTypes: [],
                unlinkedCallSites: [unlinked],
                totalUnlinkedCallSites: 1,
              }),
            ),
          ],
          ruleGuide: [],
          sharedEvidence: new SharedEvidence({
            symbols: [],
            moduleExports: [],
            exampleImporters: [],
            unresolvedReferences: [],
          }),
        })

        const parsePacket = report.packets.find((p) => p.symbolName === "parse")
        assert.isDefined(parsePacket)
        assert.strictEqual(parsePacket.transitiveCallers?.length, 1)
        assert.strictEqual(parsePacket.transitiveCallerCount, 2)
        assert.strictEqual(parsePacket.unlinkedCallSites?.length, 1)
        assert.strictEqual(parsePacket.unlinkedCallSiteCount, 3)
        assert.deepStrictEqual(
          parsePacket.rationaleNotes?.map((n) => n.tag),
          ["WHY", "ADR-0014"],
        )
        assert.strictEqual(parsePacket.importCycles?.length, 2)
        // 2-hop callers do not change the 1-hop score: round(2.0 weighted × 4 callerFactor).
        assert.strictEqual(parsePacket.blastRadiusScore, 8)

        const filtered = filterSplintReport(report, { rule: "rule/b" })
        const filteredParse = filtered.packets[0]
        assert.strictEqual(filteredParse?.symbolName, "parse")
        assert.strictEqual(filteredParse?.transitiveCallerCount, 2)
        assert.strictEqual(filteredParse?.unlinkedCallSites?.length, 1)
        assert.strictEqual(filteredParse?.rationaleNotes?.length, 2)
        assert.strictEqual(filteredParse?.importCycles?.length, 2)

        const formatter = yield* ReportFormatter
        const md = formatter.formatAgentMarkdown(report)
        assert.isTrue(md.includes("| 3 (+2 2-hop) |"))
        assert.isTrue(md.includes("| 1 |"))
        const diagnosticsIdx = md.indexOf("### Diagnostics")
        const rationaleIdx = md.indexOf("### Design Rationale & References")
        const cyclesIdx = md.indexOf("### Circular Imports")
        const sourceOrCallersIdx = md.indexOf("### 1-Hop Production Callers")
        assert.isTrue(diagnosticsIdx < rationaleIdx && rationaleIdx < cyclesIdx)
        assert.isTrue(cyclesIdx < sourceOrCallersIdx)
        assert.isTrue(md.includes("- [WHY] upstream sends strings (L2, symbol)"))
        assert.isTrue(md.includes("- [ADR-0014] See ADR-0014 (L1, file)"))
        assert.isTrue(md.includes("- `src/parse.ts` -> `src/route.ts` -> `src/parse.ts`"))
        assert.isTrue(
          md.includes("- Mutual import cycle (3 files): `src/parse.ts`, `src/a.ts`, `src/b.ts`"),
        )
        assert.isTrue(md.includes("in `src/exactCaller.ts:1` (calls at L2)\n"))
        assert.isTrue(md.includes("in `src/guessCaller.ts:1` (calls at L2) [inferred]"))
        assert.isTrue(md.includes("in `src/heuristicCaller.ts:1` (calls at L2) [heuristic]"))
        assert.isTrue(md.includes("- *2-hop transitive callers (2):*"))
        assert.isTrue(
          md.includes(
            "  - `syncBilling` (function) in `src/routes/billing.ts:18` (via `handleBilling`)",
          ),
        )
        assert.isTrue(
          md.includes(
            "- *Potential dynamic/unlinked call sites (3 unlinked reference(s) named `parse` — verify before changing signature):*",
          ),
        )
        assert.isTrue(md.includes("  - `target.parse` in `src/dynamic.ts:2`"))
        assert.isTrue(md.includes("### Indirect & Unlinked Callers"))
        assert.isTrue(md.includes("named `orphan`"))

        const leaderboard = formatter.formatLeaderboard(report)
        assert.isTrue(leaderboard.includes("3 (+2 2-hop)"))
        assert.isFalse(leaderboard.includes("1 (+"))

        const decoded = yield* decodeReportJson(formatter.formatJson(report))
        const decodedParse = decoded.packets.find((p) => p.symbolName === "parse")
        assert.strictEqual(decodedParse?.transitiveCallers?.[0]?.viaSymbol, "handleBilling")
        assert.strictEqual(decodedParse?.callers[1]?.confidence, "inferred")
        assert.strictEqual(decodedParse?.importCycles?.[0]?.files.length, 2)
      }).pipe(Effect.provide(ReportFormatter.layer)),
  )

  it.effect(
    "keeps test file importers separate from totalFileImporters when includeTests is enabled",
    () =>
      Effect.gen(function* () {
        const barrelDiag = new HydratedDiagnostic({
          diagnostic: new LintDiagnostic({
            linter: "biome",
            filePath: "src/index.ts",
            absolutePath: "/repo/src/index.ts",
            line: 1,
            column: 1,
            endLine: 1,
            endColumn: 20,
            ruleId: "lint/performance/noBarrelFile",
            category: "lint/performance/noBarrelFile",
            severity: "error",
            message: "Avoid barrel files.",
            sourceLine: 'export { x } from "./x.js"',
            help: null,
          }),
          handlerId: "arch/no-barrel-file",
          matchedHandler: true,
          ruleWeight: 2,
          context: new SymbolContext({
            enclosingSymbol: null,
            callers: [],
            callees: [],
            nearbyTypes: [],
            fileImporters: [
              new FileImporterEdge({
                filePath: "src/consumer.ts",
                importLine: 1,
                importStatement: 'import { x } from "./index.js"',
              }),
              new FileImporterEdge({
                filePath: "tests/index.test.ts",
                importLine: 1,
                importStatement: 'import { x } from "../src/index.js"',
              }),
            ],
            totalFileImporters: 1,
            totalTestFileImporters: 1,
          }),
          referenceKeys: [],
          sourceSnippet: '> 1 | export { x } from "./x.js"',
          remediationHint: "Import directly.",
          checklist: [],
        })

        const report = buildSplintReport({
          targetDir: "/repo",
          configSource: null,
          indexSummary: new IndexSummary({
            action: "mock",
            fileCount: 3,
            nodeCount: 3,
            edgeCount: 2,
          }),
          hydratedDiagnostics: [barrelDiag],
          ruleGuide: [],
          sharedEvidence: new SharedEvidence({
            symbols: [],
            moduleExports: [],
            exampleImporters: [],
            unresolvedReferences: [],
          }),
        })

        const packet = report.packets[0]
        assert.strictEqual(packet?.totalFileImporters, 1)
        assert.strictEqual(packet?.totalTestFileImporters, 1)
        assert.strictEqual(packet?.fileImporters?.length, 2)

        const formatter = yield* ReportFormatter
        const md = formatter.formatAgentMarkdown(report)
        assert.isTrue(md.includes("### File Importers (1 (+1 test file))"))
        assert.isFalse(md.includes("Showing "))
      }).pipe(Effect.provide(ReportFormatter.layer)),
  )
})
