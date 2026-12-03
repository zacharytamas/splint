import { Context, Effect, FileSystem, Layer, Path, Schema } from "effect"
import { ChildProcessSpawner } from "effect/process"
import { AntiSlopDiagnostic, BiomeError } from "../domain.js"
import { classifyDiagnostic } from "../rulesCatalog.js"
import { defaultAntiSlopConfigPath, resolveLocalBinary, runCommandOutput } from "./ProcessRunner.js"

const BiomePositionSchema = Schema.Struct({
  line: Schema.Int,
  column: Schema.Int,
})

const BiomeLocationSchema = Schema.Struct({
  path: Schema.optional(Schema.String),
  start: Schema.optional(BiomePositionSchema),
  end: Schema.optional(BiomePositionSchema),
})

const BiomeRawDiagnosticSchema = Schema.Struct({
  severity: Schema.String,
  message: Schema.String,
  category: Schema.optional(Schema.String),
  location: Schema.optional(BiomeLocationSchema),
})

const BiomeReportSchema = Schema.Struct({
  diagnostics: Schema.Array(BiomeRawDiagnosticSchema),
})

const decodeBiomeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(BiomeReportSchema))

const toPosixPath = (input: string): string => input.replaceAll("\\", "/")

export interface BiomeCheckOptions {
  readonly configPath?: string | undefined
}

export class BiomeService extends Context.Service<
  BiomeService,
  {
    readonly check: (
      targetDir: string,
      options?: BiomeCheckOptions,
    ) => Effect.Effect<ReadonlyArray<AntiSlopDiagnostic>, BiomeError>
  }
>()("slop-graph/services/BiomeService") {
  static readonly layer: Layer.Layer<
    BiomeService,
    never,
    ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
  > = Layer.effect(
    BiomeService,
    Effect.gen(function* () {
      const path = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const fs = yield* FileSystem.FileSystem

      const check = Effect.fn("BiomeService.check")(function* (
        targetDir: string,
        options?: BiomeCheckOptions,
      ): Effect.fn.Return<ReadonlyArray<AntiSlopDiagnostic>, BiomeError> {
        const resolvedTarget = path.resolve(targetDir)
        const configPath =
          options?.configPath !== undefined
            ? path.resolve(options.configPath)
            : path.resolve(defaultAntiSlopConfigPath())

        const biomeBin = yield* resolveLocalBinary("biome").pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
        )

        const result = yield* runCommandOutput(biomeBin, [
          "check",
          `--config-path=${configPath}`,
          "--reporter=json",
          resolvedTarget,
        ]).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.mapError(
            (err) =>
              new BiomeError({
                message: err.message,
                exitCode: null,
                stderr: "",
              }),
          ),
        )

        const trimmedStdout = result.stdout.trim()
        if (trimmedStdout.length === 0) {
          return yield* new BiomeError({
            message: `Biome produced no JSON output (exit code ${result.exitCode}).`,
            exitCode: result.exitCode,
            stderr: result.stderr.trim(),
          })
        }

        const report = yield* decodeBiomeJson(trimmedStdout).pipe(
          Effect.mapError(
            (parseErr) =>
              new BiomeError({
                message: `Failed to decode Biome JSON report: ${parseErr.message}`,
                exitCode: result.exitCode,
                stderr: result.stderr.trim(),
              }),
          ),
        )

        const diagnostics: Array<AntiSlopDiagnostic> = []

        for (const raw of report.diagnostics) {
          const category = raw.category ?? ""
          const classified = classifyDiagnostic(category, raw.message)
          if (classified === undefined) {
            continue
          }

          const rawFilePath = raw.location?.path
          if (rawFilePath === undefined || rawFilePath.length === 0) {
            continue
          }

          const absolutePath = path.isAbsolute(rawFilePath)
            ? rawFilePath
            : path.resolve(rawFilePath)
          const relativePath = toPosixPath(path.relative(resolvedTarget, absolutePath))
          const startLine = raw.location?.start?.line ?? 1
          const startColumn = raw.location?.start?.column ?? 1
          const endLine = raw.location?.end?.line ?? startLine
          const endColumn = raw.location?.end?.column ?? startColumn

          diagnostics.push(
            new AntiSlopDiagnostic({
              filePath: relativePath,
              absolutePath,
              line: Math.max(1, startLine),
              column: Math.max(1, startColumn),
              endLine: Math.max(1, endLine),
              endColumn: Math.max(1, endColumn),
              ruleId: classified.ruleId,
              category,
              severity: raw.severity,
              message: raw.message,
            }),
          )
        }

        return diagnostics
      })

      return BiomeService.of({ check })
    }),
  )

  static readonly layerMock = (
    diagnostics: ReadonlyArray<AntiSlopDiagnostic>,
  ): Layer.Layer<BiomeService> =>
    Layer.succeed(
      BiomeService,
      BiomeService.of({
        check: () => Effect.succeed(diagnostics),
      }),
    )
}
