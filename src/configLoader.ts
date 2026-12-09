import { register } from "node:module"
import { pathToFileURL } from "node:url"
import { Effect, FileSystem, Path, Predicate, Schema } from "effect"
import { tsImport } from "tsx/esm/api"
import { ConfigError, LinterKind } from "./domain.js"
import {
  type DiagnosticHandler,
  type DiagnosticMatcher,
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

export const DEFAULT_CONFIG_LABEL = "presets.all()"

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
    const hasDistEntry = yield* fs.exists(distEntry).pipe(Effect.orElseSucceed(() => false))
    const hasSrcEntry = yield* fs.exists(srcEntry).pipe(Effect.orElseSucceed(() => false))
    const runningFromSrc = import.meta.url.endsWith(".ts") || import.meta.url.endsWith(".mts")
    const resolvedEntryPath = runningFromSrc
      ? hasSrcEntry
        ? srcEntry
        : distEntry
      : hasDistEntry
        ? distEntry
        : srcEntry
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

const NonEmptyTrimmedStringSchema = Schema.String.check(
  Schema.makeFilter((value) => value.trim().length > 0, {
    message: "Expected a non-empty string",
  }),
)

const DiagnosticMatcherSchema = Schema.declare<DiagnosticMatcher>(isValidMatcher, {
  title: "DiagnosticMatcher",
  message:
    "Expected a non-empty category pattern string, a matcher object ({ linter?, category?, message? }), a predicate function, or a non-empty array of matchers",
})

const HandlerPlanFnSchema = Schema.declare<DiagnosticHandler["plan"]>(
  (value): value is DiagnosticHandler["plan"] => Predicate.isFunction(value),
  {
    title: "HandlerPlanFunction",
    message: "Expected a function `(diagnostic) => RepairPlan | null`",
  },
)

const DiagnosticHandlerSchema = Schema.Struct({
  id: NonEmptyTrimmedStringSchema,
  match: DiagnosticMatcherSchema,
  include: Schema.optional(Schema.Array(Schema.String)),
  exclude: Schema.optional(Schema.Array(Schema.String)),
  weight: Schema.optional(Schema.Finite),
  plan: HandlerPlanFnSchema,
})

const SplintPresetSchema = Schema.Struct({
  name: NonEmptyTrimmedStringSchema,
  handlers: Schema.Array(DiagnosticHandlerSchema),
})

const SplintLinterObjectEntrySchema = Schema.Struct({
  name: LinterKind,
  configPath: Schema.optional(NonEmptyTrimmedStringSchema),
  typeAware: Schema.optional(Schema.Boolean),
})

const SplintLintersSchema = Schema.Array(Schema.Union([LinterKind, SplintLinterObjectEntrySchema]))

const SplintConfigSchema = Schema.Struct({
  linters: Schema.optional(SplintLintersSchema),
  presets: Schema.optional(Schema.Array(SplintPresetSchema)),
  handlers: Schema.optional(Schema.Array(DiagnosticHandlerSchema)),
  exclude: Schema.optional(Schema.Array(Schema.String)),
})

const decodeSplintConfig = Schema.decodeUnknownEffect(SplintConfigSchema, {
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

  if (Predicate.hasProperty(candidate, "presets") && Array.isArray(candidate.presets)) {
    const fnIndex = candidate.presets.findIndex((entry) => Predicate.isFunction(entry))
    if (fnIndex !== -1) {
      return yield* new ConfigError({
        message: `Invalid \`presets[${fnIndex}]\`: got a function instead of a SplintPreset object. Did you forget to call the preset factory (e.g. \`presets.antiSlop()\`)?`,
        configPath,
      })
    }
  }

  const decoded = yield* decodeSplintConfig(candidate).pipe(
    Effect.mapError(
      (schemaErr) =>
        new ConfigError({
          message: `Invalid SplintConfig: ${schemaErr.message}`,
          configPath,
        }),
    ),
  )

  const presetsList: ReadonlyArray<SplintPreset> = decoded.presets ?? [presets.all()]
  const handlersList: ReadonlyArray<DiagnosticHandler> | undefined = decoded.handlers
  return {
    linters: decoded.linters,
    presets: presetsList,
    handlers: handlersList,
    exclude: decoded.exclude,
  }
})

export const withDefaultPresets = (config: SplintConfig): SplintConfig =>
  config.presets === undefined ? { ...config, presets: [presets.all()] } : config

export const defaultSplintConfig = (): SplintConfig => ({
  presets: [presets.all()],
})

const findConfigInDirectory = Effect.fnUntraced(function* (
  dir: string,
): Effect.fn.Return<string | null, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  for (const candidateName of CONFIG_CANDIDATES) {
    const candidatePath = path.join(dir, candidateName)
    const exists = yield* fs.exists(candidatePath).pipe(Effect.orElseSucceed(() => false))
    if (exists) {
      return candidatePath
    }
  }
  return null
})

export const findGitRepoRoot = Effect.fnUntraced(function* (
  startDir: string,
): Effect.fn.Return<string | null, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  let current = path.resolve(startDir)

  while (true) {
    const gitPath = path.join(current, ".git")
    const hasGit = yield* fs.exists(gitPath).pipe(Effect.orElseSucceed(() => false))
    if (hasGit) {
      return current
    }
    const parent = path.dirname(current)
    if (parent === current) {
      return null
    }
    current = parent
  }
})

export const discoverSplintConfigPath = Effect.fnUntraced(function* (
  resolvedDir: string,
): Effect.fn.Return<string | null, never, FileSystem.FileSystem | Path.Path> {
  const path = yield* Path.Path
  const direct = yield* findConfigInDirectory(resolvedDir)
  if (direct !== null) {
    return direct
  }

  // Only walk upwards inside a git repository so we never execute a stray config outside the repo (e.g. ~/splint.config.ts).
  const gitRoot = yield* findGitRepoRoot(resolvedDir)
  if (gitRoot === null || gitRoot === resolvedDir) {
    return null
  }

  let current = path.dirname(resolvedDir)
  while (true) {
    const found = yield* findConfigInDirectory(current)
    if (found !== null) {
      return found
    }
    if (current === gitRoot) {
      return null
    }
    const parent = path.dirname(current)
    if (parent === current) {
      return null
    }
    current = parent
  }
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
    foundPath = yield* discoverSplintConfigPath(resolvedDir)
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
