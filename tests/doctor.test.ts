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
import { CodeGraphService, MockCodeGraphLayer } from "../src/services/CodeGraphService.js"

const LiveDoctorLayer = CodeGraphService.layer.pipe(Layer.provideMerge(NodeServices.layer))

const decodeDoctorJson = Schema.decodeUnknownEffect(Schema.fromJsonString(DoctorReport))

describe("splint doctor", () => {
  it.live(
    "reports healthy config, linter, CodeGraph, and static evidence refs on fixtures/sample-app",
    () =>
      Effect.gen(function* () {
        const report = yield* runDoctor("fixtures/sample-app")

        assert.strictEqual(report.ok, true)
        assert.isNotNull(report.configSource)
        assert.deepStrictEqual(report.activeLinters, ["biome"])

        const configCheck = report.checks.find((c) => c.id === "config")
        assert.isDefined(configCheck)
        assert.strictEqual(configCheck.status, "ok")

        const biomeCheck = report.checks.find((c) => c.id === "linter:biome")
        assert.isDefined(biomeCheck)
        assert.strictEqual(biomeCheck.status, "ok")

        const graphCheck = report.checks.find((c) => c.id === "codegraph")
        assert.isDefined(graphCheck)
        assert.strictEqual(graphCheck.status, "ok")

        const refsCheck = report.checks.find((c) => c.id === "evidence-refs")
        assert.isDefined(refsCheck)
        assert.strictEqual(refsCheck.status, "ok")

        const formatted = formatDoctorReport(report)
        assert.isTrue(formatted.includes("SPLINT DOCTOR"))
        assert.isTrue(formatted.includes("0 error(s)"))

        const jsonText = formatDoctorReportJson(report)
        const roundTripped = yield* decodeDoctorJson(jsonText)
        assert.strictEqual(roundTripped.ok, true)
        assert.strictEqual(roundTripped.checks.length, report.checks.length)
      }).pipe(Effect.provide(LiveDoctorLayer)),
  )

  it.live(
    "surfaces config validation errors cleanly and warns on duplicate handler IDs and stale evidence targets",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "splint-doctor-diag-" })
          yield* fs.makeDirectory(path.join(dir, ".git"), { recursive: true })
          yield* fs.makeDirectory(path.join(dir, "src"), { recursive: true })

          yield* fs.writeFileString(
            path.join(dir, "biome.json"),
            JSON.stringify({ root: true, linter: { enabled: true } }, null, 2),
          )
          yield* fs.writeFileString(
            path.join(dir, "src", "helpers.ts"),
            "export const describeCause = (value: unknown): string => String(value)\n",
          )

          // 1. Broken splint.config.ts -> ok: false with actionable error check
          yield* fs.writeFileString(
            path.join(dir, "package.json"),
            JSON.stringify({ name: "doctor-test", type: "module" }, null, 2),
          )
          const brokenConfigPath = path.join(dir, "broken.config.ts")
          yield* fs.writeFileString(
            brokenConfigPath,
            "export default { presets: [() => ({ name: 'x', handlers: [] })] }\n",
          )
          const brokenReport = yield* runDoctor(dir, {
            splintConfigPath: brokenConfigPath,
          }).pipe(
            Effect.provide(
              MockCodeGraphLayer({
                contextsByLocation: new Map(),
              }).pipe(Layer.provideMerge(NodeServices.layer)),
            ),
          )
          assert.strictEqual(brokenReport.ok, false)
          const brokenConfigCheck = brokenReport.checks.find((c) => c.id === "config")
          assert.isDefined(brokenConfigCheck)
          assert.strictEqual(brokenConfigCheck.status, "error")
          assert.isTrue(brokenConfigCheck.summary.includes("presets[0]"))

          // 2. Duplicate handler IDs + stale evidence.symbol / evidence.moduleExports targets (uninitialized graph falls back to disk check)
          yield* fs.writeFileString(
            path.join(dir, "splint.config.ts"),
            [
              'import { defineConfig, evidence } from "@zacharytamas/splint"',
              "export default defineConfig({",
              "  handlers: [",
              "    {",
              '      id: "repo/dup",',
              '      match: "lint/suspicious/noExplicitAny",',
              "      plan: () => ({",
              "        evidence: [",
              '          evidence.symbol("src/helpers.ts", "describeCuase"),',
              '          evidence.moduleExports("src/missingModule.ts"),',
              "        ],",
              "      }),",
              "    },",
              "    {",
              '      id: "repo/dup",',
              '      match: "lint/style/noNonNullAssertion",',
              "      plan: () => ({ evidence: [evidence.enclosingSymbol()] }),",
              "    },",
              "  ],",
              "})",
            ].join("\n"),
          )

          const warnReport = yield* runDoctor(dir).pipe(
            Effect.provide(
              MockCodeGraphLayer({
                contextsByLocation: new Map(),
                inspectResult: {
                  initialized: false,
                  indexState: null,
                  staleFileCount: 0,
                  indexSummary: new IndexSummary({
                    action: "skipped",
                    fileCount: 0,
                    nodeCount: 0,
                    edgeCount: 0,
                  }),
                  unresolvedReferences: [],
                },
              }).pipe(Layer.provideMerge(NodeServices.layer)),
            ),
          )

          assert.strictEqual(warnReport.ok, true)
          const dupCheck = warnReport.checks.find((c) => c.id === "config-duplicates")
          assert.isDefined(dupCheck)
          assert.strictEqual(dupCheck.status, "warn")
          assert.isTrue(dupCheck.summary.includes("repo/dup"))

          const missingSymbolCheck = warnReport.checks.find(
            (c) => c.id === "evidence-ref:symbol:src/helpers.ts::describeCuase",
          )
          assert.isDefined(missingSymbolCheck)
          assert.strictEqual(missingSymbolCheck.status, "warn")
          assert.isTrue(missingSymbolCheck.summary.includes("repo/dup"))

          const missingModuleCheck = warnReport.checks.find(
            (c) => c.id === "evidence-ref:exports:src/missingModule.ts",
          )
          assert.isDefined(missingModuleCheck)
          assert.strictEqual(missingModuleCheck.status, "warn")

          // 3. Oxlint type-aware check flags missing oxlint-tsgolint
          const typeAwareReport = yield* runDoctor(dir, {
            linters: [{ name: "oxlint", typeAware: true }],
          }).pipe(
            Effect.provide(
              MockCodeGraphLayer({
                contextsByLocation: new Map(),
              }).pipe(Layer.provideMerge(NodeServices.layer)),
            ),
          )
          const tsgoCheck = typeAwareReport.checks.find((c) => c.id === "linter:oxlint-tsgolint")
          assert.isDefined(tsgoCheck)
          assert.strictEqual(tsgoCheck.status, "error")
          assert.isNotNull(tsgoCheck.hint)
          assert.isTrue(tsgoCheck.hint.includes("oxlint-tsgolint"))
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  )
})
