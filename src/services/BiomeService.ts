import { Context, Effect, FileSystem, Layer, Path, Schema } from "effect"
import { ChildProcessSpawner } from "effect/process"
import { LintDiagnostic, LinterError } from "../domain.js"
import {
  findConfigUpwards,
  type LinterAdapter,
  resolveDiagnosticPath,
  runLinterAdapter,
} from "./LinterAdapter.js"

const BIOME_CONFIG_CANDIDATES = ["biome.json", "biome.jsonc"] as const

const BiomePositionSchema = Schema.Struct({
  line: Schema.Int,
  column: Schema.Int,
})

const BiomeLocationSchema = Schema.Struct({
  path: Schema.optional(Schema.String),
  start: Schema.optional(BiomePositionSchema),
  end: Schema.optional(BiomePositionSchema),
})

export const BiomeRawDiagnosticSchema = Schema.Struct({
  severity: Schema.String,
  message: Schema.String,
  category: Schema.optional(Schema.String),
  location: Schema.optional(BiomeLocationSchema),
})

export const BiomeReportSchema = Schema.Struct({
  diagnostics: Schema.Array(BiomeRawDiagnosticSchema),
})

export type BiomeReport = (typeof BiomeReportSchema)["Type"]

const decodeBiomeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(BiomeReportSchema))

const isActionableBiomeCategory = (category: string): boolean =>
  category === "plugin" || category.startsWith("lint/")

export const detectBiomeConfigPath = (
  targetDir: string,
): Effect.Effect<string | null, never, FileSystem.FileSystem | Path.Path> =>
  findConfigUpwards(targetDir, BIOME_CONFIG_CANDIDATES)

export const normalizeBiomeReport = Effect.fn("BiomeService.normalizeBiomeReport")(function* (
  report: BiomeReport,
  targetDir: string,
  options?: { readonly inputBaseDir?: string | undefined },
): Effect.fn.Return<ReadonlyArray<LintDiagnostic>, never, FileSystem.FileSystem | Path.Path> {
  const path = yield* Path.Path
  const resolvedTarget = path.resolve(targetDir)
  const resolvedInputBase =
    options?.inputBaseDir !== undefined ? path.resolve(options.inputBaseDir) : resolvedTarget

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

    const { absolutePath, relativePath } = yield* resolveDiagnosticPath(
      rawFilePath,
      resolvedTarget,
      resolvedInputBase,
    )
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
        linter: "biome",
        help: null,
      }),
    )
  }

  return diagnostics
})

export const parseBiomeReportJson = Effect.fn("BiomeService.parseBiomeReportJson")(function* (
  rawJson: string,
  targetDir: string,
  options?: { readonly inputBaseDir?: string | undefined },
): Effect.fn.Return<ReadonlyArray<LintDiagnostic>, LinterError, FileSystem.FileSystem | Path.Path> {
  const trimmed = rawJson.trim()
  if (trimmed.length === 0) {
    return []
  }

  const report = yield* decodeBiomeJson(trimmed).pipe(
    Effect.mapError(
      (parseErr) =>
        new LinterError({
          linter: "biome",
          message: `Failed to decode Biome JSON report: ${parseErr.message}`,
          exitCode: null,
          stderr: "",
        }),
    ),
  )

  return yield* normalizeBiomeReport(report, targetDir, options)
})

export const biomeAdapter: LinterAdapter = {
  kind: "biome",
  displayName: "Biome",
  binaryName: "biome",
  configCandidates: BIOME_CONFIG_CANDIDATES,
  buildArgs: (target, files, path) => {
    if (files !== undefined && files.length === 0) {
      return null
    }
    const targets = files !== undefined && files.length > 0 ? [...files] : ["."]
    const args: Array<string> = [
      "lint",
      "--reporter=json",
      "--max-diagnostics=none",
      "--no-errors-on-unmatched",
    ]
    if (target.configPath !== undefined) {
      args.push(`--config-path=${path.resolve(target.configPath)}`)
    }
    args.push(...targets)
    return args
  },
  parseJson: parseBiomeReportJson,
}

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
    ) => Effect.Effect<ReadonlyArray<LintDiagnostic>, LinterError>
    readonly parseJson: (
      rawJson: string,
      targetDir: string,
      options?: { readonly inputBaseDir?: string | undefined },
    ) => Effect.Effect<ReadonlyArray<LintDiagnostic>, LinterError>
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

      const provideEnv = <A, E>(
        eff: Effect.Effect<
          A,
          E,
          ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
        >,
      ): Effect.Effect<A, E> =>
        eff.pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
        )

      return BiomeService.of({
        check: (targetDir, options) =>
          provideEnv(
            runLinterAdapter(
              biomeAdapter,
              targetDir,
              { name: "biome", configPath: options?.biomeConfigPath },
              options?.files,
            ),
          ),
        parseJson: (rawJson, targetDir, options) =>
          provideEnv(parseBiomeReportJson(rawJson, targetDir, options)),
      })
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
