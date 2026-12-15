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
  it.live("flags chained `as` and angle-bracket type assertions, including mixed forms", () =>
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
            "export const unparen = (v: unknown) => v as unknown as number", // 1 FLAG
            "export const paren = (v: unknown) => (v as unknown) as number", // 2 FLAG
            "export const angle = (v: unknown) => <number><unknown>v", // 3 FLAG (TSTypeAssertion)
            "export const mixedAsOuter = (v: unknown) => (<unknown>v) as number", // 4 FLAG
            "export const mixedAngleOuter = (v: unknown) => <number>(v as unknown)", // 5 FLAG
            "export const deepParens = (v: unknown) => ((((v)))) as unknown as number", // 6 FLAG
            'export const constSafe = () => ("ok" as const) as string', // 7 SKIP
          ].join("\n"),
        )

        const diagnostics = yield* biome.check(dir)
        const chainedLines = diagnostics
          .filter((d) => d.message.includes("assertion chain discards type evidence"))
          .map((d) => d.line)
          .sort((a, b) => a - b)

        assert.deepStrictEqual(chainedLines, [1, 2, 3, 4, 5, 6])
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

  it.live(
    "flags exported unknown returns while skipping private helpers, inner closures, and Effect.try thunks",
    () =>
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
              'import { Effect } from "effect"', // 1
              "export async function loadAsync(): Promise<unknown> { return 1 }", // 2 FLAG
              "export const arrowAsync = async (): Promise<unknown> => 2", // 3 FLAG
              "export const loadEffect = (): Effect.Effect<unknown> => Effect.succeed(3)", // 4 FLAG
              "export class Loader {", // 5
              "  fetch(): unknown { return 4 }", // 6 FLAG
              "  private internal(): unknown { return 5 }", // 7 SKIP
              "  #secret(): unknown { return 6 }", // 8 SKIP
              "  public pubField = (): unknown => 10", // 9 FLAG
              "  private privField = (): unknown => 11", // 10 SKIP (class field parity with Oxlint plugin)
              "  protected protField = (): unknown => 12", // 11 SKIP
              "  #hashField = (): unknown => 13", // 12 SKIP
              "}", // 13
              "function privateHelper(): unknown { return 7 }", // 14 SKIP
              "export function outer(): string { const inner = (): unknown => 8; return String(inner()) }", // 15 SKIP
              "function lateExport(): unknown { return 9 }", // 16 FLAG
              "export { lateExport }", // 17
              "export const safeTry = (raw: string) => Effect.try({ try: (): unknown => JSON.parse(raw), catch: String })", // 18 SKIP
              "export const safeTryGeneric = (raw: string) => Effect.try<unknown, string>({ try: (): unknown => JSON.parse(raw), catch: String })", // 19 SKIP
              "export const safeJsonHardening = (raw: string) => JSON.parse(raw) as unknown", // 20 SKIP
              "export const unsafeJsonCast = (raw: string) => JSON.parse(raw) as { id: string }", // 21 FLAG json-parse
              "export const unsafeJsonAngle = (raw: string) => <{ id: string }>JSON.parse(raw)", // 22 FLAG angle json-parse
              "void privateHelper", // 23
            ].join("\n"),
          )

          const diagnostics = yield* biome.check(dir)
          const unknownReturnLines = diagnostics
            .filter((d) => d.message.includes("exposes `unknown` to its caller"))
            .map((d) => d.line)
            .sort((a, b) => a - b)

          assert.deepStrictEqual(unknownReturnLines, [2, 3, 4, 6, 9, 16])

          const jsonParseLines = diagnostics
            .filter((d) => d.message.includes("Avoid asserting `JSON.parse(...)` directly"))
            .map((d) => d.line)
            .sort((a, b) => a - b)

          assert.deepStrictEqual(jsonParseLines, [21, 22])
        }),
      ).pipe(Effect.provide(LiveBiomeLayer)),
  )

  it.live("flags raw try/catch inside Effect.gen / Effect.fn but skips Effect.try thunks", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const biome = yield* BiomeService
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "splint-rule-trycatch-" })
        const srcDir = path.join(dir, "src")
        yield* fs.makeDirectory(srcDir, { recursive: true })
        yield* makeTempBiomeConfig(dir)

        yield* fs.writeFileString(
          path.join(srcDir, "effects.ts"),
          [
            'import { Effect } from "effect"', // 1
            "export const inGen = Effect.gen(function* () {", // 2
            "  try { return 1 } catch { return 2 }", // 3 FLAG
            "})", // 4
            'export const inFn = Effect.fn("x")(function* () {', // 5
            "  try { return 1 } catch { return 2 }", // 6 FLAG
            "})", // 7
            "export const inUnnamedFn = Effect.fn(function* () {", // 8
            "  try { return 1 } catch { return 2 }", // 9 FLAG (unnamed Effect.fn)
            "})", // 10
            "export const inFnUntraced = Effect.fnUntraced(function* () {", // 11
            "  try { return 1 } catch { return 2 }", // 12 FLAG (Effect.fnUntraced)
            "})", // 13
            "export const nestedTryBoundary = Effect.gen(function* () {", // 14
            "  return yield* Effect.try(() => {", // 15
            "    try { return 1 } catch { return 2 }", // 16 SKIP (inside Effect.try)
            "  })", // 17
            "})", // 18
            "export const bareTry = Effect.try(() => {", // 19
            "  try { return 1 } catch { return 2 }", // 20 SKIP (not inside Effect.gen)
            "})", // 21
          ].join("\n"),
        )

        const diagnostics = yield* biome.check(dir)
        const lines = diagnostics
          .filter((d) => d.message.includes("Avoid raw `try/catch` inside `Effect.gen`"))
          .map((d) => d.line)
          .sort((a, b) => a - b)

        assert.deepStrictEqual(lines, [3, 6, 9, 12])
      }),
    ).pipe(Effect.provide(LiveBiomeLayer)),
  )

  it.live(
    "flags widen-then-assert bindings and new Biome native boundary rules via defaultAntiSlopConfigPath",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const biome = yield* BiomeService
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "splint-rule-widen-native-" })
          const srcDir = path.join(dir, "src")
          yield* fs.makeDirectory(srcDir, { recursive: true })
          yield* makeTempBiomeConfig(dir)

          yield* fs.writeFileString(
            path.join(srcDir, "cases.ts"),
            [
              "interface Foo { readonly id: string }", // 1
              "export function constWide(v: string): Foo {", // 2
              "  const u: unknown = v", // 3
              "  return u as Foo", // 4 FLAG widen-then-assert
              "}", // 5
              "export function letWide(v: string): Foo {", // 6
              "  let u: unknown = v", // 7
              "  return u as Foo", // 8 FLAG widen-then-assert
              "}", // 9
              "export function initWide(v: string): Foo {", // 10
              "  const u = v as unknown", // 11
              "  return u as Foo", // 12 FLAG widen-then-assert
              "}", // 13
              "export function paramAllowed(u: unknown): Foo {", // 14
              "  return u as Foo", // 15 SKIP widen-then-assert
              "}", // 16
              "export function validatedNarrow(raw: string): string {", // 17
              "  const u: unknown = JSON.parse(raw)", // 18
              '  return typeof u === "string" ? u : ""', // 19 SKIP widen-then-assert
              "}", // 20
              "// @ts-ignore", // 21 FLAG noTsIgnore
              'export const ignoredNum: number = "bad"', // 22
              "export async function loopAwait(items: ReadonlyArray<string>): Promise<void> {", // 23
              "  for (const item of items) {", // 24
              "    await Promise.resolve(item)", // 25 FLAG noAwaitInLoops
              "  }", // 26
              "}", // 27
              "export function uselessCatch(fn: () => string): string {", // 28
              "  try {", // 29
              "    return fn()", // 30
              "  } catch (err) {", // 31
              "    throw err", // 32 FLAG noUselessCatch
              "  }", // 33
              "}", // 34
              "export function missingCause(fn: () => string): string {", // 35
              "  try {", // 36
              "    return fn()", // 37
              "  } catch (_err) {", // 38
              '    throw new Error("failed")', // 39 FLAG useErrorCause
              "  }", // 40
              "}", // 41
            ].join("\n"),
          )

          const diagnostics = yield* biome.check(dir)
          const widenLines = diagnostics
            .filter((d) =>
              d.message.includes(
                "Avoid widening a binding and then asserting it to a narrower type",
              ),
            )
            .map((d) => d.line)
            .sort((a, b) => a - b)
          assert.deepStrictEqual(widenLines, [4, 8, 12])

          const categories = new Set(diagnostics.map((d) => d.category))
          assert.isTrue(categories.has("lint/suspicious/noTsIgnore"))
          assert.isTrue(categories.has("lint/performance/noAwaitInLoops"))
          assert.isTrue(categories.has("lint/complexity/noUselessCatch"))
          assert.isTrue(categories.has("lint/style/useErrorCause"))
        }),
      ).pipe(Effect.provide(LiveBiomeLayer)),
  )
})
