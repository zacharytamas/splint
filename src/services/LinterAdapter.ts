import { Effect, FileSystem, Path } from "effect"
import type { ChildProcessSpawner } from "effect/process"
import { type LintDiagnostic, LinterError, type LinterKind } from "../domain.js"
import { normalizePath } from "../handlers.js"
import {
  formatCommandFailureMessage,
  PACKAGE_ROOT_DIR,
  resolveBinaryUpwards,
  runCommandOutput,
} from "./ProcessRunner.js"

export interface LinterTargetConfig {
  readonly name: LinterKind
  readonly configPath?: string | undefined
  readonly typeAware?: boolean | undefined
}

export interface LinterAdapter {
  readonly kind: LinterKind
  readonly displayName: string
  readonly binaryName: string
  readonly configCandidates: ReadonlyArray<string>
  readonly buildArgs: (
    target: LinterTargetConfig,
    files: ReadonlyArray<string> | undefined,
    path: Path.Path,
  ) => ReadonlyArray<string> | null
  readonly parseJson: (
    rawJson: string,
    targetDir: string,
    options?: { readonly inputBaseDir?: string | undefined },
  ) => Effect.Effect<ReadonlyArray<LintDiagnostic>, LinterError, FileSystem.FileSystem | Path.Path>
}

export const findConfigUpwards = Effect.fn("LinterAdapter.findConfigUpwards")(function* (
  targetDir: string,
  candidates: ReadonlyArray<string>,
): Effect.fn.Return<string | null, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  let current = path.resolve(targetDir)

  while (true) {
    for (const fileName of candidates) {
      const candidatePath = path.join(current, fileName)
      const exists = yield* fs.exists(candidatePath).pipe(Effect.orElseSucceed(() => false))
      if (exists) {
        return candidatePath
      }
    }
    const gitPath = path.join(current, ".git")
    const atRepoRoot = yield* fs.exists(gitPath).pipe(Effect.orElseSucceed(() => false))
    if (atRepoRoot) {
      return null
    }
    const parent = path.dirname(current)
    if (parent === current) {
      return null
    }
    current = parent
  }
})

export interface ResolvedBinary {
  readonly path: string
  readonly source: "repo" | "bundled" | "PATH"
}

export const resolveRepoBinaryWithSource = Effect.fn("LinterAdapter.resolveRepoBinaryWithSource")(
  function* (
    targetDir: string,
    binaryName: string,
  ): Effect.fn.Return<ResolvedBinary, never, FileSystem.FileSystem | Path.Path> {
    const repoBinary = yield* resolveBinaryUpwards(targetDir, binaryName)
    if (repoBinary !== null) {
      return { path: repoBinary, source: "repo" }
    }
    const bundledBinary = yield* resolveBinaryUpwards(PACKAGE_ROOT_DIR, binaryName)
    if (bundledBinary !== null) {
      return { path: bundledBinary, source: "bundled" }
    }
    return { path: binaryName, source: "PATH" }
  },
)

export const resolveRepoBinary = Effect.fn("LinterAdapter.resolveRepoBinary")(function* (
  targetDir: string,
  binaryName: string,
): Effect.fn.Return<string, never, FileSystem.FileSystem | Path.Path> {
  const resolved = yield* resolveRepoBinaryWithSource(targetDir, binaryName)
  return resolved.path
})

export const resolveDiagnosticPath = Effect.fn("LinterAdapter.resolveDiagnosticPath")(function* (
  rawFilePath: string,
  resolvedTarget: string,
  resolvedInputBase: string,
): Effect.fn.Return<
  { readonly absolutePath: string; readonly relativePath: string },
  never,
  FileSystem.FileSystem | Path.Path
> {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  let absolutePath: string
  if (path.isAbsolute(rawFilePath)) {
    absolutePath = rawFilePath
  } else if (resolvedInputBase !== resolvedTarget) {
    const fromInputBase = path.resolve(resolvedInputBase, rawFilePath)
    const existsFromBase = yield* fs.exists(fromInputBase).pipe(Effect.orElseSucceed(() => false))
    absolutePath = existsFromBase ? fromInputBase : path.resolve(resolvedTarget, rawFilePath)
  } else {
    absolutePath = path.resolve(resolvedTarget, rawFilePath)
  }

  return {
    absolutePath,
    relativePath: normalizePath(path.relative(resolvedTarget, absolutePath)),
  }
})

export const runLinterAdapter = Effect.fn("LinterAdapter.runLinterAdapter")(function* (
  adapter: LinterAdapter,
  targetDir: string,
  target: LinterTargetConfig,
  files?: ReadonlyArray<string>,
): Effect.fn.Return<
  ReadonlyArray<LintDiagnostic>,
  LinterError,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const path = yield* Path.Path
  const resolvedTarget = path.resolve(targetDir)
  const args = adapter.buildArgs(target, files, path)
  if (args === null) {
    return []
  }

  const binaryPath = yield* resolveRepoBinary(resolvedTarget, adapter.binaryName)
  const result = yield* runCommandOutput(binaryPath, args, { cwd: resolvedTarget }).pipe(
    Effect.mapError(
      (err) =>
        new LinterError({
          linter: adapter.kind,
          message: err.message,
          exitCode: null,
          stderr: "",
        }),
    ),
  )

  const trimmedStdout = result.stdout.trim()
  const trimmedStderr = result.stderr.trim()
  if (trimmedStdout.length === 0) {
    if (result.exitCode === 0) {
      return []
    }
    return yield* new LinterError({
      linter: adapter.kind,
      message: formatCommandFailureMessage(
        `${adapter.displayName} (${binaryPath}) produced no JSON output (exit code ${result.exitCode}).`,
        trimmedStderr,
      ),
      exitCode: result.exitCode,
      stderr: trimmedStderr,
    })
  }

  return yield* adapter.parseJson(trimmedStdout, resolvedTarget).pipe(
    Effect.mapError(
      (err) =>
        new LinterError({
          linter: adapter.kind,
          message: formatCommandFailureMessage(err.message, trimmedStderr),
          exitCode: result.exitCode,
          stderr: trimmedStderr,
        }),
    ),
  )
})
