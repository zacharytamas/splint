import { Context, Effect, FileSystem, Layer, Path, Schema } from "effect"
import { ConfigError, type LintDiagnostic, LinterError, LinterKind } from "../domain.js"
import {
  BiomeRawDiagnosticSchema,
  type BiomeReport,
  BiomeService,
  biomeAdapter,
  normalizeBiomeReport,
} from "./BiomeService.js"
import { findConfigUpwards, type LinterAdapter, type LinterTargetConfig } from "./LinterAdapter.js"
import {
  normalizeOxlintReport,
  OxlintRawDiagnosticSchema,
  type OxlintReport,
  OxlintService,
  oxlintAdapter,
} from "./OxlintService.js"

export type { LinterTargetConfig } from "./LinterAdapter.js"

export type LinterInputFormat = LinterKind | "auto"

export interface LinterCheckOptions {
  readonly targets?: ReadonlyArray<LinterTargetConfig> | undefined
  readonly files?: ReadonlyArray<string> | undefined
}

export interface LinterCheckResult {
  readonly linters: ReadonlyArray<LinterKind>
  readonly diagnostics: ReadonlyArray<LintDiagnostic>
}

export interface LinterParseResult {
  readonly linter: LinterKind | null
  readonly diagnostics: ReadonlyArray<LintDiagnostic>
}

export const LINTER_ADAPTERS: Readonly<Record<LinterKind, LinterAdapter>> = {
  biome: biomeAdapter,
  oxlint: oxlintAdapter,
}

const ORDERED_LINTER_KINDS: ReadonlyArray<LinterKind> = ["biome", "oxlint"]

const OxlintNonEmptyReportSchema = Schema.Struct({
  diagnostics: Schema.NonEmptyArray(OxlintRawDiagnosticSchema),
  number_of_files: Schema.optional(Schema.Int),
  number_of_rules: Schema.optional(Schema.Int),
})

const OxlintEmptyReportSchema = Schema.Struct({
  diagnostics: Schema.Tuple([]),
  number_of_files: Schema.Int,
  number_of_rules: Schema.optional(Schema.Int),
})

const StrictBiomeRawDiagnosticSchema = Schema.Struct({
  ...BiomeRawDiagnosticSchema.fields,
  filename: Schema.optional(Schema.Never),
  labels: Schema.optional(Schema.Never),
  code: Schema.optional(Schema.Never),
})

const StrictBiomeAutoReportSchema = Schema.Struct({
  diagnostics: Schema.Array(StrictBiomeRawDiagnosticSchema),
  number_of_files: Schema.optional(Schema.Never),
  number_of_rules: Schema.optional(Schema.Never),
})

const AutoReportUnionSchema = Schema.Union([
  OxlintNonEmptyReportSchema,
  OxlintEmptyReportSchema,
  StrictBiomeAutoReportSchema,
])

const decodeAutoReport = Schema.decodeUnknownEffect(Schema.fromJsonString(AutoReportUnionSchema))
const isOxlintNonEmpty = Schema.is(OxlintNonEmptyReportSchema)
const isOxlintEmpty = Schema.is(OxlintEmptyReportSchema)

type ClassifiedAutoReport =
  | { readonly kind: "empty" }
  | { readonly kind: "oxlint"; readonly report: OxlintReport }
  | { readonly kind: "biome"; readonly report: BiomeReport }

const decodeAndClassifyAutoReport = Effect.fn("LinterService.decodeAndClassifyAutoReport")(
  function* (rawJson: string): Effect.fn.Return<ClassifiedAutoReport, LinterError> {
    const trimmed = rawJson.trim()
    if (trimmed.length === 0) {
      return { kind: "empty" }
    }

    const decoded = yield* decodeAutoReport(trimmed).pipe(
      Effect.mapError(
        (err) =>
          new LinterError({
            linter: "auto",
            message: `Failed to decode linter JSON report (expected Biome or Oxlint JSON): ${err.message}`,
            exitCode: null,
            stderr: "",
          }),
      ),
    )

    if (isOxlintNonEmpty(decoded) || isOxlintEmpty(decoded)) {
      return { kind: "oxlint", report: decoded }
    }
    if (decoded.diagnostics.length === 0) {
      return { kind: "empty" }
    }
    return { kind: "biome", report: decoded }
  },
)

/**
 * Decodes a Biome or Oxlint JSON report in a single Schema pass to identify its format.
 * Returns `null` when the report is empty or has 0 diagnostics with no Oxlint envelope metadata.
 */
export const detectJsonLinterFormat = Effect.fn("LinterService.detectJsonLinterFormat")(function* (
  rawJson: string,
): Effect.fn.Return<LinterKind | null, LinterError> {
  const classified = yield* decodeAndClassifyAutoReport(rawJson)
  return classified.kind === "empty" ? null : classified.kind
})

