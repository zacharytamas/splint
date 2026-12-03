import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem, Layer, Path } from "effect"
import { BiomeService } from "../src/services/BiomeService.js"

const LiveBiomeLayer = BiomeService.layer.pipe(Layer.provideMerge(NodeServices.layer))

describe("GritQL anti-slop rule refinements", () => {
  it.live("no-chained-type-assertions matches both parenthesized and unparenthesized chains", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const biome = yield* BiomeService
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "slop-graph-rule-chained-" })

        yield* fs.writeFileString(
          path.join(dir, "sample.ts"),
          [
            "export function check(entry: string) {",
            "  const a = (entry as unknown) as number",
            "  const b = entry as unknown as number",
            "  const c = (entry as const) as string",
            "  const d = entry as const as string",
            "  const e = entry as unknown as const",
            "  const f = entry as string",
            "  return [a, b, c, d, e, f]",
            "}",
          ].join("\n"),
        )

        const diagnostics = yield* biome.check(dir)
        const chained = diagnostics.filter(
          (d) => d.ruleId === "anti-slop/no-chained-type-assertions",
        )
        assert.deepStrictEqual(
          chained.map((d) => d.line),
          [2, 3],
        )
      }),
    ).pipe(Effect.provide(LiveBiomeLayer)),
  )

  it.live(
    "no-runtime-typeof skips catch-binding checks and bigint checks while flagging ad-hoc checks",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const biome = yield* BiomeService
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "slop-graph-rule-typeof-" })

          yield* fs.writeFileString(
            path.join(dir, "sample.ts"),
            [
              "export function check(val: unknown, other: unknown): string {",
              '  if (typeof val === "string") return val',
              "  try {",
              '    throw new Error("boom")',
              "  } catch (error) {",
              '    if (typeof error === "object" && error !== null) {',
              "      return String(error)",
              "    }",
              '    if (typeof other === "number") {',
              "      return String(other)",
              "    }",
              "  }",
              "  try {",
              '    throw new Error("boom2")',
              "  } catch (err: unknown) {",
              '    if (typeof err === "string") return err',
              "  } finally {",
              '    if (typeof val === "boolean") {',
              "      void val",
              "    }",
              "  }",
              '  const json = JSON.stringify({ id: 1n }, (_k, v) => (typeof v === "bigint" ? v.toString() : v))',
              '  const checkNot = (v: unknown) => (typeof v !== "bigint" ? String(v) : v.toString())',
              '  return json + ":" + checkNot(val)',
              "}",
            ].join("\n"),
          )

          const diagnostics = yield* biome.check(dir)
          const typeofHits = diagnostics.filter((d) => d.ruleId === "anti-slop/no-runtime-typeof")
          assert.deepStrictEqual(
            typeofHits.map((d) => d.line),
            [2, 9, 18],
          )
        }),
      ).pipe(Effect.provide(LiveBiomeLayer)),
  )

  it.live("no-unknown-returns catches async functions, arrows, methods, and Effect<unknown>", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const biome = yield* BiomeService
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "slop-graph-rule-unknown-" })

        yield* fs.writeFileString(
          path.join(dir, "sample.ts"),
          [
            'import type { Effect } from "effect"',
            "export function syncUnknown(x: string): unknown { return x }",
            "export async function asyncUnknown(x: string): Promise<unknown> { return x }",
            "export const arrowUnknown = (x: string): unknown => x",
            "export const arrowAsyncUnknown = async (x: string): Promise<unknown> => x",
            "export function effectUnknown(x: string): Effect.Effect<unknown, Error> { throw new Error(x) }",
            "export class Reader {",
            "  read(id: string): unknown { return id }",
            "  async fetch(id: string): Promise<unknown> { return id }",
            "  run(id: string): Effect.Effect<unknown, Error, never> { throw new Error(id) }",
            "  ok(id: string): string { return id }",
            "}",
            "export const obj = {",
            "  parse(raw: string): unknown { return raw },",
            "  async load(raw: string): Promise<unknown> { return raw },",
            "  ok(raw: string): string { return raw },",
            "}",
            "export function okEffect(x: unknown): Effect.Effect<string, unknown> { throw new Error(String(x)) }",
          ].join("\n"),
        )

        const diagnostics = yield* biome.check(dir)
        const unknownReturns = diagnostics.filter(
          (d) => d.ruleId === "anti-slop/no-unknown-returns",
        )
        assert.deepStrictEqual(
          unknownReturns.map((d) => d.line),
          [2, 3, 4, 5, 6, 8, 9, 10, 14, 15],
        )
      }),
    ).pipe(Effect.provide(LiveBiomeLayer)),
  )
})
