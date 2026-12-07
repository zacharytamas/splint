import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem, Layer, Path } from "effect"
import { BiomeService } from "../src/services/BiomeService.js"
import { PACKAGE_ROOT_DIR } from "../src/services/ProcessRunner.js"

const LiveBiomeLayer = BiomeService.layer.pipe(Layer.provideMerge(NodeServices.layer))

describe("repo-guard GritQL rules", () => {
  it.live(
    "no-hardcoded-linter-wording flags Biome-only exemption copy from pre-830ce8f presets",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const biome = yield* BiomeService
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "splint-repo-guard-wording-" })
          const pluginAbs = path.resolve(
            PACKAGE_ROOT_DIR,
            "tools/biome/repo-guards/rules/no-hardcoded-linter-wording.grit",
          )

          yield* fs.writeFileString(
            path.join(dir, "biome.json"),
            JSON.stringify(
              {
                root: true,
                plugins: [],
                overrides: [
                  {
                    includes: ["presets/**"],
                    plugins: [pluginAbs],
                  },
                ],
                formatter: { enabled: false },
                linter: { enabled: true, rules: { preset: "none" } },
              },
              null,
              2,
            ),
          )

          yield* fs.makeDirectory(path.join(dir, "presets"), { recursive: true })
          // Recreates the hardcoded biome.json exemption strings fixed in 830ce8f (#3).
          yield* fs.writeFileString(
            path.join(dir, "presets", "antiSlop.ts"),
            [
              "export const buggy =",
              '  "prefer a scoped exemption in `biome.json` `overrides` + `splint.config.ts`"',
              'export const alsoBuggy = "never silence with // biome-ignore"',
              "export const ok = meta.exemptionConfig",
            ].join("\n"),
          )
          yield* fs.writeFileString(
            path.join(dir, "domain.ts"),
            'export const allowedHere = "`biome.json` overrides"',
          )

          const diagnostics = yield* biome.check(dir)
          const hits = diagnostics
            .filter((d) => d.message.includes("resolveLinterMetadata"))
            .map((d) => ({ file: d.filePath, line: d.line }))
            .sort((a, b) => a.line - b.line)

          assert.deepStrictEqual(hits, [
            { file: "presets/antiSlop.ts", line: 2 },
            { file: "presets/antiSlop.ts", line: 3 },
          ])
        }),
      ).pipe(Effect.provide(LiveBiomeLayer)),
  )

  it.live("no-legacy-biome-hydrate-api flags the pre-42c64e4 hydrateFromBiomeJson symbol", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const biome = yield* BiomeService
        const dir = yield* fs.makeTempDirectoryScoped({
          prefix: "splint-repo-guard-biome-hydrate-",
        })
        const pluginAbs = path.resolve(
          PACKAGE_ROOT_DIR,
          "tools/biome/repo-guards/rules/no-legacy-biome-hydrate-api.grit",
        )

        yield* fs.writeFileString(
          path.join(dir, "biome.json"),
          JSON.stringify(
            {
              root: true,
              plugins: [],
              overrides: [
                {
                  includes: ["src/**"],
                  plugins: [pluginAbs],
                },
              ],
              formatter: { enabled: false },
              linter: { enabled: true, rules: { preset: "none" } },
            },
            null,
            2,
          ),
        )

        yield* fs.makeDirectory(path.join(dir, "src"), { recursive: true })
        // Recreates the Biome-only hydrate API removed after CLI migrated in 42c64e4 (#1).
        yield* fs.writeFileString(
          path.join(dir, "src", "pipeline.ts"),
          [
            "export const hydrateFromBiomeJson = () => null",
            "export const hydrateFromLinterJson = () => null",
          ].join("\n"),
        )

        const diagnostics = yield* biome.check(dir)
        const hits = diagnostics
          .filter((d) => d.message.includes("hydrateFromLinterJson"))
          .map((d) => ({ file: d.filePath, line: d.line }))

        assert.deepStrictEqual(hits, [{ file: "src/pipeline.ts", line: 1 }])
      }),
    ).pipe(Effect.provide(LiveBiomeLayer)),
  )
})
