import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem, Layer, Path } from "effect"
import {
  CallerEdge,
  ImportCycle,
  LintDiagnostic,
  locationKey,
  RationaleNote,
  ResolvedSymbolEvidence,
  SharedEvidence,
  SymbolContext,
  SymbolRef,
  symbolRefKey,
  TransitiveCallerEdge,
  UnlinkedReference,
} from "../src/domain.js"
import { defineConfig, defineHandler, type EvidenceRequest, evidence } from "../src/handlers.js"
import { analyzeRepository, buildBatchRequest, enrichFromLinterJson } from "../src/pipeline.js"
import { parseBiomeReportJson } from "../src/services/BiomeService.js"
import { MockCodeGraphLayer } from "../src/services/CodeGraphService.js"
import { GitDiffService } from "../src/services/GitDiffService.js"
import { LinterService } from "../src/services/LinterService.js"

describe("v2 enrichment pipeline with MockCodeGraphLayer", () => {
  it.effect(
    "batches custom handler evidence, skips null plans, and supports --diff ratchet mode",
    () =>
      Effect.gen(function* () {
        const diagnostics = [
          new LintDiagnostic({
            filePath: "src/turn.ts",
            absolutePath: "/virtual/src/turn.ts",
            line: 12,
            column: 5,
            endLine: 12,
            endColumn: 25,
            ruleId: "lint/nursery/noUnsafeTypeAssertion",
            category: "lint/nursery/noUnsafeTypeAssertion",
            severity: "error",
            message: "Avoid unsafe type assertions.",
            sourceLine: "return x as Loaded",
            linter: "biome",
            help: null,
          }),
          new LintDiagnostic({
            filePath: "src/turn.ts",
            absolutePath: "/virtual/src/turn.ts",
            line: 80,
            column: 5,
            endLine: 80,
            endColumn: 25,
            ruleId: "lint/nursery/noUnsafeTypeAssertion",
            category: "lint/nursery/noUnsafeTypeAssertion",
            severity: "error",
            message: "Avoid unsafe type assertions.",
            sourceLine: "return old as Legacy",
            linter: "biome",
            help: null,
          }),
          new LintDiagnostic({
            filePath: "src/untrusted.ts",
            absolutePath: "/virtual/src/untrusted.ts",
            line: 5,
            column: 5,
            endLine: 5,
            endColumn: 20,
            ruleId: "plugin",
            category: "plugin",
            severity: "error",
            message: "A `typeof` check narrows a representation.",
            sourceLine: "typeof cause === 'object'",
            linter: "biome",
            help: null,
          }),
        ]

        const touchedSym = new SymbolContext({
          enclosingSymbol: new SymbolRef({
            id: "fn:lookup",
            name: "lookup",
            qualifiedName: "lookup",
            kind: "function",
            filePath: "src/turn.ts",
            startLine: 10,
            endLine: 20,
            signature: "(kind: Kind): Loaded",
          }),
          callers: [
            new CallerEdge({
              symbolName: "loadAgent",
              kind: "function",
              filePath: "src/agent.ts",
              startLine: 1,
              callLines: [4],
              relationships: ["calls"],
            }),
          ],
          callees: [],
          nearbyTypes: [],
        })

        const untouchedSym = new SymbolContext({
          enclosingSymbol: new SymbolRef({
            id: "fn:legacy",
            name: "legacyHelper",
            qualifiedName: "legacyHelper",
            kind: "function",
            filePath: "src/turn.ts",
            startLine: 75,
            endLine: 90,
            signature: "(): Legacy",
          }),
          callers: [],
          callees: [],
          nearbyTypes: [],
        })

        const refKey = symbolRefKey("src/registry.ts", "validateDefinition")

        const TestLayer = Layer.mergeAll(
          LinterService.layerMock(diagnostics),
          MockCodeGraphLayer({
            contextsByLocation: new Map([
              [locationKey("src/turn.ts", 12), touchedSym],
              [locationKey("src/turn.ts", 80), untouchedSym],
            ]),
            sharedEvidence: new SharedEvidence({
              symbols: [
                new ResolvedSymbolEvidence({
                  refKey,
                  filePath: "src/registry.ts",
                  symbolName: "validateDefinition",
                  kind: "function",
                  startLine: 1,
                  endLine: 5,
                  signature: "(def: unknown): Definition",
                  docstring: null,
                  source: "export function validateDefinition(def: unknown): Definition { ... }",
                }),
              ],
              moduleExports: [],
              exampleImporters: [],
              unresolvedReferences: [],
            }),
          }),
          GitDiffService.layerMock({
            changedFiles: ["src/turn.ts"],
            changedLinesByFile: new Map([["src/turn.ts", [{ startLine: 15, endLine: 16 }]]]),
          }),
        ).pipe(Layer.provideMerge(NodeServices.layer))

        const config = defineConfig({
          handlers: [
            defineHandler({
              id: "exempt-untrusted",
              match: { category: "plugin", message: "`typeof`" },
              include: ["src/untrusted.ts"],
              plan: () => null,
            }),
            defineHandler({
              id: "registry/unsafe-cast",
              match: "lint/nursery/noUnsafeTypeAssertion",
              weight: 3,
              plan: () => ({
                intent: "Validate registry exports instead of casting.",
                evidence: [
                  evidence.enclosingSymbol(),
                  evidence.callers(),
                  evidence.symbol("src/registry.ts", "validateDefinition"),
                ],
              }),
            }),
          ],
        })

        const report = yield* analyzeRepository("/virtual", {
          splintConfigOverride: config,
          diff: true,
        }).pipe(Effect.provide(TestLayer))

        assert.strictEqual(report.skippedDiagnostics, 1)
        assert.strictEqual(report.diffFilteredDiagnostics, 1)
        assert.strictEqual(report.excludedDiagnostics, 0)
        assert.strictEqual(report.totalDiagnostics, 1)
        assert.strictEqual(report.packets[0]?.symbolName, "lookup")
        assert.strictEqual(report.sharedEvidence.symbols[0]?.symbolName, "validateDefinition")
      }),
  )

  it.effect(
    "merges batch limits with unlimited winning and honors includeSignatures and includeTests",
    () =>
      Effect.sync(() => {
        const diagA = new LintDiagnostic({
          filePath: "src/a.ts",
          absolutePath: "/virtual/src/a.ts",
          line: 10,
          column: 1,
          endLine: 10,
          endColumn: 10,
          ruleId: "rule/a",
          category: "lint/a",
          severity: "error",
          message: "Rule A",
          sourceLine: null,
          linter: "biome",
          help: null,
        })
        const diagB = new LintDiagnostic({
          filePath: "src/a.ts",
          absolutePath: "/virtual/src/a.ts",
          line: 10,
          column: 2,
          endLine: 10,
          endColumn: 12,
          ruleId: "rule/b",
          category: "lint/b",
          severity: "error",
          message: "Rule B",
          sourceLine: null,
          linter: "biome",
          help: null,
        })

        const built = buildBatchRequest([
          {
            diagnostic: diagA,
            matched: {
              handlerId: "h1",
              matched: true,
              weight: 1,
              plan: {
                evidence: [
                  evidence.callers({ limit: 2 }),
                  evidence.callees({ includeSignatures: false, limit: 3 }),
                  evidence.exampleImporters("./mod.js", { limit: 1 }),
                ],
              },
            },
          },
          {
            diagnostic: diagB,
            matched: {
              handlerId: "h2",
              matched: true,
              weight: 1,
              plan: {
                evidence: [
                  evidence.callers({ includeTests: true }),
                  evidence.callees({ includeSignatures: false, limit: 5 }),
                  evidence.exampleImporters("./mod.js"),
                ],
              },
            },
          },
        ])

        assert.strictEqual(built.handlerRequestsTestCallers, true)
        assert.strictEqual(built.batchRequest.locationPlans.length, 1)
        const plan = built.batchRequest.locationPlans[0]
        assert.isDefined(plan)
        assert.strictEqual(plan.callerLimit, undefined)
        assert.strictEqual(plan.wantCalleeSignatures, false)
        assert.strictEqual(plan.calleeLimit, 5)
        assert.strictEqual(built.batchRequest.exampleImporterRefs[0]?.limit, undefined)
      }),
  )

  it.effect("merges includeTransitive opt-outs and import cycle limits per location", () =>
    Effect.sync(() => {
      const diagAt = (line: number, column: number) =>
        new LintDiagnostic({
          filePath: "src/a.ts",
          absolutePath: "/virtual/src/a.ts",
          line,
          column,
          endLine: line,
          endColumn: column + 1,
          ruleId: "rule/a",
          category: "lint/a",
          severity: "error",
          message: "Rule A",
          sourceLine: null,
          linter: "biome",
          help: null,
        })
      const planned = (
        line: number,
        column: number,
        evidenceList: ReadonlyArray<EvidenceRequest>,
      ) => ({
        diagnostic: diagAt(line, column),
        matched: { handlerId: "h", matched: true, weight: 1, plan: { evidence: evidenceList } },
      })

      const built = buildBatchRequest([
        planned(1, 1, [evidence.callers({ includeTransitive: false })]),
        planned(1, 2, [evidence.callers({ includeTransitive: false }), evidence.importCycles()]),
        planned(2, 1, [evidence.callers({ includeTransitive: false })]),
        planned(2, 2, [evidence.callers(), evidence.importCycles({ limit: 5 })]),
        planned(3, 1, [evidence.enclosingSymbol()]),
      ])
      const [line1, line2, line3] = built.batchRequest.locationPlans
      assert.strictEqual(line1?.wantTransitiveCallers, false)
      assert.strictEqual(line1?.wantImportCycles, true)
      assert.strictEqual(line1?.importCycleLimit, 3)
      assert.strictEqual(line2?.wantTransitiveCallers, true)
      assert.strictEqual(line2?.importCycleLimit, 5)
      assert.strictEqual(line3?.wantCallers, false)
      assert.strictEqual(line3?.wantTransitiveCallers, false)
      assert.strictEqual(line3?.wantImportCycles, false)
      assert.strictEqual(line3?.importCycleLimit, undefined)
    }),
  )

  it.effect(
    "forwards 2-hop, unlinked, rationale, and cycle evidence from MockCodeGraphLayer onto packets",
    () =>
      Effect.gen(function* () {
        const diagnostic = new LintDiagnostic({
          filePath: "src/parse.ts",
          absolutePath: "/virtual/src/parse.ts",
          line: 4,
          column: 1,
          endLine: 4,
          endColumn: 10,
          ruleId: "lint/a",
          category: "lint/a",
          severity: "error",
          message: "Rule A",
          sourceLine: null,
          linter: "biome",
          help: null,
        })
        const context = new SymbolContext({
          enclosingSymbol: new SymbolRef({
            id: "fn:parse",
            name: "parse",
            qualifiedName: "parse",
            kind: "function",
            filePath: "src/parse.ts",
            startLine: 2,
            endLine: 8,
            signature: null,
          }),
          callers: [
            new CallerEdge({
              symbolName: "handle",
              kind: "function",
              filePath: "src/route.ts",
              startLine: 1,
              callLines: [3],
              relationships: ["calls"],
              confidence: "inferred",
            }),
          ],
          totalProdCallers: 1,
          callees: [],
          nearbyTypes: [],
          transitiveCallers: [
            new TransitiveCallerEdge({
              symbolName: "sync",
              kind: "function",
              filePath: "src/route.ts",
              startLine: 9,
              viaSymbol: "handle",
              relationships: ["calls"],
            }),
          ],
          totalTransitiveProdCallers: 4,
          unlinkedCallSites: [
            new UnlinkedReference({
              referenceName: "p.parse",
              referenceKind: "calls",
              filePath: "src/dyn.ts",
              line: 7,
            }),
          ],
          totalUnlinkedCallSites: 2,
          rationaleNotes: [
            new RationaleNote({
              kind: "rationale",
              tag: "WHY",
              text: "lenient parsing",
              line: 1,
              scope: "symbol",
            }),
          ],
          importCycles: [new ImportCycle({ files: ["src/parse.ts", "src/route.ts"] })],
        })

        const run = (evidenceList: ReadonlyArray<EvidenceRequest>) =>
          analyzeRepository("/virtual", {
            splintConfigOverride: defineConfig({
              handlers: [
                defineHandler({
                  id: "repo/a",
                  match: "lint/a",
                  plan: () => ({ intent: "a", evidence: evidenceList }),
                }),
              ],
            }),
          }).pipe(
            Effect.provide(
              Layer.mergeAll(
                LinterService.layerMock([diagnostic]),
                MockCodeGraphLayer({
                  contextsByLocation: new Map([[locationKey("src/parse.ts", 4), context]]),
                }),
                GitDiffService.layerMock({ changedFiles: [], changedLinesByFile: new Map() }),
              ).pipe(Layer.provideMerge(NodeServices.layer)),
            ),
          )

        const full = yield* run([evidence.callers(), evidence.importCycles()])
        const packet = full.packets[0]
        assert.isDefined(packet)
        assert.strictEqual(packet.callers[0]?.confidence, "inferred")
        assert.deepStrictEqual(
          packet.transitiveCallers?.map((c) => c.symbolName),
          ["sync"],
        )
        assert.strictEqual(packet.transitiveCallerCount, 4)
        assert.deepStrictEqual(
          packet.unlinkedCallSites?.map((r) => r.referenceName),
          ["p.parse"],
        )
        assert.strictEqual(packet.unlinkedCallSiteCount, 2)
        assert.deepStrictEqual(
          packet.rationaleNotes?.map((n) => n.tag),
          ["WHY"],
        )
        assert.deepStrictEqual(packet.importCycles?.[0]?.files, ["src/parse.ts", "src/route.ts"])
        // The 1-hop blast-radius formula ignores 2-hop callers.
        assert.strictEqual(packet.blastRadiusScore, 2)

        const lean = yield* run([evidence.callers({ includeTransitive: false })])
        const leanPacket = lean.packets[0]
        assert.isDefined(leanPacket)
        assert.strictEqual(leanPacket.transitiveCallers, undefined)
        assert.strictEqual(leanPacket.transitiveCallerCount, undefined)
        assert.strictEqual(leanPacket.importCycles, undefined)
        assert.strictEqual(leanPacket.unlinkedCallSites?.length, 1)
      }),
  )

  it.effect("preserves exact totalProdCallers in blastRadiusScore when callers are truncated", () =>
    Effect.gen(function* () {
      const diag = new LintDiagnostic({
        filePath: "src/core.ts",
        absolutePath: "/virtual/src/core.ts",
        line: 5,
        column: 1,
        endLine: 5,
        endColumn: 15,
        ruleId: "lint/suspicious/noExplicitAny",
        category: "lint/suspicious/noExplicitAny",
        severity: "error",
        message: "Unexpected any",
        sourceLine: null,
        linter: "biome",
        help: null,
      })

      const ctx = new SymbolContext({
        enclosingSymbol: new SymbolRef({
          id: "fn:core",
          name: "coreFn",
          qualifiedName: "coreFn",
          kind: "function",
          filePath: "src/core.ts",
          startLine: 1,
          endLine: 10,
          signature: "(): void",
        }),
        callers: [
          new CallerEdge({
            symbolName: "callerOne",
            kind: "function",
            filePath: "src/one.ts",
            startLine: 1,
            callLines: [2],
            relationships: ["calls"],
          }),
        ],
        totalProdCallers: 5,
        totalTestCallers: 2,
        callees: [],
        nearbyTypes: [],
      })

      const TestLayer = Layer.mergeAll(
        LinterService.layerMock([diag]),
        MockCodeGraphLayer({
          contextsByLocation: new Map([[locationKey("src/core.ts", 5), ctx]]),
        }),
        GitDiffService.layerMock({
          changedFiles: [],
          changedLinesByFile: new Map(),
        }),
      ).pipe(Layer.provideMerge(NodeServices.layer))

      const report = yield* analyzeRepository("/virtual", {
        splintConfigOverride: defineConfig({
          handlers: [
            defineHandler({
              id: "core/any",
              match: "lint/suspicious/noExplicitAny",
              weight: 2,
              plan: () => ({
                evidence: [evidence.enclosingSymbol(), evidence.callers({ limit: 1 })],
              }),
            }),
          ],
        }),
      }).pipe(Effect.provide(TestLayer))

      const packet = report.packets[0]
      assert.isDefined(packet)
      assert.strictEqual(packet.callers.length, 1)
      assert.strictEqual(packet.inboundCallerCount, 5)
      // weight 2 * (5 prod callers + 1) * 1.0 = 12
      assert.strictEqual(packet.blastRadiusScore, 12)
    }),
  )

  it.effect(
    "resolves relative Biome JSON paths against inputBaseDir for workspace-root piping",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "splint-enrich-base-" })
          const pkgDir = path.join(rootDir, "packages", "a")
          const srcDir = path.join(pkgDir, "src")
          yield* fs.makeDirectory(srcDir, { recursive: true })
          yield* fs.writeFileString(path.join(srcDir, "foo.ts"), "export const x = 1\n")

          const rawJson = JSON.stringify({
            diagnostics: [
              {
                severity: "error",
                category: "lint/suspicious/noExplicitAny",
                message: "Unexpected any",
                location: {
                  path: "packages/a/src/foo.ts",
                  start: { line: 1, column: 1 },
                  end: { line: 1, column: 10 },
                },
              },
            ],
          })

          const diagnostics = yield* parseBiomeReportJson(rawJson, pkgDir, {
            inputBaseDir: rootDir,
          })

          assert.strictEqual(diagnostics.length, 1)
          assert.strictEqual(diagnostics[0]?.filePath, "src/foo.ts")
          assert.strictEqual(diagnostics[0]?.absolutePath, path.join(srcDir, "foo.ts"))
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect(
    "enriches piped Biome JSON via enrichFromLinterJson and short-circuits empty input",
    () =>
      Effect.gen(function* () {
        const TestLayer = Layer.mergeAll(
          LinterService.layerMock([], ["biome"]),
          MockCodeGraphLayer({ contextsByLocation: new Map() }),
        ).pipe(Layer.provideMerge(NodeServices.layer))

        const report = yield* enrichFromLinterJson("/virtual", '{"diagnostics":[]}', {
          format: "biome",
          splintConfigOverride: defineConfig({}),
        }).pipe(Effect.provide(TestLayer))

        assert.strictEqual(report.indexSummary.action, "skipped")
        assert.strictEqual(report.totalDiagnostics, 0)
        assert.deepStrictEqual(report.linters, ["biome"])
      }),
  )

  it.effect("enriches piped Oxlint JSON via enrichFromLinterJson with auto-detection", () =>
    Effect.gen(function* () {
      const oxlintDiag = new LintDiagnostic({
        filePath: "src/parser.ts",
        absolutePath: "/virtual/src/parser.ts",
        line: 5,
        column: 10,
        endLine: 5,
        endColumn: 20,
        ruleId: "typescript/no-unsafe-return",
        category: "typescript/no-unsafe-return",
        severity: "error",
        message: "Unsafe return of an `any` typed value.",
        sourceLine: null,
        linter: "oxlint",
        help: "Validate the return value before returning.",
      })

      const ctx = new SymbolContext({
        enclosingSymbol: new SymbolRef({
          id: "fn:parse",
          name: "parsePayload",
          qualifiedName: "parsePayload",
          kind: "function",
          filePath: "src/parser.ts",
          startLine: 1,
          endLine: 10,
          signature: "(raw: string): Payload",
        }),
        callers: [],
        callees: [],
        nearbyTypes: [],
      })

      const TestLayer = Layer.mergeAll(
        LinterService.layerMock([oxlintDiag], ["oxlint"]),
        MockCodeGraphLayer({
          contextsByLocation: new Map([[locationKey("src/parser.ts", 5), ctx]]),
        }),
      ).pipe(Layer.provideMerge(NodeServices.layer))

      const report = yield* enrichFromLinterJson("/virtual", '{"diagnostics":[]}', {
        splintConfigOverride: defineConfig({}),
      }).pipe(Effect.provide(TestLayer))

      assert.deepStrictEqual(report.linters, ["oxlint"])
      assert.strictEqual(report.totalDiagnostics, 1)
      assert.strictEqual(report.packets[0]?.symbolName, "parsePayload")
    }),
  )

  it.effect(
    "enables presets.all() when defineConfig({}) omits presets and honors presets: [] opt-out",
    () =>
      Effect.gen(function* () {
        const reactDiag = new LintDiagnostic({
          filePath: "src/Card.tsx",
          absolutePath: "/virtual/src/Card.tsx",
          line: 8,
          column: 5,
          endLine: 8,
          endColumn: 25,
          ruleId: "react/set-state-in-effect",
          category: "react/set-state-in-effect",
          severity: "error",
          message: "Avoid calling setState synchronously within an effect.",
          sourceLine: null,
          linter: "oxlint",
          help: null,
        })

        const TestLayer = Layer.mergeAll(
          LinterService.layerMock([reactDiag], ["oxlint"]),
          MockCodeGraphLayer({ contextsByLocation: new Map() }),
          GitDiffService.layerMock({ changedFiles: [], changedLinesByFile: new Map() }),
        ).pipe(Layer.provideMerge(NodeServices.layer))

        const defaultReport = yield* analyzeRepository("/virtual", {
          splintConfigOverride: defineConfig({}),
        }).pipe(Effect.provide(TestLayer))
        assert.strictEqual(defaultReport.packets[0]?.rules[0], "react/set-state-in-effect")
        assert.strictEqual(defaultReport.packets[0]?.diagnostics[0]?.matchedHandler, true)

        const optedOutReport = yield* analyzeRepository("/virtual", {
          splintConfigOverride: defineConfig({ presets: [] }),
        }).pipe(Effect.provide(TestLayer))
        assert.strictEqual(optedOutReport.packets[0]?.diagnostics[0]?.matchedHandler, false)
      }),
  )
})
