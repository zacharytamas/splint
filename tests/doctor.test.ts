import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem, Layer, Path, Schema } from "effect"
import {
  DoctorReport,
  formatDoctorReport,
  formatDoctorReportJson,
  runDoctor,
} from "../src/doctor.js"
import { IndexSummary } from "../src/domain.js"
import { analyzeRepository } from "../src/pipeline.js"
import { BiomeService } from "../src/services/BiomeService.js"
import { CodeGraphService, MockCodeGraphLayer } from "../src/services/CodeGraphService.js"
import { GitDiffService } from "../src/services/GitDiffService.js"
import { LinterService } from "../src/services/LinterService.js"
import { OxlintService } from "../src/services/OxlintService.js"

const AdapterLayer = Layer.mergeAll(BiomeService.layer, OxlintService.layer).pipe(
  Layer.provideMerge(NodeServices.layer),
)

const LiveDoctorLayer = Layer.mergeAll(
  LinterService.layer,
  CodeGraphService.layer,
  GitDiffService.layer,
).pipe(Layer.provideMerge(AdapterLayer))

const decodeDoctorJson = Schema.decodeUnknownEffect(Schema.fromJsonString(DoctorReport))

describe("splint doctor", () => {
  it.live(
    "reports healthy config, linter, and CodeGraph on fixtures/sample-app and matches analyzeRepository linters",
    () =>
      Effect.gen(function* () {
        const [doctorReport, analysisReport] = yield* Effect.all([
          runDoctor("fixtures/sample-app"),
          analyzeRepository("fixtures/sample-app"),
        ])

        assert.strictEqual(doctorReport.ok, true)
        assert.isNotNull(doctorReport.configSource)
        assert.deepStrictEqual(doctorReport.activeLinters, analysisReport.linters)

        const configCheck = doctorReport.checks.find((c) => c.id === "config")
        assert.isDefined(configCheck)
        assert.strictEqual(configCheck.status, "ok")

        const biomeCheck = doctorReport.checks.find((c) => c.id === "linter:biome")
        assert.isDefined(biomeCheck)
        assert.strictEqual(biomeCheck.status, "ok")

        const graphCheck = doctorReport.checks.find((c) => c.id === "codegraph")
        assert.isDefined(graphCheck)
        assert.strictEqual(graphCheck.status, "ok")

        const formatted = formatDoctorReport(doctorReport)
        assert.isTrue(formatted.includes("SPLINT DOCTOR"))
        assert.isTrue(formatted.includes("0 error(s)"))

        const jsonText = formatDoctorReportJson(doctorReport)
        const roundTripped = yield* decodeDoctorJson(jsonText)
        assert.strictEqual(roundTripped.ok, true)
        assert.strictEqual(roundTripped.checks.length, doctorReport.checks.length)
      }).pipe(Effect.provide(LiveDoctorLayer)),
  )

  it.live(
    "surfaces config validation errors, detects duplicate IDs across handlers and presets, respects LinterService.layerMock, and checks oxlint-tsgolint",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "splint-doctor-diag-" })
          yield* fs.makeDirectory(path.join(dir, ".git"), { recursive: true })
          yield* fs.makeDirectory(path.join(dir, "src"), { recursive: true })

          yield* fs.writeFileString(
            path.join(dir, "package.json"),
            JSON.stringify({ name: "doctor-test", type: "module" }, null, 2),
          )
          yield* fs.writeFileString(
            path.join(dir, "biome.json"),
            JSON.stringify({ root: true, linter: { enabled: true } }, null, 2),
          )

          const makeMockDoctorLayer = (
            linters: ReadonlyArray<"biome" | "oxlint"> = ["biome"],
            initialized = true,
          ) =>
            Layer.mergeAll(
              LinterService.layerMock([], linters),
              MockCodeGraphLayer({
                contextsByLocation: new Map(),
                inspectResult: {
                  initialized,
                  indexState: initialized ? "complete" : null,
                  staleFileCount: 0,
                  indexSummary: new IndexSummary({
                    action: initialized ? "already-fresh" : "skipped",
                    fileCount: 0,
                    nodeCount: 0,
                    edgeCount: 0,
                  }),
                },
              }),
            ).pipe(Layer.provideMerge(NodeServices.layer))

          // 1. Broken splint.config.ts -> ok: false with actionable error check
          const brokenConfigPath = path.join(dir, "broken.config.ts")
          yield* fs.writeFileString(
            brokenConfigPath,
            "export default { presets: [() => ({ name: 'x', handlers: [] })] }\n",
          )
          const brokenReport = yield* runDoctor(dir, {
            splintConfigPath: brokenConfigPath,
          }).pipe(Effect.provide(makeMockDoctorLayer()))
          assert.strictEqual(brokenReport.ok, false)
          const brokenConfigCheck = brokenReport.checks.find((c) => c.id === "config")
          assert.isDefined(brokenConfigCheck)
          assert.strictEqual(brokenConfigCheck.status, "error")
          assert.isTrue(brokenConfigCheck.summary.includes("presets[0]"))

          // 2. Duplicate IDs across user handlers AND colliding with a preset handler ID
          yield* fs.writeFileString(
            path.join(dir, "splint.config.ts"),
            [
              'import { defineConfig, evidence, presets } from "@zacharytamas/splint"',
              "export default defineConfig({",
              "  presets: [presets.typescriptBoundary()],",
              "  handlers: [",
              "    {",
              '      id: "ts/no-explicit-any",',
              '      match: "lint/suspicious/noExplicitAny",',
              "      plan: () => ({ evidence: [evidence.enclosingSymbol()] }),",
              "    },",
              "    {",
              '      id: "repo/dup",',
              '      match: "lint/style/noNonNullAssertion",',
              "      plan: () => ({ evidence: [evidence.enclosingSymbol()] }),",
              "    },",
              "    {",
              '      id: "repo/dup",',
              '      match: "lint/complexity/noBannedTypes",',
              "      plan: () => ({ evidence: [evidence.enclosingSymbol()] }),",
              "    },",
              "  ],",
              "})",
            ].join("\n"),
          )

          const warnReport = yield* runDoctor(dir).pipe(
            Effect.provide(makeMockDoctorLayer(["biome"], false)),
          )
          assert.strictEqual(warnReport.ok, true)
          const dupCheck = warnReport.checks.find((c) => c.id === "config-duplicates")
          assert.isDefined(dupCheck)
          assert.strictEqual(dupCheck.status, "warn")
          assert.isTrue(dupCheck.summary.includes("repo/dup"))
          assert.isTrue(dupCheck.summary.includes("ts/no-explicit-any"))

          // 3. Respects LinterService.layerMock (proving doctor routes through LinterService, not bypassing it)
          const mockedOxlintReport = yield* runDoctor(dir).pipe(
            Effect.provide(makeMockDoctorLayer(["oxlint"])),
          )
          assert.deepStrictEqual(mockedOxlintReport.activeLinters, ["oxlint"])

          // 4. Oxlint type-aware check flags missing oxlint-tsgolint
          const typeAwareReport = yield* runDoctor(dir, {
            linters: [{ name: "oxlint", typeAware: true }],
          }).pipe(Effect.provide(makeMockDoctorLayer(["oxlint"])))
          const tsgoCheck = typeAwareReport.checks.find((c) => c.id === "linter:oxlint-tsgolint")
          assert.isDefined(tsgoCheck)
          assert.strictEqual(tsgoCheck.status, "error")
          assert.isNotNull(tsgoCheck.hint)
          assert.isTrue(tsgoCheck.hint.includes("oxlint-tsgolint"))

          // 5. Missing explicit linter configPath fails with an error instead of reporting ok
          const missingBiomeConfig = path.join(dir, "does-not-exist.biome.json")
          const missingConfigReport = yield* runDoctor(dir, {
            biomeConfigPath: missingBiomeConfig,
          }).pipe(Effect.provide(makeMockDoctorLayer(["biome"])))
          assert.strictEqual(missingConfigReport.ok, false)
          const missingBiomeCheck = missingConfigReport.checks.find((c) => c.id === "linter:biome")
          assert.isDefined(missingBiomeCheck)
          assert.strictEqual(missingBiomeCheck.status, "error")
          assert.isNotNull(missingBiomeCheck.detail)
          assert.isTrue(missingBiomeCheck.detail.includes("Config file not found"))
          assert.isTrue(missingBiomeCheck.detail.includes(missingBiomeConfig))
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  )
})
