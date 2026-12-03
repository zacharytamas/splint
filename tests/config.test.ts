import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem, Layer, Path } from "effect"
import {
  filterDiagnosticsByConfig,
  loadSlopGraphConfig,
  matchesExcludePattern,
  matchesExemption,
  parseExcludePatterns,
  SLOPGRAPH_CONFIG_FILENAME,
} from "../src/config.js"
import { AntiSlopDiagnostic } from "../src/domain.js"
import { analyzeRepository } from "../src/pipeline.js"
import { BiomeService } from "../src/services/BiomeService.js"
import { MockCodeGraphLayer } from "../src/services/CodeGraphService.js"
import { ReportFormatter } from "../src/services/ReportFormatter.js"

const makeDiag = (filePath: string, ruleId: string, line = 1): AntiSlopDiagnostic =>
  new AntiSlopDiagnostic({
    filePath,
    absolutePath: `/repo/${filePath}`,
    line,
    column: 1,
    endLine: line,
    endColumn: 20,
    ruleId,
    category: "plugin",
    severity: "error",
    message: `Mock diagnostic for ${ruleId}`,
  })

describe(".slopgraph.json configuration and --exclude filtering", () => {
  it.effect("parses comma-separated and repeatable exclude patterns", () =>
    Effect.sync(() => {
      assert.deepStrictEqual(
        parseExcludePatterns([
          "packages/runtime/scripts/, packages/conformance/src/scenarios/",
          "packages/runtime/src/untrusted.ts",
          " , ",
        ]),
        [
          "packages/runtime/scripts/",
          "packages/conformance/src/scenarios/",
          "packages/runtime/src/untrusted.ts",
        ],
      )
    }),
  )

  it.effect("matches exclude path substrings and glob patterns accurately", () =>
    Effect.sync(() => {
      assert.isTrue(
        matchesExcludePattern("packages/runtime/scripts/store-probe.ts", "**/scripts/**"),
      )
      assert.isTrue(matchesExcludePattern("scripts/probe.ts", "**/scripts/**"))
      assert.isFalse(
        matchesExcludePattern("packages/runtime/src/scripts-helper.ts", "**/scripts/**"),
      )

      assert.isTrue(
        matchesExcludePattern(
          "packages/conformance/src/scenarios/harness.ts",
          "packages/conformance/src/scenarios/**",
        ),
      )
      assert.isFalse(
        matchesExcludePattern(
          "packages/conformance/src/other/harness.ts",
          "packages/conformance/src/scenarios/**",
        ),
      )

      assert.isTrue(matchesExcludePattern("src/generated/client.gen.ts", "*.gen.ts"))
      assert.isFalse(matchesExcludePattern("src/generated/client.ts", "*.gen.ts"))

      assert.isTrue(
        matchesExcludePattern("packages/runtime/scripts/probe.ts", "packages/runtime/scripts/"),
      )
      assert.isTrue(
        matchesExcludePattern(
          "packages/runtime/src/untrusted.ts",
          "packages/runtime/src/untrusted.ts",
        ),
      )
    }),
  )

  it.effect("applies file exclusions and rule-scoped or all-rule exemptions", () =>
    Effect.sync(() => {
      const scriptDiag = makeDiag(
        "packages/runtime/scripts/probe.ts",
        "anti-slop/no-runtime-typeof",
      )
      const untrustedTypeof = makeDiag(
        "packages/runtime/src/untrusted.ts",
        "anti-slop/no-runtime-typeof",
      )
      const untrustedReflect = makeDiag(
        "packages/runtime/src/untrusted.ts",
        "anti-slop/no-reflect-get",
      )
      const untrustedAny = makeDiag("packages/runtime/src/untrusted.ts", "biome/noExplicitAny")
      const legacyDiag = makeDiag("packages/legacy/adapter.ts", "biome/noUnsafeTypeAssertion")
      const prodDiag = makeDiag("packages/runtime/src/turn.ts", "biome/noUnsafeTypeAssertion")

      assert.isTrue(
        matchesExemption(untrustedTypeof, {
          file: "packages/runtime/src/untrusted.ts",
          rules: ["no-runtime-typeof"],
          reason: "Short rule name match",
        }),
      )
      assert.isFalse(
        matchesExemption(
          makeDiag("packages/runtime/src/untrusted.ts.bak", "anti-slop/no-runtime-typeof"),
          {
            file: "packages/runtime/src/untrusted.ts",
            reason: "Exact file match does not collide with longer suffix",
          },
        ),
      )

      const filtered = filterDiagnosticsByConfig(
        [scriptDiag, untrustedTypeof, untrustedReflect, untrustedAny, legacyDiag, prodDiag],
        {
          exclude: ["**/scripts/**"],
          exemptions: [
            {
              file: "packages/runtime/src/untrusted.ts",
              rules: ["anti-slop/no-runtime-typeof", "anti-slop/no-reflect-get"],
              reason: "Designated unknown-throw boundary",
            },
            {
              file: "packages/legacy/adapter.ts",
              reason: "All rules exempted during migration",
            },
          ],
        },
      )

      assert.strictEqual(filtered.excludedCount, 1)
      assert.strictEqual(filtered.exemptedCount, 3)
      assert.deepStrictEqual(
        filtered.kept.map((d) => `${d.filePath}:${d.ruleId}`),
        [
          "packages/runtime/src/untrusted.ts:biome/noExplicitAny",
          "packages/runtime/src/turn.ts:biome/noUnsafeTypeAssertion",
        ],
      )
    }),
  )

  it.live(
    "loads .slopgraph.json with Schema validation and integrates with analyzeRepository",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "slop-graph-cfg-" })

          // Missing file -> empty config
          const missing = yield* loadSlopGraphConfig(dir)
          assert.deepStrictEqual(missing.exclude, [])
          assert.deepStrictEqual(missing.exemptions, [])

          // Valid .slopgraph.json
          yield* fs.writeFileString(
            path.join(dir, SLOPGRAPH_CONFIG_FILENAME),
            JSON.stringify(
              {
                exclude: ["**/scripts/**"],
                exemptions: [
                  {
                    file: "src/untrusted.ts",
                    rules: ["anti-slop/no-runtime-typeof"],
                    reason: "Designated unknown-throw boundary",
                  },
                ],
              },
              null,
              2,
            ),
          )

          const loaded = yield* loadSlopGraphConfig(dir)
          assert.deepStrictEqual(loaded.exclude, ["**/scripts/**"])
          assert.strictEqual(loaded.exemptions.length, 1)

          const diagnostics = [
            makeDiag("scripts/probe.ts", "anti-slop/no-runtime-typeof", 10),
            makeDiag("src/scenarios/harness.ts", "anti-slop/no-runtime-typeof", 20),
            makeDiag("src/untrusted.ts", "anti-slop/no-runtime-typeof", 30),
            makeDiag("src/turn.ts", "biome/noUnsafeTypeAssertion", 40),
          ]

          const TestLayer = Layer.mergeAll(
            BiomeService.layerMock(diagnostics),
            MockCodeGraphLayer({ contextsByLocation: new Map() }),
            ReportFormatter.layer,
          ).pipe(Layer.provideMerge(NodeServices.layer))

          const report = yield* analyzeRepository(dir, {
            exclude: ["src/scenarios/"],
          }).pipe(Effect.provide(TestLayer))

          assert.strictEqual(report.totalDiagnostics, 1)
          assert.strictEqual(report.excludedDiagnostics, 2)
          assert.strictEqual(report.exemptedDiagnostics, 1)
          assert.strictEqual(report.packets[0]?.filePath, "src/turn.ts")

          const formatter = yield* ReportFormatter.pipe(Effect.provide(ReportFormatter.layer))
          const board = formatter.formatLeaderboard(report)
          assert.isTrue(board.includes("2 excluded, 1 exempted"))

          // Invalid .slopgraph.json -> ConfigError
          yield* fs.writeFileString(
            path.join(dir, SLOPGRAPH_CONFIG_FILENAME),
            JSON.stringify({ exemptions: [{ file: "", reason: "bad" }] }),
          )
          const errorTag = yield* loadSlopGraphConfig(dir).pipe(
            Effect.match({
              onFailure: (err) => err._tag,
              onSuccess: () => "ok",
            }),
          )
          assert.strictEqual(errorTag, "ConfigError")
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  )
})
