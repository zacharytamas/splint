import { register } from "node:module"
import { pathToFileURL } from "node:url"
import { Effect, FileSystem, Path, Predicate, Schema } from "effect"
import { tsImport } from "tsx/esm/api"
import { ConfigError, LinterKind } from "./domain.js"
import {
  type DiagnosticHandler,
  isValidMatcher,
  type SplintConfig,
  type SplintLinterEntry,
  type SplintPreset,
} from "./handlers.js"
import { presets } from "./presets/antiSlop.js"
import type { LinterTargetConfig } from "./services/LinterAdapter.js"
import { PACKAGE_ROOT_DIR } from "./services/ProcessRunner.js"

const CONFIG_CANDIDATES = [
  "splint.config.ts",
  "splint.config.mts",
  "splint.config.mjs",
  "splint.config.js",
] as const

export interface LoadedSplintConfig {
  readonly config: SplintConfig
  readonly configPath: string | null
}

let splintResolverRegistered = false

const ensureSplintPackageResolver = Effect.fn("ConfigLoader.ensureSplintPackageResolver")(
  function* () {
    if (splintResolverRegistered) {
      return
    }
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    const distEntry = path.join(PACKAGE_ROOT_DIR, "dist", "index.js")
    const srcEntry = path.join(PACKAGE_ROOT_DIR, "src", "index.ts")
    const hasDist = yield* fs.exists(distEntry).pipe(Effect.orElseSucceed(() => false))
    const resolvedEntryUrl = pathToFileURL(hasDist ? distEntry : srcEntry).href

    const hookSource = [
      "export async function resolve(specifier, context, nextResolve) {",
      '  if (specifier === "@zacharytamas/splint" || specifier === "splint") {',
      `    return { url: ${JSON.stringify(resolvedEntryUrl)}, shortCircuit: true }`,
      "  }",
      "  return nextResolve(specifier, context)",
      "}",
    ].join("\n")

    yield* Effect.sync(() => {
      register(`data:text/javascript,${encodeURIComponent(hookSource)}`)
      splintResolverRegistered = true
    })
  },
)

const isDiagnosticHandler = (value: unknown): value is DiagnosticHandler => {
  if (!Predicate.isObject(value)) {
    return false
  }
  if (
    !Predicate.hasProperty(value, "id") ||
    !Predicate.isString(value.id) ||
    value.id.trim().length === 0
  ) {
    return false
  }
  if (!Predicate.hasProperty(value, "match") || !isValidMatcher(value.match)) {
    return false
  }
  if (!Predicate.hasProperty(value, "plan") || !Predicate.isFunction(value.plan)) {
    return false
  }
  if (
    Predicate.hasProperty(value, "include") &&
    value.include !== undefined &&
    (!Array.isArray(value.include) || !value.include.every(Predicate.isString))
  ) {
    return false
  }
  if (
    Predicate.hasProperty(value, "exclude") &&
    value.exclude !== undefined &&
    (!Array.isArray(value.exclude) || !value.exclude.every(Predicate.isString))
  ) {
    return false
  }
  if (
    Predicate.hasProperty(value, "weight") &&
    value.weight !== undefined &&
    !Predicate.isNumber(value.weight)
  ) {
    return false
  }
  return true
}

const NonEmptyTrimmedStringSchema = Schema.String.check(
  Schema.makeFilter((value) => value.trim().length > 0),
)

const SplintLinterObjectEntrySchema = Schema.Struct({
  name: LinterKind,
  configPath: Schema.optional(NonEmptyTrimmedStringSchema),
  typeAware: Schema.optional(Schema.Boolean),
})

const SplintLintersSchema = Schema.Array(Schema.Union([LinterKind, SplintLinterObjectEntrySchema]))

const decodeSplintLinters = Schema.decodeUnknownEffect(SplintLintersSchema, {
  onExcessProperty: "error",
})

export const normalizeLinterEntries = (
  entries: ReadonlyArray<SplintLinterEntry>,
): ReadonlyArray<LinterTargetConfig> =>
  entries.map((entry) =>
    Predicate.isString(entry)
      ? { name: entry }
      : {
          name: entry.name,
          configPath: entry.configPath,
          typeAware: entry.typeAware,
        },
  )

const isSplintPreset = (value: unknown): value is SplintPreset => {
  if (!Predicate.isObject(value)) {
    return false
  }
  return (
    Predicate.hasProperty(value, "name") &&
    Predicate.isString(value.name) &&
    Predicate.hasProperty(value, "handlers") &&
    Array.isArray(value.handlers) &&
    value.handlers.every(isDiagnosticHandler)
  )
}

