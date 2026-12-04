import { fileURLToPath } from "node:url"
import { Effect, FileSystem, Path, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { ProcessExecutionError } from "../domain.js"

export interface CommandOutput {
  readonly stdout: string
  readonly stderr: string
  readonly exitCode: number
}

export const PACKAGE_ROOT_DIR = fileURLToPath(new URL("../..", import.meta.url))

export const defaultAntiSlopConfigPath = (): string =>
  `${PACKAGE_ROOT_DIR}/tools/biome/anti-slop/biome.json`

export const codeGraphWorkerScriptPath = (): string =>
  `${PACKAGE_ROOT_DIR}/tools/codegraph/hydrate-worker.mjs`

export const formatCommandFailureMessage = (
  summary: string,
  stderr: string,
  maxDetailChars = 1200,
): string => {
  const trimmed = stderr.trim()
  if (trimmed.length === 0) {
    return summary
  }
  const clipped =
    trimmed.length > maxDetailChars ? `${trimmed.slice(0, maxDetailChars)}\n...truncated` : trimmed
  return `${summary}\n${clipped}`
}

export const resolveBinaryUpwards = Effect.fn("ProcessRunner.resolveBinaryUpwards")(function* (
  startDir: string,
  binaryName: string,
): Effect.fn.Return<string | null, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  let current = path.resolve(startDir)

  while (true) {
    const candidate = path.join(current, "node_modules", ".bin", binaryName)
    const exists = yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false))
    if (exists) {
      return candidate
    }
    const parent = path.dirname(current)
    if (parent === current) {
      return null
    }
    current = parent
  }
})

export const resolveLocalBinary = Effect.fn("ProcessRunner.resolveLocalBinary")(function* (
  binaryName: string,
) {
  const resolved = yield* resolveBinaryUpwards(PACKAGE_ROOT_DIR, binaryName)
  return resolved ?? binaryName
})

export const runCommandOutput = Effect.fn("ProcessRunner.runCommandOutput")(function* (
  command: string,
  args: ReadonlyArray<string>,
  options?: {
    readonly cwd?: string | undefined
  },
): Effect.fn.Return<CommandOutput, ProcessExecutionError, ChildProcessSpawner.ChildProcessSpawner> {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const displayCommand = [command, ...args].join(" ")

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const proc = ChildProcess.make(
        command,
        args,
        options?.cwd !== undefined ? { cwd: options.cwd } : undefined,
      )
      const handle = yield* spawner.spawn(proc).pipe(
        Effect.mapError(
          (cause) =>
            new ProcessExecutionError({
              message: `Failed to spawn command: ${displayCommand}`,
              command: displayCommand,
              cause,
            }),
        ),
      )

      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
          handle.stderr.pipe(Stream.decodeText(), Stream.mkString),
          handle.exitCode,
        ],
        { concurrency: "unbounded" },
      ).pipe(
        Effect.mapError(
          (cause) =>
            new ProcessExecutionError({
              message: `Failed while reading output for command: ${displayCommand}`,
              command: displayCommand,
              cause,
            }),
        ),
      )

      return {
        stdout,
        stderr,
        exitCode: Number(exitCode),
      }
    }),
  )
})
