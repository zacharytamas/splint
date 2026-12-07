import { register } from "node:module"
import { fileURLToPath, pathToFileURL } from "node:url"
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
import { findConfigUpwards, type LinterTargetConfig } from "./services/LinterAdapter.js"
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

export const resolveSplintPackageEntryPath = (options: {
  readonly packageRootDir: string
  readonly currentModuleUrl: string
  readonly hasDistEntry: boolean
  readonly hasSrcEntry: boolean
  readonly path: Path.Path
}): string => {
  const distEntry = options.path.join(options.packageRootDir, "dist", "index.js")
  const srcEntry = options.path.join(options.packageRootDir, "src", "index.ts")
  const currentFilePath = options.currentModuleUrl.startsWith("file:")
    ? fileURLToPath(options.currentModuleUrl)
    : options.currentModuleUrl
  const relFromPackageRoot = options.path
    .relative(options.packageRootDir, currentFilePath)
    .replaceAll("\\", "/")
  const runningFromSrc =
    relFromPackageRoot.endsWith(".ts") ||
    relFromPackageRoot.endsWith(".mts") ||
    relFromPackageRoot.startsWith("src/")

  if (runningFromSrc) {
    return options.hasSrcEntry ? srcEntry : distEntry
  }
  return options.hasDistEntry ? distEntry : srcEntry
}

