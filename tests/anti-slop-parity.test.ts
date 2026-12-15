import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem, Layer, Path, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { BiomeService } from "../src/services/BiomeService.js"
import { normalizeOxlintRuleCode, OxlintReportSchema } from "../src/services/OxlintService.js"
import { PACKAGE_ROOT_DIR } from "../src/services/ProcessRunner.js"

const LiveLayer = BiomeService.layer.pipe(Layer.provideMerge(NodeServices.layer))

const decodeOxlintReport = Schema.decodeUnknownEffect(Schema.fromJsonString(OxlintReportSchema))

const ManifestSchema = Schema.Struct({
  plugins: Schema.Struct({
    presets: Schema.Struct({
      "anti-slop": Schema.Array(Schema.String),
    }),
  }),
})

const OxlintAntiSlopConfigSchema = Schema.Struct({
  rules: Schema.Record(Schema.String, Schema.String),
})

const decodeManifest = Schema.decodeUnknownEffect(Schema.fromJsonString(ManifestSchema))
const decodeOxlintAntiSlopConfig = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OxlintAntiSlopConfigSchema),
)

type ParityRule = "no-try-catch-in-effect-gen" | "no-unknown-returns" | "no-widen-then-assert"

type ParityHit = {
  readonly file: string
  readonly rule: ParityRule
  readonly line: number
}

const FIXTURE_FILES = [
  "try-catch-effect.ts",
  "unknown-returns-fields.ts",
  "widen-then-assert.ts",
] as const

const EXPECTED_HITS: ReadonlyArray<ParityHit> = [
  // Historical gap #7 / unnamed Effect.fn (#8) / Effect.fnUntraced: raw try/catch must flag; Effect.try thunk must not.
  { file: "try-catch-effect.ts", rule: "no-try-catch-in-effect-gen", line: 4 },
  { file: "try-catch-effect.ts", rule: "no-try-catch-in-effect-gen", line: 12 },
  { file: "try-catch-effect.ts", rule: "no-try-catch-in-effect-gen", line: 20 },
  { file: "try-catch-effect.ts", rule: "no-try-catch-in-effect-gen", line: 28 },
  // Historical gap #6: public field + method flag; private/protected/# skip.
  { file: "unknown-returns-fields.ts", rule: "no-unknown-returns", line: 2 },
  { file: "unknown-returns-fields.ts", rule: "no-unknown-returns", line: 6 },
  // Widened local bindings later narrowed via assertion must flag; params/shadows/validated narrowing skip.
  { file: "widen-then-assert.ts", rule: "no-widen-then-assert", line: 5 },
  { file: "widen-then-assert.ts", rule: "no-widen-then-assert", line: 10 },
  { file: "widen-then-assert.ts", rule: "no-widen-then-assert", line: 15 },
  { file: "widen-then-assert.ts", rule: "no-widen-then-assert", line: 20 },
  { file: "widen-then-assert.ts", rule: "no-widen-then-assert", line: 26 },
  { file: "widen-then-assert.ts", rule: "no-widen-then-assert", line: 33 },
  { file: "widen-then-assert.ts", rule: "no-widen-then-assert", line: 37 },
  { file: "widen-then-assert.ts", rule: "no-widen-then-assert", line: 40 },
  { file: "widen-then-assert.ts", rule: "no-widen-then-assert", line: 44 },
  { file: "widen-then-assert.ts", rule: "no-widen-then-assert", line: 49 },
  { file: "widen-then-assert.ts", rule: "no-widen-then-assert", line: 55 },
  { file: "widen-then-assert.ts", rule: "no-widen-then-assert", line: 62 },
  { file: "widen-then-assert.ts", rule: "no-widen-then-assert", line: 72 },
  { file: "widen-then-assert.ts", rule: "no-widen-then-assert", line: 187 },
  { file: "widen-then-assert.ts", rule: "no-widen-then-assert", line: 194 },
  { file: "widen-then-assert.ts", rule: "no-widen-then-assert", line: 199 },
  { file: "widen-then-assert.ts", rule: "no-widen-then-assert", line: 212 },
  { file: "widen-then-assert.ts", rule: "no-widen-then-assert", line: 224 },
  { file: "widen-then-assert.ts", rule: "no-widen-then-assert", line: 232 },
  { file: "widen-then-assert.ts", rule: "no-widen-then-assert", line: 293 },
  { file: "widen-then-assert.ts", rule: "no-widen-then-assert", line: 300 },
  { file: "widen-then-assert.ts", rule: "no-widen-then-assert", line: 338 },
  { file: "widen-then-assert.ts", rule: "no-widen-then-assert", line: 402 },
  { file: "widen-then-assert.ts", rule: "no-widen-then-assert", line: 406 },
  { file: "widen-then-assert.ts", rule: "no-widen-then-assert", line: 422 },
  { file: "widen-then-assert.ts", rule: "no-widen-then-assert", line: 430 },
  { file: "widen-then-assert.ts", rule: "no-widen-then-assert", line: 456 },
  { file: "widen-then-assert.ts", rule: "no-widen-then-assert", line: 462 },
  { file: "widen-then-assert.ts", rule: "no-widen-then-assert", line: 492 },
  { file: "widen-then-assert.ts", rule: "no-widen-then-assert", line: 494 },
  { file: "widen-then-assert.ts", rule: "no-widen-then-assert", line: 496 },
  { file: "widen-then-assert.ts", rule: "no-widen-then-assert", line: 508 },
  { file: "widen-then-assert.ts", rule: "no-widen-then-assert", line: 544 },
  { file: "widen-then-assert.ts", rule: "no-widen-then-assert", line: 548 },
]

