import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem, Path } from "effect"
import { resolveBinaryUpwards } from "../src/services/ProcessRunner.js"

describe("ProcessRunner binary resolution", () => {
  it.live("finds binaries hoisted in ancestor node_modules/.bin (npm/yarn and pnpm layouts)", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "splint-bin-resolve-" })

        const hoistedBinDir = path.join(root, "node_modules", ".bin")
        const hoistedBin = path.join(hoistedBinDir, "biome")
        const installedPkgDir = path.join(root, "node_modules", "@zacharytamas", "splint")

        yield* fs.makeDirectory(hoistedBinDir, { recursive: true })
        yield* fs.makeDirectory(installedPkgDir, { recursive: true })
        yield* fs.writeFileString(hoistedBin, "#!/usr/bin/env sh\n")

        const resolved = yield* resolveBinaryUpwards(installedPkgDir, "biome")
        assert.strictEqual(resolved, hoistedBin)
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live("prefers a closer node_modules/.bin binary over an ancestor", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "splint-bin-closest-" })

        const ancestorBinDir = path.join(root, "node_modules", ".bin")
        const nestedPkgDir = path.join(root, "packages", "app")
        const nestedBinDir = path.join(nestedPkgDir, "node_modules", ".bin")
        const nestedBin = path.join(nestedBinDir, "biome")

        yield* fs.makeDirectory(ancestorBinDir, { recursive: true })
        yield* fs.makeDirectory(nestedBinDir, { recursive: true })
        yield* fs.writeFileString(path.join(ancestorBinDir, "biome"), "#!/usr/bin/env sh\n")
        yield* fs.writeFileString(nestedBin, "#!/usr/bin/env sh\n")

        const resolved = yield* resolveBinaryUpwards(nestedPkgDir, "biome")
        assert.strictEqual(resolved, nestedBin)
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  )
})
