import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem, Layer, Path } from "effect"
import { GitDiffError } from "../src/domain.js"
import { GitDiffService, parseUnifiedDiffLines } from "../src/services/GitDiffService.js"
import { formatCommandFailureMessage, runCommandOutput } from "../src/services/ProcessRunner.js"

const LiveGitLayer = GitDiffService.layer.pipe(Layer.provideMerge(NodeServices.layer))

const git = (cwd: string, args: ReadonlyArray<string>) =>
  runCommandOutput("git", args, { cwd }).pipe(
    Effect.filterOrFail(
      (out) => out.exitCode === 0,
      (out) => {
        const stderr = out.stderr
        return new GitDiffError({
          message: formatCommandFailureMessage(
            `git ${args.join(" ")} failed with exit code ${out.exitCode}`,
            stderr,
          ),
          stderr,
        })
      },
    ),
  )

describe("GitDiffService real git integration", () => {
  it.live("handles fresh repos with no commits yet, staged files, and untracked files", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const gitDiff = yield* GitDiffService
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "splint-git-nocommit-" })

        yield* git(dir, ["init", "-q"])
        yield* fs.writeFileString(path.join(dir, "staged.ts"), "export const a = 1\n")
        yield* git(dir, ["add", "staged.ts"])
        yield* fs.writeFileString(path.join(dir, "untracked.ts"), "export const b = 2\n")

        const result = yield* gitDiff.getChangedWorktree(dir)
        assert.deepStrictEqual(result.changedFiles, ["staged.ts", "untracked.ts"])
        assert.isTrue((result.changedLinesByFile.get("staged.ts")?.length ?? 0) > 0)
        assert.isTrue((result.changedLinesByFile.get("untracked.ts")?.length ?? 0) > 0)
      }),
    ).pipe(Effect.provide(LiveGitLayer)),
  )

  it.live("fails with GitDiffError on an invalid --base ref instead of returning empty", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const gitDiff = yield* GitDiffService
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "splint-git-badbase-" })

        yield* git(dir, ["init", "-q"])
        yield* git(dir, ["config", "user.email", "test@example.com"])
        yield* git(dir, ["config", "user.name", "Test"])
        yield* fs.writeFileString(path.join(dir, "a.ts"), "export const a = 1\n")
        yield* git(dir, ["add", "a.ts"])
        yield* git(dir, ["commit", "-qm", "init"])

        const outcome = yield* gitDiff.getChangedWorktree(dir, "nonexistent-ref").pipe(
          Effect.match({
            onFailure: (err) => err._tag,
            onSuccess: () => "ok",
          }),
        )
        assert.strictEqual(outcome, "GitDiffError")
      }),
    ).pipe(Effect.provide(LiveGitLayer)),
  )

  it.live(
    "includes uncommitted edits and untracked files when --base is set and scopes subdirs",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const gitDiff = yield* GitDiffService
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "splint-git-base-" })
          const pkgDir = path.join(dir, "packages", "a")
          yield* fs.makeDirectory(pkgDir, { recursive: true })

          yield* git(dir, ["init", "-q"])
          yield* git(dir, ["config", "user.email", "test@example.com"])
          yield* git(dir, ["config", "user.name", "Test"])
          yield* fs.writeFileString(path.join(pkgDir, "index.ts"), "export const a = 1\n")
          yield* git(dir, ["add", "."])
          yield* git(dir, ["commit", "-qm", "base"])

          yield* fs.writeFileString(
            path.join(pkgDir, "index.ts"),
            "export const a = 1\nexport const b = 2\n",
          )
          yield* fs.writeFileString(path.join(pkgDir, "new.ts"), "export const c = 3\n")

          const result = yield* gitDiff.getChangedWorktree(pkgDir, "HEAD")
          assert.deepStrictEqual(result.changedFiles, ["index.ts", "new.ts"])
          assert.deepStrictEqual(result.changedLinesByFile.get("index.ts"), [
            { startLine: 2, endLine: 2 },
          ])
        }),
      ).pipe(Effect.provide(LiveGitLayer)),
  )

  it.effect("does not mistake added source lines starting with ++ b/ for diff file headers", () =>
    Effect.sync(() => {
      const diff = [
        "diff --git a/src/real.ts b/src/real.ts",
        "index 1111111..2222222 100644",
        "--- a/src/real.ts",
        "+++ b/src/real.ts",
        "@@ -1,0 +2,2 @@",
        "+++ b/fake.ts",
        "+const x = 1",
      ].join("\n")

      const byFile = parseUnifiedDiffLines(diff)
      assert.isTrue(byFile.has("src/real.ts"))
      assert.isFalse(byFile.has("fake.ts"))
    }),
  )
})
