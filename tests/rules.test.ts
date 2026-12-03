import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem, Layer, Path } from "effect"
import { BiomeService } from "../src/services/BiomeService.js"
import { defaultAntiSlopConfigPath } from "../src/services/ProcessRunner.js"

const LiveBiomeLayer = BiomeService.layer.pipe(Layer.provideMerge(NodeServices.layer))

const makeTempBiomeConfig = Effect.fn("rules.test.makeTempBiomeConfig")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const raw = yield* fs.readFileString(defaultAntiSlopConfigPath())
  const rulesAbsDir = path.resolve(path.dirname(defaultAntiSlopConfigPath()), "rules")
  const rewritten = raw
    .replace('"root": false', '"root": true')
    .replaceAll("./rules/", `${rulesAbsDir}/`)
  const outPath = path.join(dir, "biome.json")
  yield* fs.writeFileString(outPath, rewritten)
  return outPath
})

describe("GritQL anti-slop rules", () => {
  it.live("flags both parenthesized and unparenthesized chained type assertions", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const biome = yield* BiomeService
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "splint-rule-chained-" })
        const srcDir = path.join(dir, "src")
        yield* fs.makeDirectory(srcDir, { recursive: true })
        yield* makeTempBiomeConfig(dir)

        yield* fs.writeFileString(
          path.join(srcDir, "casts.ts"),
          [
            "export const unparen = (v: unknown) => v as unknown as number",
            "export const paren = (v: unknown) => (v as unknown) as number",
            'export const constSafe = () => ("ok" as const) as string',
          ].join("\n"),
        )

        const diagnostics = yield* biome.check(dir)
        const chainedLines = diagnostics
          .filter((d) => d.message.includes("assertion chain discards type evidence"))
          .map((d) => d.line)
          .sort((a, b) => a - b)

        assert.deepStrictEqual(chainedLines, [1, 2])
      }),
    ).pipe(Effect.provide(LiveBiomeLayer)),
  )

  it.live(
    "skips typeof on catch clause bindings and bigint comparisons while flagging ad-hoc typeof",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const biome = yield* BiomeService
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "splint-rule-typeof-" })
          const srcDir = path.join(dir, "src")
          yield* fs.makeDirectory(srcDir, { recursive: true })
          yield* makeTempBiomeConfig(dir)

          yield* fs.writeFileString(
            path.join(srcDir, "checks.ts"),
            [
              "export function handleCatch(fn: () => void): string {",
              "  try {",
              "    fn()",
              '    return "ok"',
              "  } catch (error) {",
              '    return typeof error === "object" && error !== null ? "obj" : String(error)',
              "  }",
              "}",
              "export const stringifyBigInt = (v: unknown) =>",
              '  JSON.stringify(v, (_, val) => (typeof val === "bigint" ? String(val) + "n" : val))',
              "export function adHocCheck(candidate: unknown): number {",
              '  return typeof candidate === "number" ? candidate : 0',
              "}",
            ].join("\n"),
          )

          const diagnostics = yield* biome.check(dir)
          const typeofLines = diagnostics
            .filter((d) => d.message.includes("`typeof` check narrows a representation"))
            .map((d) => d.line)

          assert.deepStrictEqual(typeofLines, [12])
        }),
      ).pipe(Effect.provide(LiveBiomeLayer)),
  )

  it.live("flags async functions, methods, and Effect.Effect<unknown, ...> returns", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const biome = yield* BiomeService
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "splint-rule-unknown-" })
        const srcDir = path.join(dir, "src")
        yield* fs.makeDirectory(srcDir, { recursive: true })
        yield* makeTempBiomeConfig(dir)

        yield* fs.writeFileString(
          path.join(srcDir, "returns.ts"),
          [
            'import { Effect } from "effect"',
            "export async function loadAsync(): Promise<unknown> { return 1 }",
            "export const arrowAsync = async (): Promise<unknown> => 2",
            "export const loadEffect = (): Effect.Effect<unknown> => Effect.succeed(3)",
            "export class Loader { fetch(): unknown { return 4 } }",
            "export const safeTry = (raw: string) => Effect.try({ try: (): unknown => JSON.parse(raw), catch: String })",
            "export const safeTryGeneric = (raw: string) => Effect.try<unknown, string>({ try: (): unknown => JSON.parse(raw), catch: String })",
            "export const leakyInnerTry = (raw: string) => Effect.try({ try: () => { const inner = (): unknown => JSON.parse(raw); return inner() }, catch: String })",
            "export const safeJsonHardening = (raw: string) => JSON.parse(raw) as unknown",
            "export const unsafeJsonCast = (raw: string) => JSON.parse(raw) as { id: string }",
          ].join("\n"),
        )

        const diagnostics = yield* biome.check(dir)
        const unknownReturnLines = diagnostics
          .filter((d) => d.message.includes("exposes `unknown` to its caller"))
          .map((d) => d.line)
          .sort((a, b) => a - b)

        assert.deepStrictEqual(unknownReturnLines, [2, 3, 4, 5, 8])

        const jsonParseLines = diagnostics
          .filter((d) => d.message.includes("Avoid asserting `JSON.parse(...)` directly"))
          .map((d) => d.line)
          .sort((a, b) => a - b)

        assert.deepStrictEqual(jsonParseLines, [10])
      }),
    ).pipe(Effect.provide(LiveBiomeLayer)),
  )
})