export const detectConfiguredLinters = Effect.fn("LinterService.detectConfiguredLinters")(
  function* (
    targetDir: string,
  ): Effect.fn.Return<ReadonlyArray<LinterKind>, never, FileSystem.FileSystem | Path.Path> {
    const checks = yield* Effect.forEach(
      ORDERED_LINTER_KINDS,
      (kind) =>
        findConfigUpwards(targetDir, LINTER_ADAPTERS[kind].configCandidates).pipe(
          Effect.map((found) => (found !== null ? kind : null)),
        ),
      { concurrency: "unbounded" },
    )
    return checks.filter((kind): kind is LinterKind => kind !== null)
  },
)

const isLinterKind = Schema.is(LinterKind)

export const parseLinterOption = (
  raw: string,
): Effect.Effect<ReadonlyArray<LinterKind> | "auto", ConfigError> => {
  const trimmed = raw.trim().toLowerCase()
  if (trimmed.length === 0 || trimmed === "auto") {
    return Effect.succeed("auto")
  }
  const parts = trimmed
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
  if (parts.length === 0) {
    return Effect.succeed("auto")
  }
  const resolved: Array<LinterKind> = []
  for (const part of parts) {
    if (part === "auto") {
      return Effect.fail(
        new ConfigError({
          message:
            'Invalid `--linter` value: "auto" cannot be combined with explicit linter names.',
          configPath: "<cli>",
        }),
      )
    }
    if (!isLinterKind(part)) {
      return Effect.fail(
        new ConfigError({
          message: `Unknown linter "${part}" in \`--linter\`. Supported values are: auto, biome, oxlint.`,
          configPath: "<cli>",
        }),
      )
    }
    if (!resolved.includes(part)) {
      resolved.push(part)
    }
  }
  return Effect.succeed(resolved)
}

/**
 * Resolves the active linter targets from explicit CLI selection, `splint.config.ts` targets,
 * CLI per-linter overrides, or auto-detected repository configs (defaulting to `["biome"]`).
 */
export const resolveLinterTargets = (params: {
  readonly explicitTargets?: ReadonlyArray<LinterTargetConfig> | undefined
  readonly configTargets?: ReadonlyArray<LinterTargetConfig> | undefined
  readonly detectedLinters: ReadonlyArray<LinterKind>
  readonly biomeConfigPath?: string | undefined
  readonly oxlintConfigPath?: string | undefined
  readonly oxlintTypeAware?: boolean | undefined
}): ReadonlyArray<LinterTargetConfig> => {
  const baseTargets = new Map<LinterKind, LinterTargetConfig>()
  const configByKind = new Map<LinterKind, LinterTargetConfig>()
  for (const entry of params.configTargets ?? []) {
    if (!configByKind.has(entry.name)) {
      configByKind.set(entry.name, entry)
    }
  }

  const hasExplicit = params.explicitTargets !== undefined && params.explicitTargets.length > 0
  const hasConfig = params.configTargets !== undefined && params.configTargets.length > 0

  if (hasExplicit) {
    for (const entry of params.explicitTargets ?? []) {
      if (!baseTargets.has(entry.name)) {
        const configured = configByKind.get(entry.name)
        baseTargets.set(entry.name, {
          name: entry.name,
          configPath: entry.configPath ?? configured?.configPath,
          typeAware: entry.typeAware ?? configured?.typeAware,
        })
      }
    }
  } else if (hasConfig) {
    for (const entry of params.configTargets ?? []) {
      if (!baseTargets.has(entry.name)) {
        baseTargets.set(entry.name, entry)
      }
    }
  } else {
    for (const kind of params.detectedLinters) {
      baseTargets.set(kind, { name: kind })
    }
    if (params.biomeConfigPath !== undefined && !baseTargets.has("biome")) {
      baseTargets.set("biome", { name: "biome" })
    }
    if (
      (params.oxlintConfigPath !== undefined || params.oxlintTypeAware === true) &&
      !baseTargets.has("oxlint")
    ) {
      baseTargets.set("oxlint", { name: "oxlint" })
    }
    if (baseTargets.size === 0) {
      baseTargets.set("biome", { name: "biome" })
    }
  }

  return Array.from(baseTargets.values()).map((entry): LinterTargetConfig => {
    if (entry.name === "biome" && params.biomeConfigPath !== undefined) {
      return { ...entry, configPath: params.biomeConfigPath }
    }
    if (entry.name === "oxlint") {
      return {
        ...entry,
        configPath: params.oxlintConfigPath ?? entry.configPath,
        typeAware: params.oxlintTypeAware === true ? true : entry.typeAware,
      }
    }
    return entry
  })
}

