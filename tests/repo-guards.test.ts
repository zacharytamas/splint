import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem, Layer, Path } from "effect"
import { BiomeService } from "../src/services/BiomeService.js"
import { PACKAGE_ROOT_DIR, runCommandOutput } from "../src/services/ProcessRunner.js"

const LiveBiomeLayer = BiomeService.layer.pipe(Layer.provideMerge(NodeServices.layer))

const makeTempRepoGuardConfig = Effect.fn("repo-guards.test.makeTempRepoGuardConfig")(function* (
  dir: string,
  pluginRelPath: string,
) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const pluginAbs = path.resolve(PACKAGE_ROOT_DIR, pluginRelPath)
  const outPath = path.join(dir, "biome.json")
  yield* fs.writeFileString(
    outPath,
    JSON.stringify(
      {
        root: true,
        plugins: [pluginAbs],
        formatter: { enabled: false },
        linter: { enabled: true, rules: { preset: "none" } },
      },
      null,
      2,
    ),
  )
  return outPath
})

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

  it.live(
    "no-legacy-hydrate-api flags removed hydrateFromBiomeJson and hydrateFromLinterJson symbols",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const biome = yield* BiomeService
          const dir = yield* fs.makeTempDirectoryScoped({
            prefix: "splint-repo-guard-legacy-api-",
          })
          const pluginAbs = path.resolve(
            PACKAGE_ROOT_DIR,
            "tools/biome/repo-guards/rules/no-legacy-hydrate-api.grit",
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
          yield* fs.writeFileString(
            path.join(dir, "src", "pipeline.ts"),
            [
              "export const hydrateFromBiomeJson = () => null",
              "export const hydrateFromLinterJson = () => null",
              "export const enrichFromLinterJson = () => null",
            ].join("\n"),
          )

          const diagnostics = yield* biome.check(dir)
          const hits = diagnostics
            .filter((d) => d.message.includes("enrichFromLinterJson"))
            .map((d) => ({ file: d.filePath, line: d.line }))
            .sort((a, b) => a.line - b.line)

          assert.deepStrictEqual(hits, [
            { file: "src/pipeline.ts", line: 1 },
            { file: "src/pipeline.ts", line: 2 },
          ])
        }),
      ).pipe(Effect.provide(LiveBiomeLayer)),
  )

  it.live(
    "require-formatted-command-stderr flags dropped stderr and accepts formatCommandFailureMessage",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const biome = yield* BiomeService
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "splint-repo-guard-stderr-" })
          yield* makeTempRepoGuardConfig(
            dir,
            "tools/biome/repo-guards/rules/require-formatted-command-stderr.grit",
          )

          // Recreates the pre-0628ffd GitDiffService shape that stored stderr but omitted it from message.
          yield* fs.writeFileString(
            path.join(dir, "errors.ts"),
            [
              "declare const out: { stderr: string }",
              "declare const formatCommandFailureMessage: (summary: string, stderr: string) => string",
              "declare class GitDiffError {",
              "  constructor(args: { message: string; stderr: string })",
              "}",
              "export const buggy = new GitDiffError({",
              '  message: "git diff failed with exit code 1.",',
              "  stderr: out.stderr.trim(),",
              "})",
              "export const fixed = new GitDiffError({",
              "  message: formatCommandFailureMessage(",
              '    "git diff failed with exit code 1.",',
              "    out.stderr.trim(),",
              "  ),",
              "  stderr: out.stderr.trim(),",
              "})",
              "export const emptyOk = new GitDiffError({",
              '  message: "spawn failed",',
              '  stderr: "",',
              "})",
            ].join("\n"),
          )

          const diagnostics = yield* biome.check(dir)
          const lines = diagnostics
            .filter((d) => d.message.includes("formatCommandFailureMessage"))
            .map((d) => d.line)
            .sort((a, b) => a - b)

          assert.deepStrictEqual(lines, [6])
        }),
      ).pipe(Effect.provide(LiveBiomeLayer)),
  )

  it.live(
    "pre-commit hook symlinks tools/biome/repo-guards when checking partially staged files",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "splint-precommit-partial-" })

          yield* fs.makeDirectory(path.join(dir, "src"), { recursive: true })
          yield* fs.makeDirectory(path.join(dir, "tools", "biome"), { recursive: true })
          yield* fs.symlink(
            path.join(PACKAGE_ROOT_DIR, "node_modules"),
            path.join(dir, "node_modules"),
          )
          yield* fs.symlink(
            path.join(PACKAGE_ROOT_DIR, "tools", "biome", "anti-slop"),
            path.join(dir, "tools", "biome", "anti-slop"),
          )
          yield* fs.symlink(
            path.join(PACKAGE_ROOT_DIR, "tools", "biome", "repo-guards"),
            path.join(dir, "tools", "biome", "repo-guards"),
          )

          const biomeConfig = yield* fs.readFileString(path.join(PACKAGE_ROOT_DIR, "biome.json"))
          yield* fs.writeFileString(path.join(dir, "biome.json"), biomeConfig)

          const hookScript = path.join(PACKAGE_ROOT_DIR, ".githooks", "pre-commit")
          const runGit = (args: ReadonlyArray<string>) =>
            runCommandOutput("git", args, { cwd: dir })

          assert.strictEqual((yield* runGit(["init"])).exitCode, 0)
          assert.strictEqual(
            (yield* runGit(["config", "user.email", "test@example.com"])).exitCode,
            0,
          )
          assert.strictEqual((yield* runGit(["config", "user.name", "Splint Test"])).exitCode, 0)

          const targetFile = path.join(dir, "src", "pipeline.ts")
          yield* fs.writeFileString(targetFile, "export const ok = 1\n")
          assert.strictEqual((yield* runGit(["add", "src/pipeline.ts"])).exitCode, 0)
          assert.strictEqual((yield* runGit(["commit", "-m", "initial"])).exitCode, 0)

          // Stage a repo-guard violation, then modify the working tree so the file is partially staged.
          yield* fs.writeFileString(
            targetFile,
            "export const hydrateFromLinterJson = (): number => 1\n",
          )
          assert.strictEqual((yield* runGit(["add", "src/pipeline.ts"])).exitCode, 0)
          yield* fs.writeFileString(
            targetFile,
            "export const hydrateFromLinterJson = (): number => 1\nexport const unstaged = 2\n",
          )

          const failingHook = yield* runCommandOutput("bash", [hookScript], { cwd: dir })
          assert.notStrictEqual(failingHook.exitCode, 0)
          const combinedFail = `${failingHook.stdout}\n${failingHook.stderr}`
          assert.isTrue(combinedFail.includes("enrichFromLinterJson"))

          // Replace staged content with clean code while still partially staged; hook should pass.
          yield* fs.writeFileString(
            targetFile,
            "export const enrichFromLinterJson = (): number => 1\n",
          )
          assert.strictEqual((yield* runGit(["add", "src/pipeline.ts"])).exitCode, 0)
          yield* fs.writeFileString(
            targetFile,
            "export const enrichFromLinterJson = (): number => 1\nexport const unstaged = 2\n",
          )

          const passingHook = yield* runCommandOutput("bash", [hookScript], { cwd: dir })
          assert.strictEqual(passingHook.exitCode, 0)
        }),
      ).pipe(Effect.provide(LiveBiomeLayer)),
  )
})