const validateLoadedConfig = (
  raw: unknown,
  configPath: string,
): Effect.Effect<SplintConfig, ConfigError> =>
  Effect.gen(function* () {
    let candidate: unknown = raw
    for (let depth = 0; depth < 3; depth += 1) {
      if (
        Predicate.isObject(candidate) &&
        Predicate.hasProperty(candidate, "default") &&
        Predicate.isObject(candidate.default)
      ) {
        candidate = candidate.default
      } else {
        break
      }
    }

    if (!Predicate.isObject(candidate)) {
      return yield* new ConfigError({
        message: "Expected default export to be a SplintConfig object.",
        configPath,
      })
    }

    const allowedKeys = new Set(["linters", "presets", "handlers", "exclude"])
    const unknownKeys = Object.keys(candidate).filter((key) => !allowedKeys.has(key))
    if (unknownKeys.length > 0) {
      const hint = unknownKeys.includes("extends") ? ' Did you mean "presets"?' : ""
      return yield* new ConfigError({
        message: `Unknown config key(s): ${unknownKeys.join(", ")}. Allowed top-level keys are: linters, presets, handlers, exclude.${hint}`,
        configPath,
      })
    }

    let loadedLinters: ReadonlyArray<SplintLinterEntry> | undefined
    if (Predicate.hasProperty(candidate, "linters") && candidate.linters !== undefined) {
      loadedLinters = yield* decodeSplintLinters(candidate.linters).pipe(
        Effect.mapError(
          () =>
            new ConfigError({
              message:
                '`linters` must be an array of "biome" | "oxlint" strings or `{ name, configPath?, typeAware? }` objects.',
              configPath,
            }),
        ),
      )
    }

    let loadedPresets: Array<SplintPreset> | undefined
    if (Predicate.hasProperty(candidate, "presets") && candidate.presets !== undefined) {
      if (!Array.isArray(candidate.presets) || !candidate.presets.every(isSplintPreset)) {
        return yield* new ConfigError({
          message: "`presets` must be an array of valid SplintPreset objects.",
          configPath,
        })
      }
      loadedPresets = [...candidate.presets]
    }

    let loadedHandlers: Array<DiagnosticHandler> | undefined
    if (Predicate.hasProperty(candidate, "handlers") && candidate.handlers !== undefined) {
      if (!Array.isArray(candidate.handlers) || !candidate.handlers.every(isDiagnosticHandler)) {
        return yield* new ConfigError({
          message:
            "`handlers` must be an array of valid DiagnosticHandler objects (`id`, valid `match`, and `plan` function).",
          configPath,
        })
      }
      loadedHandlers = [...candidate.handlers]
    }

    let loadedExclude: Array<string> | undefined
    if (Predicate.hasProperty(candidate, "exclude") && candidate.exclude !== undefined) {
      if (!Array.isArray(candidate.exclude) || !candidate.exclude.every(Predicate.isString)) {
        return yield* new ConfigError({
          message: "`exclude` must be an array of path pattern strings.",
          configPath,
        })
      }
      loadedExclude = [...candidate.exclude]
    }

    const result: SplintConfig = {
      linters: loadedLinters,
      presets: loadedPresets,
      handlers: loadedHandlers,
      exclude: loadedExclude,
    }
    return result
  })

export const defaultSplintConfig = (): SplintConfig => ({
  presets: [presets.typescriptBoundary()],
})

export const loadSplintConfig = Effect.fn("ConfigLoader.loadSplintConfig")(function* (
  targetDir: string,
  explicitConfigPath?: string,
): Effect.fn.Return<LoadedSplintConfig, ConfigError, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const resolvedDir = path.resolve(targetDir)

  let foundPath: string | null = null
  if (explicitConfigPath !== undefined) {
    const resolvedExplicit = path.resolve(explicitConfigPath)
    const exists = yield* fs.exists(resolvedExplicit).pipe(Effect.orElseSucceed(() => false))
    if (!exists) {
      return yield* new ConfigError({
        message: `Config file not found: ${resolvedExplicit}`,
        configPath: resolvedExplicit,
      })
    }
    foundPath = resolvedExplicit
  } else {
    for (const candidateName of CONFIG_CANDIDATES) {
      const candidatePath = path.join(resolvedDir, candidateName)
      const exists = yield* fs.exists(candidatePath).pipe(Effect.orElseSucceed(() => false))
      if (exists) {
        foundPath = candidatePath
        break
      }
    }
  }

  if (foundPath === null) {
    return {
      config: defaultSplintConfig(),
      configPath: null,
    }
  }

  yield* ensureSplintPackageResolver()

  const configFilePath = foundPath
  const imported = yield* Effect.tryPromise({
    try: () => tsImport(pathToFileURL(configFilePath).href, import.meta.url),
    catch: (cause) => {
      const detail = cause instanceof Error ? cause.message : String(cause)
      const hint =
        detail.includes("Cannot find module 'splint'") ||
        detail.includes("Cannot find package 'splint'") ||
        detail.includes("Cannot find module '@zacharytamas/splint'") ||
        detail.includes("Cannot find package '@zacharytamas/splint'")
          ? ' (Hint: rename to `splint.config.mts`, add `"type": "module"` to package.json, or install `@zacharytamas/splint` as a devDependency.)'
          : ""
      return new ConfigError({
        message: `Failed to load ${configFilePath}: ${detail}${hint}`,
        configPath: configFilePath,
      })
    },
  })

  const config = yield* validateLoadedConfig(imported, configFilePath)
  return {
    config,
    configPath: configFilePath,
  }
})

export const parseExcludePatterns = (rawValues: ReadonlyArray<string>): ReadonlyArray<string> => {
  const out: Array<string> = []
  for (const raw of rawValues) {
    for (const part of raw.split(",")) {
      const trimmed = part.trim()
      if (trimmed.length > 0) {
        out.push(trimmed)
      }
    }
  }
  return out
}
