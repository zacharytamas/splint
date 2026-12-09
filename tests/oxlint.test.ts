import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem, Layer, Path } from "effect"
import { loadSplintConfig } from "../src/configLoader.js"
import {
  HydratedDiagnostic,
  IndexSummary,
  LintDiagnostic,
  SharedEvidence,
  SymbolContext,
  SymbolRef,
} from "../src/domain.js"
import {
  type DiagnosticInput,
  defineHandler,
  evidence,
  planDiagnostic,
  resolveHandlers,
} from "../src/handlers.js"
import { analyzeRepository } from "../src/pipeline.js"
import { presets } from "../src/presets/antiSlop.js"
import { buildSplintReport, filterSplintReport } from "../src/scoring.js"
import { BiomeService } from "../src/services/BiomeService.js"
import { MockCodeGraphLayer } from "../src/services/CodeGraphService.js"
import { GitDiffService } from "../src/services/GitDiffService.js"
import {
  detectConfiguredLinters,
  detectJsonLinterFormat,
  LinterService,
  type LinterTargetConfig,
  parseLinterOption,
  resolveLinterTargets,
} from "../src/services/LinterService.js"
import {
  normalizeOxlintRuleCode,
  OxlintService,
  parseOxlintReportJson,
} from "../src/services/OxlintService.js"
import { ReportFormatter } from "../src/services/ReportFormatter.js"

const oxlintDiagInput = (overrides?: Partial<DiagnosticInput>): DiagnosticInput => ({
  filePath: "src/service.ts",
  absolutePath: "/repo/src/service.ts",
  line: 12,
  column: 4,
  endLine: 12,
  endColumn: 20,
  category: "typescript/no-explicit-any",
  severity: "error",
  message: "Unexpected any. Specify a different type.",
  sourceLine: "export function handle(x: any) {}",
  linter: "oxlint",
  help: "Use `unknown` or a concrete type instead.",
  ...overrides,
})