const sortHits = (hits: ReadonlyArray<ParityHit>): ReadonlyArray<ParityHit> =>
  [...hits].sort((a, b) => {
    const fileCmp = a.file.localeCompare(b.file)
    if (fileCmp !== 0) {
      return fileCmp
    }
    const ruleCmp = a.rule.localeCompare(b.rule)
    if (ruleCmp !== 0) {
      return ruleCmp
    }
    return a.line - b.line
  })

const ruleFromBiomeMessage = (message: string): ParityRule | null => {
  if (message.includes("Avoid raw `try/catch` inside `Effect.gen`")) {
    return "no-try-catch-in-effect-gen"
  }
  if (message.includes("exposes `unknown` to its caller")) {
    return "no-unknown-returns"
  }
  if (message.includes("Avoid widening a binding and then asserting it to a narrower type")) {
    return "no-widen-then-assert"
  }
  return null
}

const ruleFromOxlintCode = (code: string | null | undefined): ParityRule | null => {
  const normalized = normalizeOxlintRuleCode(code)
  if (normalized === "anti-slop/no-try-catch-in-effect-gen") {
    return "no-try-catch-in-effect-gen"
  }
  if (normalized === "anti-slop/no-unknown-returns") {
    return "no-unknown-returns"
  }
  if (normalized === "anti-slop/no-widen-then-assert") {
    return "no-widen-then-assert"
  }
  return null
}

const basenameOf = (filePath: string): string | null => {
  const parts = filePath.split(/[/\\]/)
  return parts[parts.length - 1] ?? null
}

const stageParityWorkspace = Effect.fn("antiSlopParity.stageWorkspace")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const fixturesRoot = path.join(PACKAGE_ROOT_DIR, "tests/fixtures/anti-slop-parity")
  const srcDir = path.join(dir, "src")
  yield* fs.makeDirectory(srcDir, { recursive: true })

  for (const fileName of FIXTURE_FILES) {
    const contents = yield* fs.readFileString(path.join(fixturesRoot, fileName))
    yield* fs.writeFileString(path.join(srcDir, fileName), contents)
  }

  const gritRulesDir = path.join(PACKAGE_ROOT_DIR, "tools/biome/anti-slop/rules")
  yield* fs.writeFileString(
    path.join(dir, "biome.json"),
    JSON.stringify(
      {
        root: true,
        plugins: [
          path.join(gritRulesDir, "no-try-catch-in-effect-gen.grit"),
          path.join(gritRulesDir, "no-unknown-returns.grit"),
          path.join(gritRulesDir, "no-widen-then-assert.grit"),
        ],
        formatter: { enabled: false },
        linter: { enabled: true, rules: { preset: "none" } },
      },
      null,
      2,
    ),
  )

  const pluginPath = path.join(PACKAGE_ROOT_DIR, "dist/oxlint/plugin.js")
  yield* fs.writeFileString(
    path.join(dir, ".oxlintrc.json"),
    JSON.stringify(
      {
        jsPlugins: [pluginPath],
        rules: {
          "anti-slop/no-try-catch-in-effect-gen": "error",
          "anti-slop/no-unknown-returns": "error",
          "anti-slop/no-widen-then-assert": "error",
        },
      },
      null,
      2,
    ),
  )
})