export class LinterService extends Context.Service<
  LinterService,
  {
    readonly detectLinters: (targetDir: string) => Effect.Effect<ReadonlyArray<LinterKind>>
    readonly check: (
      targetDir: string,
      options?: LinterCheckOptions,
    ) => Effect.Effect<LinterCheckResult, LinterError>
    readonly parseJson: (
      rawJson: string,
      targetDir: string,
      options?: {
        readonly format?: LinterInputFormat | undefined
        readonly inputBaseDir?: string | undefined
      },
    ) => Effect.Effect<LinterParseResult, LinterError>
  }
>()("splint/services/LinterService") {
  static readonly layer: Layer.Layer<
    LinterService,
    never,
    BiomeService | OxlintService | FileSystem.FileSystem | Path.Path
  > = Layer.effect(
    LinterService,
    Effect.gen(function* () {
      const biome = yield* BiomeService
      const oxlint = yield* OxlintService
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path

      const runners: Readonly<
        Record<
          LinterKind,
          (
            targetDir: string,
            target: LinterTargetConfig,
            files?: ReadonlyArray<string>,
          ) => Effect.Effect<ReadonlyArray<LintDiagnostic>, LinterError>
        >
      > = {
        biome: (targetDir, target, files) =>
          biome.check(targetDir, { biomeConfigPath: target.configPath, files }),
        oxlint: (targetDir, target, files) =>
          oxlint.check(targetDir, {
            oxlintConfigPath: target.configPath,
            typeAware: target.typeAware,
            files,
          }),
      }

      const parsers: Readonly<
        Record<
          LinterKind,
          (
            rawJson: string,
            targetDir: string,
            options?: { readonly inputBaseDir?: string | undefined },
          ) => Effect.Effect<ReadonlyArray<LintDiagnostic>, LinterError>
        >
      > = {
        biome: biome.parseJson,
        oxlint: oxlint.parseJson,
      }

      const detectLinters = Effect.fn("LinterService.detectLinters")(function* (targetDir: string) {
        return yield* detectConfiguredLinters(targetDir).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
        )
      })

      const check = Effect.fn("LinterService.check")(function* (
        targetDir: string,
        options?: LinterCheckOptions,
      ): Effect.fn.Return<LinterCheckResult, LinterError> {
        let activeTargets: ReadonlyArray<LinterTargetConfig>
        if (options?.targets !== undefined && options.targets.length > 0) {
          activeTargets = options.targets
        } else {
          const detected = yield* detectLinters(targetDir)
          activeTargets = (detected.length > 0 ? detected : (["biome"] as const)).map((name) => ({
            name,
          }))
        }

        const perLinterDiagnostics = yield* Effect.forEach(
          activeTargets,
          (target) => runners[target.name](targetDir, target, options?.files),
          { concurrency: "unbounded" },
        )

        return {
          linters: activeTargets.map((target) => target.name),
          diagnostics: perLinterDiagnostics.flat(),
        }
      })

      const parseJson = Effect.fn("LinterService.parseJson")(function* (
        rawJson: string,
        targetDir: string,
        options?: {
          readonly format?: LinterInputFormat | undefined
          readonly inputBaseDir?: string | undefined
        },
      ): Effect.fn.Return<LinterParseResult, LinterError> {
        const format = options?.format ?? "auto"
        if (format !== "auto") {
          const diagnostics = yield* parsers[format](rawJson, targetDir, {
            inputBaseDir: options?.inputBaseDir,
          })
          return { linter: format, diagnostics }
        }

        const classified = yield* decodeAndClassifyAutoReport(rawJson)
        if (classified.kind === "empty") {
          return { linter: null, diagnostics: [] }
        }
        if (classified.kind === "oxlint") {
          const diagnostics = yield* normalizeOxlintReport(classified.report, targetDir, {
            inputBaseDir: options?.inputBaseDir,
          }).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(Path.Path, path),
          )
          return { linter: "oxlint", diagnostics }
        }
        const diagnostics = yield* normalizeBiomeReport(classified.report, targetDir, {
          inputBaseDir: options?.inputBaseDir,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
        )
        return { linter: "biome", diagnostics }
      })

      return LinterService.of({ detectLinters, check, parseJson })
    }),
  )

  static readonly layerMock = (
    diagnostics: ReadonlyArray<LintDiagnostic>,
    linters: ReadonlyArray<LinterKind> = ["biome"],
  ): Layer.Layer<LinterService> =>
    Layer.succeed(
      LinterService,
      LinterService.of({
        detectLinters: () => Effect.succeed(linters),
        check: () => Effect.succeed({ linters, diagnostics }),
        parseJson: () => Effect.succeed({ linter: linters[0] ?? null, diagnostics }),
      }),
    )
}