describe("Oxlint support and multi-linter orchestration", () => {
  it.effect("normalizes both Oxlint 1.x and 0.x plugin(rule) codes", () =>
    Effect.sync(() => {
      assert.strictEqual(
        normalizeOxlintRuleCode("typescript(no-explicit-any)"),
        "typescript/no-explicit-any",
      )
      assert.strictEqual(
        normalizeOxlintRuleCode("typescript-eslint(no-explicit-any)"),
        "typescript/no-explicit-any",
      )
      assert.strictEqual(normalizeOxlintRuleCode("eslint(no-console)"), "eslint/no-console")
      assert.strictEqual(normalizeOxlintRuleCode("unicorn(no-null)"), "unicorn/no-null")
      assert.strictEqual(
        normalizeOxlintRuleCode("eslint-plugin-unicorn(no-null)"),
        "unicorn/no-null",
      )
      assert.strictEqual(
        normalizeOxlintRuleCode("eslint-plugin-import(no-cycle)"),
        "import/no-cycle",
      )
      assert.strictEqual(normalizeOxlintRuleCode("my-plugin(custom-rule)"), "my-plugin/custom-rule")
      assert.strictEqual(normalizeOxlintRuleCode(null), "")
      assert.strictEqual(normalizeOxlintRuleCode(undefined), "")
    }),
  )

  it.effect(
    "parses verbatim Oxlint 1.x JSON output, computes multiline end spans, uses note fallback, and skips code-less parse errors",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "splint-oxlint-parse-" })
          const pkgDir = path.join(rootDir, "packages", "web")
          const srcDir = path.join(pkgDir, "src")
          yield* fs.makeDirectory(srcDir, { recursive: true })
          const sourceText = [
            "export function bad(x: any, y: {}): string {",
            "  const z: string | null = null",
            "  return z!",
            "}",
          ].join("\n")
          const fileAbs = path.join(srcDir, "api.ts")
          yield* fs.writeFileString(fileAbs, sourceText)

          // Adapted verbatim from `oxlint 1.96.0 --format=json` output, plus a code-less syntax error
          // and a multi-line span across lines 1-2.
          const rawJson = JSON.stringify({
            diagnostics: [
              {
                message: "Unexpected `any`. Specify a different type.",
                code: "typescript(no-explicit-any)",
                severity: "error",
                url: "https://oxc.rs/docs/guide/usage/linter/rules/typescript/no-explicit-any.html",
                help: "Use `unknown` instead, this will force you to explicitly, and safely, assert the type is correct.",
                filename: "packages/web/src/api.ts",
                labels: [{ span: { offset: 23, length: 3, line: 1, column: 24 } }],
              },
              {
                message: "Forbidden non-null assertion.",
                code: "typescript(no-non-null-assertion)",
                severity: "error",
                url: "https://oxc.rs/docs/guide/usage/linter/rules/typescript/no-non-null-assertion.html",
                note: "The non-null assertion operator (`!`) removes `null` and `undefined` from the type.",
                filename: "packages/web/src/api.ts",
                labels: [{ span: { offset: 86, length: 2, line: 3, column: 10 } }],
              },
              {
                message: "Multiline expression span test.",
                code: "eslint(no-unused-vars)",
                severity: "warning",
                filename: "packages/web/src/api.ts",
                labels: [{ span: { offset: 20, length: 32, line: 1, column: 21 } }],
              },
              {
                message: "Unexpected token",
                severity: "error",
                filename: "packages/web/src/api.ts",
                labels: [{ span: { offset: 0, length: 0, line: 1, column: 1 } }],
              },
            ],
            number_of_files: 1,
            number_of_rules: 100,
            threads_count: 24,
            start_time: 0.00462625,
          })

          const diagnostics = yield* parseOxlintReportJson(rawJson, pkgDir, {
            inputBaseDir: rootDir,
          })

          // Code-less syntax error was filtered out symmetrically with BiomeService
          assert.strictEqual(diagnostics.length, 3)

          const anyDiag = diagnostics[0]
          const nonNullDiag = diagnostics[1]
          const multiLineDiag = diagnostics[2]
          assert.isDefined(anyDiag)
          assert.isDefined(nonNullDiag)
          assert.isDefined(multiLineDiag)

          assert.strictEqual(anyDiag.filePath, "src/api.ts")
          assert.strictEqual(anyDiag.absolutePath, fileAbs)
          assert.strictEqual(anyDiag.category, "typescript/no-explicit-any")
          assert.strictEqual(anyDiag.line, 1)
          assert.strictEqual(anyDiag.column, 24)
          assert.strictEqual(anyDiag.endLine, 1)
          assert.strictEqual(anyDiag.endColumn, 27)
          assert.strictEqual(anyDiag.linter, "oxlint")
          assert.isTrue(anyDiag.help?.includes("Use `unknown` instead") === true)

          assert.strictEqual(nonNullDiag.category, "typescript/no-non-null-assertion")
          assert.isTrue(nonNullDiag.help?.includes("non-null assertion operator") === true)

          assert.strictEqual(multiLineDiag.line, 1)
          assert.strictEqual(multiLineDiag.endLine, 2)

          // UTF-8 byte-based endColumn matches Oxlint's byte-based start column on multibyte text (`café`)
          const unicodeText = 'const label = "café"\nconst next = "café"'
          const unicodeFile = path.join(srcDir, "unicode.ts")
          yield* fs.writeFileString(unicodeFile, unicodeText)
          const cafeOffset = Buffer.byteLength('const label = "', "utf8")
          const cafeByteLen = Buffer.byteLength("café", "utf8") // 5 bytes, 4 UTF-16 code units
          const multiSpanLen = Buffer.byteLength('café"\nconst next = "café', "utf8")
          const unicodeJson = JSON.stringify({
            diagnostics: [
              {
                message: "Single-line multibyte span",
                code: "eslint(no-unused-vars)",
                severity: "warning",
                filename: "packages/web/src/unicode.ts",
                labels: [
                  {
                    span: {
                      offset: cafeOffset,
                      length: cafeByteLen,
                      line: 1,
                      column: cafeOffset + 1,
                    },
                  },
                ],
              },
              {
                message: "Multiline multibyte span",
                code: "eslint(no-unused-vars)",
                severity: "warning",
                filename: "packages/web/src/unicode.ts",
                labels: [
                  {
                    span: {
                      offset: cafeOffset,
                      length: multiSpanLen,
                      line: 1,
                      column: cafeOffset + 1,
                    },
                  },
                ],
              },
            ],
            number_of_files: 1,
          })
          const unicodeDiags = yield* parseOxlintReportJson(unicodeJson, pkgDir, {
            inputBaseDir: rootDir,
          })
          assert.strictEqual(unicodeDiags[0]?.endLine, 1)
          assert.strictEqual(unicodeDiags[0]?.endColumn, cafeOffset + 1 + cafeByteLen)
          assert.strictEqual(unicodeDiags[1]?.endLine, 2)
          assert.strictEqual(
            unicodeDiags[1]?.endColumn,
            Buffer.byteLength('const next = "café', "utf8") + 1,
          )
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect("auto-detects Biome vs Oxlint JSON formats in a single Schema pass", () =>
    Effect.gen(function* () {
      const biomeJson = JSON.stringify({
        diagnostics: [
          {
            severity: "error",
            category: "lint/suspicious/noExplicitAny",
            message: "Unexpected any.",
            location: { path: "src/a.ts", start: { line: 1, column: 1 } },
          },
        ],
      })
      const oxlintJson = JSON.stringify({
        diagnostics: [
          {
            severity: "error",
            code: "typescript(no-explicit-any)",
            message: "Unexpected any.",
            filename: "src/a.ts",
            labels: [{ span: { line: 1, column: 1, length: 3 } }],
          },
        ],
      })
      const emptyOxlintJson = JSON.stringify({
        diagnostics: [],
        number_of_files: 3,
      })

      assert.strictEqual(yield* detectJsonLinterFormat(biomeJson), "biome")
      assert.strictEqual(yield* detectJsonLinterFormat(oxlintJson), "oxlint")
      assert.strictEqual(yield* detectJsonLinterFormat(emptyOxlintJson), "oxlint")
      assert.strictEqual(yield* detectJsonLinterFormat('{"diagnostics":[]}'), null)
      assert.strictEqual(yield* detectJsonLinterFormat(""), null)

      // Malformed Oxlint report (missing filename) must NOT silently fall through as an empty Biome report
      const malformedOxlintJson = JSON.stringify({
        diagnostics: [
          {
            message: "Unexpected any.",
            code: "typescript(no-explicit-any)",
            severity: "error",
            labels: [],
          },
        ],
        number_of_files: 1,
      })
      const errTag = yield* detectJsonLinterFormat(malformedOxlintJson).pipe(
        Effect.match({
          onFailure: (err) => err._tag,
          onSuccess: () => "ok",
        }),
      )
      assert.strictEqual(errTag, "LinterError")
    }),
  )

  it.effect(
    "detects configured linters, resolves target precedence cleanly, and runs both Biome and Oxlint",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path

          const oxlintOnlyDir = yield* fs.makeTempDirectoryScoped({ prefix: "splint-ox-only-" })
          yield* fs.writeFileString(path.join(oxlintOnlyDir, ".oxlintrc.json"), "{}\n")
          assert.deepStrictEqual(yield* detectConfiguredLinters(oxlintOnlyDir), ["oxlint"])

          const oxlintTsDir = yield* fs.makeTempDirectoryScoped({ prefix: "splint-ox-ts-" })
          yield* fs.writeFileString(
            path.join(oxlintTsDir, "oxlint.config.ts"),
            "export default {}\n",
          )
          assert.deepStrictEqual(yield* detectConfiguredLinters(oxlintTsDir), ["oxlint"])

          const bothDir = yield* fs.makeTempDirectoryScoped({ prefix: "splint-both-" })
          yield* fs.writeFileString(path.join(bothDir, "biome.json"), "{}\n")
          yield* fs.writeFileString(path.join(bothDir, ".oxlintrc.json"), "{}\n")
          assert.deepStrictEqual(yield* detectConfiguredLinters(bothDir), ["biome", "oxlint"])

          // CLI `oxlintTypeAware: false` preserves `typeAware: true` from splint.config.ts
          const resolvedTargets = resolveLinterTargets({
            configTargets: [{ name: "oxlint", typeAware: true }],
            detectedLinters: ["biome", "oxlint"],
            oxlintTypeAware: false,
          })
          assert.deepStrictEqual(resolvedTargets, [
            { name: "oxlint", configPath: undefined, typeAware: true },
          ])

          // CLI `--linter oxlint` preserves configured `configPath` and `typeAware` from splint.config.ts
          const selectedWithConfig = resolveLinterTargets({
            explicitTargets: [{ name: "oxlint" }],
            configTargets: [
              { name: "biome", configPath: "/repo/biome.json" },
              { name: "oxlint", configPath: "/repo/custom.oxlint.json", typeAware: true },
            ],
            detectedLinters: [],
            oxlintTypeAware: false,
          })
          assert.deepStrictEqual(selectedWithConfig, [
            { name: "oxlint", configPath: "/repo/custom.oxlint.json", typeAware: true },
          ])

          const biomeDiag = new LintDiagnostic({
            filePath: "src/a.ts",
            absolutePath: path.join(bothDir, "src/a.ts"),
            line: 2,
            column: 1,
            endLine: 2,
            endColumn: 10,
            ruleId: "lint/suspicious/noExplicitAny",
            category: "lint/suspicious/noExplicitAny",
            severity: "error",
            message: "Unexpected any.",
            sourceLine: null,
            linter: "biome",
            help: null,
          })
          const oxlintDiag = new LintDiagnostic({
            filePath: "src/b.ts",
            absolutePath: path.join(bothDir, "src/b.ts"),
            line: 4,
            column: 1,
            endLine: 4,
            endColumn: 15,
            ruleId: "typescript/no-floating-promises",
            category: "typescript/no-floating-promises",
            severity: "error",
            message: "Promises must be awaited.",
            sourceLine: null,
            linter: "oxlint",
            help: "Await the promise.",
          })

          const MergedLinterLayer = LinterService.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                BiomeService.layerMock([biomeDiag]),
                OxlintService.layerMock([oxlintDiag]),
                NodeServices.layer,
              ),
            ),
          )

          const result = yield* Effect.gen(function* () {
            const service = yield* LinterService
            return yield* service.check(bothDir)
          }).pipe(Effect.provide(MergedLinterLayer))

          assert.deepStrictEqual(result.linters, ["biome", "oxlint"])
          assert.strictEqual(result.diagnostics.length, 2)
          assert.deepStrictEqual(
            result.diagnostics.map((d) => d.linter),
            ["biome", "oxlint"],
          )
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect(
    "matches Biome and Oxlint rules through presets.typescriptBoundary(), supports linter-scoped matchers, and preserves legacy biome/* rule filters",
    () =>
      Effect.sync(() => {
        const handlers = resolveHandlers({ presets: [presets.typescriptBoundary()] })

        const oxAny = planDiagnostic(oxlintDiagInput(), handlers)
        assert.notStrictEqual(oxAny, "skip")
        if (oxAny !== "skip") {
          assert.strictEqual(oxAny.handlerId, "ts/no-explicit-any")
          assert.strictEqual(oxAny.weight, 3)
          assert.isTrue(oxAny.plan.avoid?.includes("oxlint-disable-next-line") === true)
        }

        const biomeAny = planDiagnostic(
          oxlintDiagInput({
            category: "lint/suspicious/noExplicitAny",
            linter: "biome",
          }),
          handlers,
        )
        assert.notStrictEqual(biomeAny, "skip")
        if (biomeAny !== "skip") {
          assert.strictEqual(biomeAny.handlerId, "ts/no-explicit-any")
          assert.isTrue(biomeAny.plan.avoid?.includes("biome-ignore") === true)
        }

        // Multi-linter run emits linter-neutral rule guide copy instead of Biome-only advice
        const multiLinterAny = planDiagnostic(
          oxlintDiagInput({
            category: "lint/suspicious/noExplicitAny",
            linter: "biome",
            activeLinters: ["biome", "oxlint"],
          }),
          handlers,
        )
        assert.notStrictEqual(multiLinterAny, "skip")
        if (multiLinterAny !== "skip") {
          assert.isTrue(
            multiLinterAny.plan.avoid?.includes("inline linter-ignore comments") === true,
          )
          assert.isFalse(multiLinterAny.plan.avoid?.includes("biome-ignore") === true)
        }

        for (const bannedCategory of [
          "lint/complexity/noBannedTypes",
          "typescript/no-empty-object-type",
          "typescript/no-wrapper-object-types",
          "typescript/no-unsafe-function-type",
        ]) {
          const matched = planDiagnostic(oxlintDiagInput({ category: bannedCategory }), handlers)
          assert.notStrictEqual(matched, "skip")
          if (matched !== "skip") {
            assert.strictEqual(matched.handlerId, "ts/no-banned-types")
          }
        }

        const floatingPromise = planDiagnostic(
          oxlintDiagInput({
            category: "typescript/no-floating-promises",
            message: "Promises must be awaited.",
          }),
          handlers,
        )
        assert.notStrictEqual(floatingPromise, "skip")
        if (floatingPromise !== "skip") {
          assert.strictEqual(floatingPromise.handlerId, "ts/no-floating-promises")
          assert.strictEqual(floatingPromise.weight, 3)
          assert.isTrue(floatingPromise.plan.avoid?.includes(".catch(() => {})") === true)
          assert.isTrue(
            floatingPromise.plan.preferred?.includes("callee signature and implementation") ===
              true,
          )
          assert.isTrue(
            floatingPromise.plan.evidence?.some((req) => req._tag === "Callees") === true,
          )
        }

        const expectedBoundaryMatches: ReadonlyArray<
          readonly [string, "biome" | "oxlint", string, number]
        > = [
          ["lint/suspicious/noTsIgnore", "biome", "ts/ban-ts-comment", 3],
          ["typescript/ban-ts-comment", "oxlint", "ts/ban-ts-comment", 3],
          [
            "typescript/no-unnecessary-type-parameters",
            "oxlint",
            "ts/no-unnecessary-type-parameters",
            3,
          ],
          ["typescript/no-base-to-string", "oxlint", "ts/no-base-to-string", 2],
          ["typescript/restrict-template-expressions", "oxlint", "ts/no-base-to-string", 2],
          [
            "typescript/use-unknown-in-catch-callback-variable",
            "oxlint",
            "ts/use-unknown-in-catch",
            2,
          ],
          ["lint/style/useErrorCause", "biome", "ts/use-error-cause", 2],
          ["eslint/preserve-caught-error", "oxlint", "ts/use-error-cause", 2],
          ["lint/performance/noAwaitInLoops", "biome", "ts/no-await-in-loop", 1],
          ["eslint/no-await-in-loop", "oxlint", "ts/no-await-in-loop", 1],
          ["lint/complexity/noUselessCatch", "biome", "ts/no-useless-catch", 2],
          ["eslint/no-useless-catch", "oxlint", "ts/no-useless-catch", 2],
          ["sonarjs/no-ignored-exceptions", "oxlint", "ts/no-useless-catch", 2],
          ["landmines/no-silent-catch", "oxlint", "ts/no-useless-catch", 2],
        ]
        for (const [category, linter, expectedId, expectedWeight] of expectedBoundaryMatches) {
          const planned = planDiagnostic(oxlintDiagInput({ category, linter }), handlers)
          assert.notStrictEqual(planned, "skip")
          if (planned !== "skip") {
            assert.strictEqual(planned.handlerId, expectedId)
            assert.strictEqual(planned.weight, expectedWeight)
          }
        }

        const biomeTsComment = planDiagnostic(
          oxlintDiagInput({ category: "lint/suspicious/noTsIgnore", linter: "biome" }),
          handlers,
        )
        const oxlintTsComment = planDiagnostic(
          oxlintDiagInput({ category: "typescript/ban-ts-comment", linter: "oxlint" }),
          handlers,
        )
        const multiTsComment = planDiagnostic(
          oxlintDiagInput({
            category: "lint/suspicious/noTsIgnore",
            linter: "biome",
            activeLinters: ["biome", "oxlint"],
          }),
          handlers,
        )
        assert.notStrictEqual(biomeTsComment, "skip")
        assert.notStrictEqual(oxlintTsComment, "skip")
        assert.notStrictEqual(multiTsComment, "skip")
        if (biomeTsComment !== "skip" && oxlintTsComment !== "skip" && multiTsComment !== "skip") {
          assert.isTrue(biomeTsComment.plan.avoid?.includes("biome-ignore") === true)
          assert.isTrue(oxlintTsComment.plan.avoid?.includes("oxlint-disable-next-line") === true)
          assert.isTrue(
            multiTsComment.plan.avoid?.includes("inline linter-ignore comments") === true,
          )
        }

        const biomeAwaitLoop = planDiagnostic(
          oxlintDiagInput({ category: "lint/performance/noAwaitInLoops", linter: "biome" }),
          handlers,
        )
        const oxlintAwaitLoop = planDiagnostic(
          oxlintDiagInput({ category: "eslint/no-await-in-loop", linter: "oxlint" }),
          handlers,
        )
        const multiAwaitLoop = planDiagnostic(
          oxlintDiagInput({
            category: "lint/performance/noAwaitInLoops",
            linter: "biome",
            activeLinters: ["biome", "oxlint"],
          }),
          handlers,
        )
        assert.notStrictEqual(biomeAwaitLoop, "skip")
        assert.notStrictEqual(oxlintAwaitLoop, "skip")
        assert.notStrictEqual(multiAwaitLoop, "skip")
        if (biomeAwaitLoop !== "skip" && oxlintAwaitLoop !== "skip" && multiAwaitLoop !== "skip") {
          assert.isTrue(biomeAwaitLoop.plan.preferred?.includes("biome.json") === true)
          assert.isTrue(oxlintAwaitLoop.plan.preferred?.includes(".oxlintrc.json") === true)
          assert.isTrue(multiAwaitLoop.plan.preferred?.includes("linter config") === true)
        }

        const fallbackWithHelp = planDiagnostic(
          oxlintDiagInput({
            category: "eslint/no-console",
            message: "Unexpected console statement.",
            help: "Use the structured logger instead.",
          }),
          handlers,
        )
        assert.notStrictEqual(fallbackWithHelp, "skip")
        if (fallbackWithHelp !== "skip") {
          assert.strictEqual(fallbackWithHelp.handlerId, "eslint/no-console")
          assert.strictEqual(
            fallbackWithHelp.plan.remediationHint,
            "Use the structured logger instead.",
          )
        }

        const scopedHandler = defineHandler({
          id: "repo/oxlint-only-rule",
          match: { linter: "oxlint", category: ["eslint/no-console", "unicorn/*"] },
          weight: 2,
          plan: () => ({ evidence: [evidence.enclosingSymbol()] }),
        })
        const matchedScoped = planDiagnostic(
          oxlintDiagInput({ category: "eslint/no-console", linter: "oxlint" }),
          [scopedHandler],
        )
        assert.notStrictEqual(matchedScoped, "skip")
        if (matchedScoped !== "skip") {
          assert.strictEqual(matchedScoped.handlerId, "repo/oxlint-only-rule")
        }
        const unmatchedScoped = planDiagnostic(
          oxlintDiagInput({ category: "eslint/no-console", linter: "biome" }),
          [scopedHandler],
        )
        assert.notStrictEqual(unmatchedScoped, "skip")
        if (unmatchedScoped !== "skip") {
          assert.strictEqual(unmatchedScoped.handlerId, "eslint/no-console")
        }

        // Legacy `--rule biome/noExplicitAny` still matches diagnostics whose category is `lint/suspicious/noExplicitAny`
        const report = buildSplintReport({
          targetDir: "/repo",
          configSource: null,
          linters: ["biome"],
          indexSummary: new IndexSummary({
            action: "mock",
            fileCount: 1,
            nodeCount: 1,
            edgeCount: 0,
          }),
          hydratedDiagnostics: [
            new HydratedDiagnostic({
              diagnostic: new LintDiagnostic({
                filePath: "src/a.ts",
                absolutePath: "/repo/src/a.ts",
                line: 2,
                column: 1,
                endLine: 2,
                endColumn: 10,
                ruleId: "ts/no-explicit-any",
                category: "lint/suspicious/noExplicitAny",
                severity: "error",
                message: "Unexpected any.",
                sourceLine: "export const x: any = 1",
                linter: "biome",
                help: null,
              }),
              handlerId: "ts/no-explicit-any",
              matchedHandler: true,
              ruleWeight: 3,
              context: new SymbolContext({
                enclosingSymbol: new SymbolRef({
                  id: "c:x",
                  name: "x",
                  qualifiedName: "x",
                  kind: "constant",
                  filePath: "src/a.ts",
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
              sourceSnippet: "> 2 | export const x: any = 1",
              remediationHint: null,
              checklist: [],
            }),
          ],
          ruleGuide: [],
          sharedEvidence: new SharedEvidence({
            symbols: [],
            moduleExports: [],
            exampleImporters: [],
            unresolvedReferences: [],
          }),
        })
        assert.strictEqual(
          filterSplintReport(report, { rule: "biome/noExplicitAny" }).totalDiagnostics,
          1,
        )
        assert.strictEqual(
          filterSplintReport(report, { rule: "ts/no-explicit-any" }).totalDiagnostics,
          1,
        )
      }),
  )

  it.effect("validates linters config via Schema in splint.config.ts and --linter CLI option", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "splint-linters-cfg-" })

        yield* fs.writeFileString(
          path.join(dir, "splint.config.ts"),
          'export default { linters: ["oxlint", { name: "biome", configPath: "./biome.json" }] }\n',
        )

        const loaded = yield* loadSplintConfig(dir)
        assert.strictEqual(loaded.config.linters?.length, 2)

        const badDir = yield* fs.makeTempDirectoryScoped({ prefix: "splint-bad-linters-cfg-" })
        yield* fs.writeFileString(
          path.join(badDir, "splint.config.ts"),
          'export default { linters: [{ name: "oxlint", unknownKey: true }] }\n',
        )
        const badTag = yield* loadSplintConfig(badDir).pipe(
          Effect.match({ onFailure: (err) => err._tag, onSuccess: () => "ok" }),
        )
        assert.strictEqual(badTag, "ConfigError")

        assert.strictEqual(yield* parseLinterOption("auto"), "auto")
        assert.deepStrictEqual(yield* parseLinterOption("oxlint"), ["oxlint"])
        assert.deepStrictEqual(yield* parseLinterOption("biome, oxlint"), ["biome", "oxlint"])
        const invalidCli = yield* parseLinterOption("invalid").pipe(
          Effect.match({ onFailure: (err) => err._tag, onSuccess: () => "ok" }),
        )
        assert.strictEqual(invalidCli, "ConfigError")
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect(
    "formats linter-aware repair discipline for Oxlint, Biome, and multi-linter reports",
    () =>
      Effect.gen(function* () {
        const makeReport = (linters: ReadonlyArray<"biome" | "oxlint">) =>
          buildSplintReport({
            targetDir: "/repo",
            configSource: null,
            linters,
            indexSummary: new IndexSummary({
              action: "mock",
              fileCount: 1,
              nodeCount: 1,
              edgeCount: 0,
            }),
            hydratedDiagnostics: [
              new HydratedDiagnostic({
                diagnostic: new LintDiagnostic({
                  filePath: "src/a.ts",
                  absolutePath: "/repo/src/a.ts",
                  line: 2,
                  column: 1,
                  endLine: 2,
                  endColumn: 10,
                  ruleId: "ts/no-explicit-any",
                  category: "typescript/no-explicit-any",
                  severity: "error",
                  message: "Unexpected any.",
                  sourceLine: "export const x: any = 1",
                  linter: linters[0] ?? "oxlint",
                  help: null,
                }),
                handlerId: "ts/no-explicit-any",
                matchedHandler: true,
                ruleWeight: 3,
                context: new SymbolContext({
                  enclosingSymbol: new SymbolRef({
                    id: "c:x",
                    name: "x",
                    qualifiedName: "x",
                    kind: "constant",
                    filePath: "src/a.ts",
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
                sourceSnippet: "> 2 | export const x: any = 1",
                remediationHint: null,
                checklist: [],
              }),
            ],
            ruleGuide: [],
            sharedEvidence: new SharedEvidence({
              symbols: [],
              moduleExports: [],
              exampleImporters: [],
              unresolvedReferences: [],
            }),
          })

        const formatter = yield* ReportFormatter

        const oxMd = formatter.formatAgentMarkdown(makeReport(["oxlint"]))
        assert.isTrue(oxMd.includes("**Linters:** `oxlint`"))
        assert.isTrue(oxMd.includes("blind `oxlint-disable`"))
        assert.isTrue(oxMd.includes("`.oxlintrc.json` `overrides`"))
        assert.isFalse(oxMd.includes("biome-ignore"))

        const biomeMd = formatter.formatAgentMarkdown(makeReport(["biome"]))
        assert.isTrue(biomeMd.includes("blind `biome-ignore`"))
        assert.isTrue(biomeMd.includes("`biome.json` `overrides`"))

        const multiMd = formatter.formatAgentMarkdown(makeReport(["biome", "oxlint"]))
        assert.isTrue(multiMd.includes("**Linters:** `biome`, `oxlint`"))
        assert.isTrue(multiMd.includes("blind inline linter-ignore comments"))
      }).pipe(Effect.provide(ReportFormatter.layer)),
  )

  it.live(
    "resolves repo-local node_modules/.bin/oxlint, forwards flags, and skips non-lintable files",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "splint-oxlint-bin-" })
          const binDir = path.join(dir, "node_modules", ".bin")
          const srcDir = path.join(dir, "src")
          yield* fs.makeDirectory(binDir, { recursive: true })
          yield* fs.makeDirectory(srcDir, { recursive: true })
          yield* fs.writeFileString(path.join(srcDir, "index.ts"), "export const x: any = 1\n")

          const fakeOxlintPath = path.join(binDir, "oxlint")
          yield* fs.writeFileString(
            fakeOxlintPath,
            [
              `#!${process.execPath}`,
              "const args = process.argv.slice(2)",
              'if (!args.includes("--format=json")) { process.stderr.write("missing --format=json\\n"); process.exit(2) }',
              "const payload = {",
              "  diagnostics: [",
              "    {",
              '      message: "Args seen: " + args.join(" "),',
              '      code: "typescript(no-explicit-any)",',
              '      severity: "error",',
              '      help: "Replace any.",',
              '      filename: "src/index.ts",',
              "      labels: [{ span: { offset: 16, length: 3, line: 1, column: 17 } }],",
              "    },",
              "  ],",
              "  number_of_files: 1,",
              "}",
              "process.stdout.write(JSON.stringify(payload))",
              "process.exit(1)",
            ].join("\n"),
          )
          yield* fs.chmod(fakeOxlintPath, 0o755)

          const LiveOxlintLayer = OxlintService.layer.pipe(Layer.provideMerge(NodeServices.layer))

          const skipped = yield* Effect.gen(function* () {
            const service = yield* OxlintService
            return yield* service.check(dir, { files: ["README.md", "package.json"] })
          }).pipe(Effect.provide(LiveOxlintLayer))
          assert.strictEqual(skipped.length, 0)

          const customCfg = path.join(dir, ".oxlintrc.json")
          yield* fs.writeFileString(customCfg, "{}\n")
          const diagnostics = yield* Effect.gen(function* () {
            const service = yield* OxlintService
            return yield* service.check(dir, {
              oxlintConfigPath: customCfg,
              typeAware: true,
              files: ["src/index.ts", "README.md"],
            })
          }).pipe(Effect.provide(LiveOxlintLayer))

          assert.strictEqual(diagnostics.length, 1)
          const first = diagnostics[0]
          assert.isDefined(first)
          assert.strictEqual(first.linter, "oxlint")
          assert.strictEqual(first.category, "typescript/no-explicit-any")
          assert.isTrue(first.message.includes("--type-aware"))
          assert.isTrue(first.message.includes("--config"))
          assert.isTrue(first.message.includes("src/index.ts"))
          assert.isFalse(first.message.includes("README.md"))
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect(
    "resolves relative configPath entries against loaded splint.config.ts dir and auto-detects when linters is []",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const extDir = yield* fs.makeTempDirectoryScoped({ prefix: "splint-rel-cfg-" })

          yield* fs.writeFileString(
            path.join(extDir, "splint.config.ts"),
            'export default { linters: [{ name: "oxlint", configPath: "./config/oxlint.json", typeAware: true }] }\n',
          )

          const seenTargets: Array<ReadonlyArray<LinterTargetConfig>> = []
          const SpyLinterLayer = Layer.succeed(
            LinterService,
            LinterService.of({
              detectLinters: () => Effect.succeed(["oxlint"]),
              check: (_targetDir, options) => {
                seenTargets.push(options?.targets ?? [])
                return Effect.succeed({
                  linters: (options?.targets ?? []).map((t) => t.name),
                  diagnostics: [],
                })
              },
              parseJson: () => Effect.succeed({ linter: null, diagnostics: [] }),
            }),
          )
          const TestLayer = Layer.mergeAll(
            SpyLinterLayer,
            MockCodeGraphLayer({ contextsByLocation: new Map() }),
            GitDiffService.layerMock({ changedFiles: [], changedLinesByFile: new Map() }),
          ).pipe(Layer.provideMerge(NodeServices.layer))

          yield* analyzeRepository(extDir).pipe(Effect.provide(TestLayer))
          assert.strictEqual(seenTargets.length, 1)
          assert.deepStrictEqual(seenTargets[0], [
            {
              name: "oxlint",
              configPath: path.join(extDir, "config", "oxlint.json"),
              typeAware: true,
            },
          ])

          // Empty `linters: []` still falls back to auto-detection (`["oxlint"]`), not hardcoded Biome
          const emptyDir = yield* fs.makeTempDirectoryScoped({ prefix: "splint-empty-linters-" })
          yield* fs.writeFileString(
            path.join(emptyDir, "splint.config.ts"),
            "export default { linters: [] }\n",
          )
          const emptyReport = yield* analyzeRepository(emptyDir).pipe(Effect.provide(TestLayer))
          assert.deepStrictEqual(emptyReport.linters, ["oxlint"])
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  )
})
