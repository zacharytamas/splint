import { Context, Effect, Layer, Path } from "effect"
import { ChildProcessSpawner } from "effect/process"
import { GitDiffError } from "../domain.js"
import { normalizePath } from "../handlers.js"
import { formatCommandFailureMessage, runCommandOutput } from "./ProcessRunner.js"

export interface LineRange {
  readonly startLine: number
  readonly endLine: number
}

export interface GitDiffResult {
  readonly changedFiles: ReadonlyArray<string>
  readonly changedLinesByFile: ReadonlyMap<string, ReadonlyArray<LineRange>>
}

const HUNK_HEADER_PATTERN = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/

export const parseUnifiedDiffLines = (
  diffOutput: string,
): ReadonlyMap<string, ReadonlyArray<LineRange>> => {
  const result = new Map<string, Array<LineRange>>()
  let currentFile: string | null = null
  let inHeader = false

  for (const line of diffOutput.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      currentFile = null
      inHeader = true
      continue
    }
    if (inHeader && line.startsWith("+++ b/")) {
      currentFile = normalizePath(line.slice("+++ b/".length).trim())
      if (!result.has(currentFile)) {
        result.set(currentFile, [])
      }
      continue
    }
    if (inHeader && line.startsWith("+++ /dev/null")) {
      currentFile = null
      continue
    }
    if (line.startsWith("@@ ")) {
      inHeader = false
      if (currentFile === null) {
        continue
      }
      const match = HUNK_HEADER_PATTERN.exec(line)
      if (match === null) {
        continue
      }
      const startLine = Number.parseInt(match[1] ?? "0", 10)
      const rawCount = match[2] !== undefined ? Number.parseInt(match[2], 10) : 1
      if (startLine <= 0) {
        continue
      }
      const endLine = rawCount === 0 ? startLine : startLine + rawCount - 1
      const ranges = result.get(currentFile)
      if (ranges !== undefined) {
        ranges.push({ startLine, endLine })
      }
    }
  }

  return result
}

export const rangeOverlaps = (
  startLine: number,
  endLine: number,
  ranges: ReadonlyArray<LineRange>,
): boolean => ranges.some((range) => startLine <= range.endLine && range.startLine <= endLine)

export class GitDiffService extends Context.Service<
  GitDiffService,
  {
    readonly getChangedWorktree: (
      targetDir: string,
      baseRef?: string,
    ) => Effect.Effect<GitDiffResult, GitDiffError>
  }