const ensureSplintPackageResolver = Effect.fn("ConfigLoader.ensureSplintPackageResolver")(
  function* () {
    if (splintResolverRegistered) {
      return
    }
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    const distEntry = path.join(PACKAGE_ROOT_DIR, "dist", "index.js")
    const srcEntry = path.join(PACKAGE_ROOT_DIR, "src", "index.ts")
    const hasDistEntry = yield* fs.exists(distEntry).pipe(Effect.orElseSucceed(() => false))
    const hasSrcEntry = yield* fs.exists(srcEntry).pipe(Effect.orElseSucceed(() => false))
    const resolvedEntryPath = resolveSplintPackageEntryPath({
      packageRootDir: PACKAGE_ROOT_DIR,
      currentModuleUrl: import.meta.url,
      hasDistEntry,
      hasSrcEntry,
      path,
    })
    const resolvedEntryUrl = pathToFileURL(resolvedEntryPath).href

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
  if (!Predicate.isObject(value) || Array.isArray(value)) {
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
    (!Predicate.isNumber(value.weight) || !Number.isFinite(value.weight))
  ) {
    return false
  }
  return true
}

const describeHandlerError = (value: unknown, location: string): string | null => {
  if (!Predicate.isObject(value) || Array.isArray(value)) {
    return `${location} must be a DiagnosticHandler object (\`{ id, match, plan }\`).`
  }

  const hasValidId =
    Predicate.hasProperty(value, "id") && Predicate.isString(value.id) && value.id.trim().length > 0
  if (!hasValidId) {
    return `${location} has invalid \`id\`: expected a non-empty string.`
  }

  const handlerLabel = `${location} ("${value.id}")`

  if (!Predicate.hasProperty(value, "match") || !isValidMatcher(value.match)) {
    return `${handlerLabel} has invalid \`match\`: expected a non-empty category pattern string, a matcher object ({ linter?, category?, message? }), a predicate function, or a non-empty array of matchers.`
  }

  if (!Predicate.hasProperty(value, "plan") || !Predicate.isFunction(value.plan)) {
    return `${handlerLabel} has invalid \`plan\`: expected a function \`(diagnostic) => HydrationPlan | null\`.`
  }

  if (Predicate.hasProperty(value, "include") && value.include !== undefined) {
    if (!Array.isArray(value.include)) {
      return `${handlerLabel} has invalid \`include\`: expected an array of path pattern strings.`
    }
    const badIncludeIndex = value.include.findIndex((item) => !Predicate.isString(item))
    if (badIncludeIndex !== -1) {
      return `${handlerLabel} has invalid \`include[${badIncludeIndex}]\`: expected a path pattern string.`
    }
  }

  if (Predicate.hasProperty(value, "exclude") && value.exclude !== undefined) {
    if (!Array.isArray(value.exclude)) {
      return `${handlerLabel} has invalid \`exclude\`: expected an array of path pattern strings.`
    }
    const badExcludeIndex = value.exclude.findIndex((item) => !Predicate.isString(item))
    if (badExcludeIndex !== -1) {
      return `${handlerLabel} has invalid \`exclude[${badExcludeIndex}]\`: expected a path pattern string.`
    }
  }

  if (
    Predicate.hasProperty(value, "weight") &&
    value.weight !== undefined &&
    (!Predicate.isNumber(value.weight) || !Number.isFinite(value.weight))
  ) {
    return `${handlerLabel} has invalid \`weight\`: expected a finite number.`
  }

  return null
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
  if (!Predicate.isObject(value) || Array.isArray(value)) {
    return false
  }
  return (
    Predicate.hasProperty(value, "name") &&
    Predicate.isString(value.name) &&
    value.name.trim().length > 0 &&
    Predicate.hasProperty(value, "handlers") &&
    Array.isArray(value.handlers) &&
    value.handlers.every(isDiagnosticHandler)
  )
}

const validateLoadedConfig = Effect.fnUntraced(function* (
  raw: unknown,
  configPath: string,
): Effect.fn.Return<SplintConfig, ConfigError> {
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

  if (!Predicate.isObject(candidate) || Array.isArray(candidate)) {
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
        (schemaErr) =>
          new ConfigError({
            message: `Invalid \`linters\` config: ${schemaErr.message}. Expected an array of "biome" | "oxlint" strings or \`{ name, configPath?, typeAware? }\` objects.`,
            configPath,
          }),
      ),
    )
  }

  let loadedPresets: Array<SplintPreset> | undefined
  if (Predicate.hasProperty(candidate, "presets") && candidate.presets !== undefined) {
    if (!Array.isArray(candidate.presets)) {
      return yield* new ConfigError({
        message: "`presets` must be an array of SplintPreset objects.",
        configPath,
      })
    }
    const validatedPresets: Array<SplintPreset> = []
    for (const [index, entry] of candidate.presets.entries()) {
      if (Predicate.isFunction(entry)) {
        return yield* new ConfigError({
          message: `Invalid \`presets[${index}]\`: got a function instead of a SplintPreset object. Did you forget to call the preset factory (e.g. \`presets.antiSlop()\`)?`,
          configPath,
        })
      }
      if (!Predicate.isObject(entry) || Array.isArray(entry)) {
        return yield* new ConfigError({
          message: `Invalid \`presets[${index}]\`: expected a SplintPreset object (\`{ name, handlers }\`).`,
          configPath,
        })
      }
      if (
        !Predicate.hasProperty(entry, "name") ||
        !Predicate.isString(entry.name) ||
        entry.name.trim().length === 0
      ) {
        return yield* new ConfigError({
          message: `Invalid \`presets[${index}]\`: \`name\` must be a non-empty string.`,
          configPath,
        })
      }
      if (!Predicate.hasProperty(entry, "handlers") || !Array.isArray(entry.handlers)) {
        return yield* new ConfigError({
          message: `Invalid \`presets[${index}]\` ("${entry.name}"): \`handlers\` must be an array of DiagnosticHandler objects.`,
          configPath,
        })
      }
      for (const [handlerIndex, handler] of entry.handlers.entries()) {
        const handlerErr = describeHandlerError(
          handler,
          `presets[${index}] ("${entry.name}").handlers[${handlerIndex}]`,
        )
        if (handlerErr !== null) {
          return yield* new ConfigError({
            message: handlerErr,
            configPath,
          })
        }
      }
      if (!isSplintPreset(entry)) {
        return yield* new ConfigError({
          message: `Invalid \`presets[${index}]\`: expected a valid SplintPreset object.`,
          configPath,
        })
      }
      validatedPresets.push(entry)
    }
    loadedPresets = validatedPresets
  }

  let loadedHandlers: Array<DiagnosticHandler> | undefined
  if (Predicate.hasProperty(candidate, "handlers") && candidate.handlers !== undefined) {
    if (!Array.isArray(candidate.handlers)) {
      return yield* new ConfigError({
        message: "`handlers` must be an array of DiagnosticHandler objects.",
        configPath,
      })
    }
    const validatedHandlers: Array<DiagnosticHandler> = []
    for (const [index, entry] of candidate.handlers.entries()) {
      const handlerErr = describeHandlerError(entry, `handlers[${index}]`)
      if (handlerErr !== null) {
        return yield* new ConfigError({
          message: handlerErr,
          configPath,
        })
      }
      if (!isDiagnosticHandler(entry)) {
        return yield* new ConfigError({
          message: `handlers[${index}] must be a valid DiagnosticHandler object (\`id\`, valid \`match\`, and \`plan\` function).`,
          configPath,
        })
      }
      validatedHandlers.push(entry)
    }
    loadedHandlers = validatedHandlers
  }

  let loadedExclude: Array<string> | undefined
  if (Predicate.hasProperty(candidate, "exclude") && candidate.exclude !== undefined) {
    if (!Array.isArray(candidate.exclude)) {
      return yield* new ConfigError({
        message: "`exclude` must be an array of path pattern strings.",
        configPath,
      })
    }
    const validatedExclude: Array<string> = []
    for (const [index, entry] of candidate.exclude.entries()) {
      if (!Predicate.isString(entry)) {
        return yield* new ConfigError({
          message: `Invalid \`exclude[${index}]\`: expected a path pattern string.`,
          configPath,
        })
      }
      validatedExclude.push(entry)
    }
    loadedExclude = validatedExclude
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
    foundPath = yield* findConfigUpwards(resolvedDir, CONFIG_CANDIDATES)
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
