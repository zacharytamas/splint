import { Context, Effect, FileSystem, Layer, Path, Schema } from "effect"
import { ChildProcessSpawner } from "effect/process"
import { AntiSlopDiagnostic, BiomeError } from "../domain.js"
import { classifyDiagnostic } from "../rulesCatalog.js"
import { antiSlopRulesDir, resolveLocalBinary, runCommandOutput } from "./ProcessRunner.js"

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

const ANTI_SLOP_RULE_FILES = [
  "no-chained-type-assertions.grit",
  "no-conditional-empty-object-spread.grit",
  "no-known-value-widening.grit",
  "no-module-mocking.grit",
  "no-object-parameters.grit",
  "no-reflect-apply.grit",
  "no-reflect-get.grit",
  "no-runtime-typeof.grit",
  "no-shape-in-symbol-names.grit",
  "no-unknown-returns.grit",
  "no-unknown-type-aliases.grit",
  "no-unsafe-dictionary-type.grit",
  "no-json-parse-assertion.grit",
  "no-try-catch-in-effect-gen.grit",
] as const

const DEFAULT_EXCLUDES = [
  "**",
  "!**/node_modules",
  "!**/dist",
  "!**/build",
  "!**/.next",
  "!**/.nuxt",
  "!**/.svelte-kit",
  "!**/.turbo",
  "!**/.cache",
  "!**/coverage",
  "!**/.codegraph",
  "!**/.git",
] as const

const toPosixPath = (input: string): string => input.replaceAll("\\", "/")

interface StandaloneBiomeConfig {
  readonly root: true
  vcs?: {
    readonly enabled: true
    readonly clientKind: "git"
    readonly useIgnoreFile: true
    readonly root: string
  }
  readonly files: {
    readonly includes: Array<string>
  }
  readonly plugins: Array<string>
  readonly formatter: {
    readonly enabled: false
  }
  readonly assist: {
    readonly enabled: false
  }
  readonly linter: {
    readonly enabled: true
    readonly rules: {
      readonly preset: "none"
      readonly complexity: {
        readonly noBannedTypes: "error"
        readonly noUselessTypeConstraint: "error"
      }
      readonly nursery: {
        readonly noMisleadingReturnType: "error"
        readonly noUnsafeTypeAssertion: "error"
      }
      readonly style: {
        readonly noNonNullAssertion: "error"
        readonly useAsConstAssertion: "error"
        readonly useReduceTypeParameter: "error"
      }
      readonly suspicious: {
        readonly noExplicitAny: "error"
      }
    }
  }
}

const buildStandaloneConfigJson = (params: {
  readonly rulesDir: string
  readonly path: Path.Path
  readonly vcsRoot: string | null
}): string => {
  const plugins = ANTI_SLOP_RULE_FILES.map((fileName) =>
    params.path.join(params.rulesDir, fileName),
  )
  const baseConfig: StandaloneBiomeConfig = {
    root: true,
    files: {
      includes: [...DEFAULT_EXCLUDES],
    },
    plugins,
    formatter: {
      enabled: false,
    },
    assist: {
      enabled: false,
    },
    linter: {
      enabled: true,
      rules: {
        preset: "none",
        complexity: {
          noBannedTypes: "error",
          noUselessTypeConstraint: "error",
        },
        nursery: {
          noMisleadingReturnType: "error",
          noUnsafeTypeAssertion: "error",
        },
        style: {
          noNonNullAssertion: "error",
          useAsConstAssertion: "error",
          useReduceTypeParameter: "error",
        },
        suspicious: {
          noExplicitAny: "error",
        },
      },
    },
  }
  if (params.vcsRoot !== null) {
    baseConfig.vcs = {
      enabled: true,
      clientKind: "git",
      useIgnoreFile: true,
      root: params.vcsRoot,
    }
  }
  return JSON.stringify(baseConfig)
}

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
        const biomeBin = yield* resolveLocalBinary("biome").pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
        )

        const result = yield* Effect.scoped(
          Effect.gen(function* () {
            let effectiveConfigPath: string
            if (options?.configPath !== undefined) {
              effectiveConfigPath = path.resolve(options.configPath)
            } else {
              const tempDir = yield* fs
                .makeTempDirectoryScoped({ prefix: "slop-graph-biome-" })
                .pipe(
                  Effect.mapError(
                    (err) =>
                      new BiomeError({
                        message: `Failed to create temporary Biome config directory: ${err.message}`,
                        exitCode: null,
                        stderr: "",
                      }),
                  ),
                )
              const hasGitIgnore = yield* fs
                .exists(path.join(resolvedTarget, ".gitignore"))
                .pipe(Effect.orElseSucceed(() => false))
              const configJson = buildStandaloneConfigJson({
                rulesDir: antiSlopRulesDir(),
                path,
                vcsRoot: hasGitIgnore ? resolvedTarget : null,
              })
              effectiveConfigPath = path.join(tempDir, "biome.json")
              yield* fs.writeFileString(effectiveConfigPath, configJson).pipe(
                Effect.mapError(
                  (err) =>
                    new BiomeError({
                      message: `Failed to write temporary Biome config: ${err.message}`,
                      exitCode: null,
                      stderr: "",
                    }),
                ),
              )
            }

            return yield* runCommandOutput(
              biomeBin,
              [
                "lint",
                `--config-path=${effectiveConfigPath}`,
                "--reporter=json",
                "--max-diagnostics=none",
                "--no-errors-on-unmatched",
                ".",
              ],
              { cwd: resolvedTarget },
            ).pipe(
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
          }),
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
            : path.resolve(resolvedTarget, rawFilePath)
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