>()("splint/services/GitDiffService") {
  static readonly layer: Layer.Layer<
    GitDiffService,
    never,
    ChildProcessSpawner.ChildProcessSpawner | Path.Path
  > = Layer.effect(
    GitDiffService,
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const path = yield* Path.Path

      const runGit = Effect.fn("GitDiffService.runGit")(function* (
        cwd: string,
        args: ReadonlyArray<string>,
      ) {
        return yield* runCommandOutput("git", ["-c", "core.quotePath=false", ...args], {
          cwd,
        }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.mapError(
            (err) =>
              new GitDiffError({
                message: err.message,
                stderr: "",
              }),
          ),
        )
      })

      const resolveEmptyTreeHash = Effect.fn("GitDiffService.resolveEmptyTreeHash")(function* (
        cwd: string,
      ): Effect.fn.Return<string, GitDiffError> {
        const out = yield* runGit(cwd, ["hash-object", "-t", "tree", "/dev/null"])
        if (out.exitCode !== 0 || out.stdout.trim().length === 0) {
          const stderr = out.stderr.trim()
          return yield* new GitDiffError({
            message: formatCommandFailureMessage(
              "Failed to compute empty git tree hash for repository with no commits.",
              stderr,
            ),
            stderr,
          })
        }
        return out.stdout.trim()
      })

      const getChangedWorktree = Effect.fn("GitDiffService.getChangedWorktree")(function* (
        targetDir: string,
        baseRef?: string,
      ): Effect.fn.Return<GitDiffResult, GitDiffError> {
        const resolvedDir = path.resolve(targetDir)

        const prefixOut = yield* runGit(resolvedDir, ["rev-parse", "--show-prefix"])
        if (prefixOut.exitCode !== 0) {
          const stderr = prefixOut.stderr.trim()
          return yield* new GitDiffError({
            message: formatCommandFailureMessage(
              `Directory is not inside a git repository: ${resolvedDir}`,
              stderr,
            ),
            stderr,
          })
        }
        const relPrefix = normalizePath(prefixOut.stdout.trim().replace(/\/+$/, ""))

        const toTargetRelative = (repoRelative: string): string | null => {
          const normalized = normalizePath(repoRelative)
          if (relPrefix.length === 0 || relPrefix === ".") {
            return normalized
          }
          if (normalized.startsWith(`${relPrefix}/`)) {
            return normalized.slice(relPrefix.length + 1)
          }
          return null
        }

        const baseDiffFlags = [
          "diff",
          "--unified=0",
          "--no-color",
          "--no-ext-diff",
          "--src-prefix=a/",
          "--dst-prefix=b/",
        ]
        let diffArgs: ReadonlyArray<string>
        if (baseRef !== undefined) {
          diffArgs = [...baseDiffFlags, "--merge-base", baseRef, "--", "."]
        } else {
          const headCheck = yield* runGit(resolvedDir, ["rev-parse", "--verify", "HEAD"])
          if (headCheck.exitCode === 0) {
            diffArgs = [...baseDiffFlags, "HEAD", "--", "."]
          } else {
            const emptyTree = yield* resolveEmptyTreeHash(resolvedDir)
            diffArgs = [...baseDiffFlags, emptyTree, "--", "."]
          }
        }

        const [diffOut, untrackedOut] = yield* Effect.all(
          [
            runGit(resolvedDir, diffArgs),
            runGit(resolvedDir, ["ls-files", "--others", "--exclude-standard", "."]),
          ],
          { concurrency: 2 },
        )

        if (diffOut.exitCode !== 0) {
          const stderr = diffOut.stderr.trim()
          return yield* new GitDiffError({
            message: formatCommandFailureMessage(
              `git diff failed with exit code ${diffOut.exitCode}${baseRef !== undefined ? ` for base "${baseRef}"` : ""}.`,
              stderr,
            ),
            stderr,
          })
        }

        if (untrackedOut.exitCode !== 0) {
          const stderr = untrackedOut.stderr.trim()
          return yield* new GitDiffError({
            message: formatCommandFailureMessage(
              `git ls-files failed with exit code ${untrackedOut.exitCode}.`,
              stderr,
            ),
            stderr,
          })
        }

        const changedLinesByFile = new Map<string, Array<LineRange>>()
        const changedSet = new Set<string>()

        const parsedDiff = parseUnifiedDiffLines(diffOut.stdout)
        for (const [repoRelFile, ranges] of parsedDiff) {
          const targetRel = toTargetRelative(repoRelFile)
          if (targetRel === null) {
            continue
          }
          changedSet.add(targetRel)
          changedLinesByFile.set(targetRel, [...ranges])
        }

        for (const rawLine of untrackedOut.stdout.split(/\r?\n/)) {
          const trimmed = rawLine.trim()
          if (trimmed.length === 0) {
            continue
          }
          const normalized = normalizePath(trimmed)
          changedSet.add(normalized)
          changedLinesByFile.set(normalized, [{ startLine: 1, endLine: Number.MAX_SAFE_INTEGER }])
        }

        return {
          changedFiles: Array.from(changedSet).sort(),
          changedLinesByFile,
        }
      })

      return GitDiffService.of({ getChangedWorktree })
    }),
  )

  static readonly layerMock = (result: GitDiffResult): Layer.Layer<GitDiffService> =>
    Layer.succeed(
      GitDiffService,
      GitDiffService.of({
        getChangedWorktree: () => Effect.succeed(result),
      }),
    )
}
