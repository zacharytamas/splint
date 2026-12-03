import { Context, Effect, FileSystem, Layer, Path, Schema } from "effect"
import { ChildProcessSpawner } from "effect/process"
import { BiomeError, LintDiagnostic } from "../domain.js"
import { normalizePath } from "../handlers.js"
import { resolveLocalBinary, runCommandOutput } from "./ProcessRunner.js"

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

const isActionableBiomeCategory = (category: string): boolean =>
  category === "plugin" || category.startsWith("lint/")

export const parseBiomeReportJson = Effect.fn("BiomeService.parseBiomeReportJson")(function* (
  rawJson: string,
  targetDir: string,
  options?: { readonly inputBaseDir?: string | undefined },
): Effect.fn.Return<ReadonlyArray<LintDiagnostic>, BiomeError, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const resolvedTarget = path.resolve(targetDir)
  const resolvedInputBase =
    options?.inputBaseDir !== undefined ? path.resolve(options.inputBaseDir) : resolvedTarget
  const trimmed = rawJson.trim()

  if (trimmed.length === 0) {
    return []
  }

  const report = yield* decodeBiomeJson(trimmed).pipe(
    Effect.mapError(
      (parseErr) =>
        new BiomeError({
          message: `Failed to decode Biome JSON report: ${parseErr.message}`,
          exitCode: null,
          stderr: "",
        }),
    ),
  )

  const diagnostics: Array<LintDiagnostic> = []

  for (const raw of report.diagnostics) {
    const category = raw.category ?? ""
    if (!isActionableBiomeCategory(category)) {
      continue
    }

    const rawFilePath = raw.location?.path
    if (rawFilePath === undefined || rawFilePath.length === 0) {
      continue
    }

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

    const relativePath = normalizePath(path.relative(resolvedTarget, absolutePath))
    const startLine = raw.location?.start?.line ?? 1
    const startColumn = raw.location?.start?.column ?? 1
    const endLine = raw.location?.end?.line ?? startLine
    const endColumn = raw.location?.end?.column ?? startColumn

    diagnostics.push(
      new LintDiagnostic({
        filePath: relativePath,
        absolutePath,
        line: Math.max(1, startLine),
        column: Math.max(1, startColumn),
        endLine: Math.max(1, endLine),
        endColumn: Math.max(1, endColumn),
        ruleId: category,
        category,
        severity: raw.severity,
        message: raw.message,
        sourceLine: null,
      }),
    )
  }

  return diagnostics
})

export interface BiomeCheckOptions {
  readonly biomeConfigPath?: string | undefined
  readonly files?: ReadonlyArray<string> | undefined
}

export class BiomeService extends Context.Service<
  BiomeService,
  {
    readonly check: (
      targetDir: string,
      options?: BiomeCheckOptions,
    ) => Effect.Effect<ReadonlyArray<LintDiagnostic>, BiomeError>
    readonly parseJson: (
      rawJson: string,
      targetDir: string,
      options?: { readonly inputBaseDir?: string | undefined },
    ) => Effect.Effect<ReadonlyArray<LintDiagnostic>, BiomeError>
  }
>()("splint/services/BiomeService") {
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

      const resolveBiomeBinary = Effect.fn("BiomeService.resolveBiomeBinary")(function* (
        targetDir: string,
      ) {
        let current = path.resolve(targetDir)
        while (true) {
          const candidate = path.join(current, "node_modules", ".bin", "biome")
          const exists = yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false))
          if (exists) {
            return candidate
          }
          const parent = path.dirname(current)
          if (parent === current) {
            break
          }
          current = parent
        }
        return yield* resolveLocalBinary("biome").pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
        )
      })

      const parseJson = Effect.fn("BiomeService.parseJson")(function* (
        rawJson: string,
        targetDir: string,
        options?: { readonly inputBaseDir?: string | undefined },
      ): Effect.fn.Return<ReadonlyArray<LintDiagnostic>, BiomeError> {
        return yield* parseBiomeReportJson(rawJson, targetDir, options).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
        )
      })

      const check = Effect.fn("BiomeService.check")(function* (
        targetDir: string,
        options?: BiomeCheckOptions,
      ): Effect.fn.Return<ReadonlyArray<LintDiagnostic>, BiomeError> {
        const resolvedTarget = path.resolve(targetDir)
        if (options?.files !== undefined && options.files.length === 0) {
          return []
        }

        const biomeBin = yield* resolveBiomeBinary(resolvedTarget)
        const targets =
          options?.files !== undefined && options.files.length > 0 ? [...options.files] : ["."]

        const args: Array<string> = [
          "lint",
          "--reporter=json",
          "--max-diagnostics=none",
          "--no-errors-on-unmatched",
        ]
        if (options?.biomeConfigPath !== undefined) {
          args.push(`--config-path=${path.resolve(options.biomeConfigPath)}`)
        }
        args.push(...targets)

        const result = yield* runCommandOutput(biomeBin, args, { cwd: resolvedTarget }).pipe(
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
        const trimmedStderr = result.stderr.trim()
        if (trimmedStdout.length === 0) {
          if (result.exitCode === 0) {
            return []
          }
          const detail = trimmedStderr.length > 0 ? `\n${trimmedStderr}` : ""
          return yield* new BiomeError({
            message: `Biome (${biomeBin}) produced no JSON output (exit code ${result.exitCode}).${detail}`,
            exitCode: result.exitCode,
            stderr: trimmedStderr,
          })
        }

        return yield* parseJson(trimmedStdout, resolvedTarget).pipe(
          Effect.mapError((err) => {
            const detail = trimmedStderr.length > 0 ? `\n${trimmedStderr}` : ""
            return new BiomeError({
              message: `${err.message}${detail}`,
              exitCode: result.exitCode,
              stderr: trimmedStderr,
            })
          }),
        )
      })

      return BiomeService.of({ check, parseJson })
    }),
  )

  static readonly layerMock = (
    diagnostics: ReadonlyArray<LintDiagnostic>,
  ): Layer.Layer<BiomeService> =>
    Layer.succeed(
      BiomeService,
      BiomeService.of({
        check: () => Effect.succeed(diagnostics),
        parseJson: () => Effect.succeed(diagnostics),
      }),
    )
}