const collectBiomeHits = Effect.fn("antiSlopParity.collectBiomeHits")(function* (dir: string) {
  const biome = yield* BiomeService
  const diagnostics = yield* biome.check(dir)
  const hits: Array<ParityHit> = []
  for (const diag of diagnostics) {
    const rule = ruleFromBiomeMessage(diag.message)
    if (rule === null) {
      continue
    }
    const file = basenameOf(diag.filePath)
    if (file === null) {
      continue
    }
    hits.push({ file, rule, line: diag.line })
  }
  return sortHits(hits)
})

const collectOxlintHits = Effect.fn("antiSlopParity.collectOxlintHits")(function* (dir: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const path = yield* Path.Path
  const oxlintBin = path.join(PACKAGE_ROOT_DIR, "node_modules/.bin/oxlint")

  const result = yield* Effect.scoped(
    Effect.gen(function* () {
      const proc = ChildProcess.make(oxlintBin, ["--format=json", "src"], {
        cwd: dir,
        stdin: "ignore",
      })
      const handle = yield* spawner.spawn(proc)
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
          handle.stderr.pipe(Stream.decodeText(), Stream.mkString),
          handle.exitCode,
        ],
        { concurrency: "unbounded" },
      )
      return { stdout, stderr, exitCode: Number(exitCode) }
    }),
  )

  // Oxlint exits non-zero when it reports errors; that is expected for this corpus.
  assert.isTrue(
    result.stdout.trim().length > 0,
    `oxlint produced empty stdout (exit ${result.exitCode}): ${result.stderr}`,
  )

  const report = yield* decodeOxlintReport(result.stdout)
  const hits: Array<ParityHit> = []
  for (const diag of report.diagnostics) {
    const rule = ruleFromOxlintCode(diag.code)
    if (rule === null) {
      continue
    }
    const file = basenameOf(diag.filename)
    const line = diag.labels?.[0]?.span?.line
    if (file === null || line === undefined) {
      continue
    }
    hits.push({ file, rule, line })
  }
  return sortHits(hits)
})

describe("anti-slop Biome ↔ Oxlint parity", () => {
  it.live("flags the same historical try/catch and unknown-return lines under both linters", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "splint-anti-slop-parity-" })
        yield* stageParityWorkspace(dir)

        const biomeHits = yield* collectBiomeHits(dir)
        const oxlintHits = yield* collectOxlintHits(dir)
        const expected = sortHits(EXPECTED_HITS)

        assert.deepStrictEqual(biomeHits, expected)
        assert.deepStrictEqual(oxlintHits, expected)
        assert.deepStrictEqual(biomeHits, oxlintHits)
      }),
    ).pipe(Effect.provide(LiveLayer)),
  )

  it.effect("keeps Biome manifest core anti-slop rule names aligned with the Oxlint plugin", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const manifest = yield* decodeManifest(
        yield* fs.readFileString(path.join(PACKAGE_ROOT_DIR, "biome-manifest.json")),
      )
      const pluginSource = yield* fs.readFileString(
        path.join(PACKAGE_ROOT_DIR, "src/oxlint/plugin.ts"),
      )
      const oxlintConfig = yield* decodeOxlintAntiSlopConfig(
        yield* fs.readFileString(path.join(PACKAGE_ROOT_DIR, "tools/oxlint/anti-slop.json")),
      )

      const biomeCore = [...manifest.plugins.presets["anti-slop"]].sort()
      const oxlintCore = Object.keys(oxlintConfig.rules)
        .filter((key) => key.startsWith("anti-slop/"))
        .map((key) => key.slice("anti-slop/".length))
        .sort()

      assert.deepStrictEqual(biomeCore, oxlintCore)

      for (const ruleName of biomeCore) {
        assert.isTrue(
          pluginSource.includes(`"${ruleName}"`),
          `Oxlint plugin must register core rule ${ruleName}`,
        )
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
