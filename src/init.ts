import { Effect, FileSystem, Path, Schema } from "effect"
import { discoverSplintConfigPath, findGitRepoRoot } from "./configLoader.js"
import { ConfigError, LinterKind } from "./domain.js"
import { normalizePath } from "./handlers.js"
import { LinterService } from "./services/LinterService.js"

export const InitPresetName = Schema.Literals([
  "typescript-boundary",
  "anti-slop",
  "anti-slop-strict",
])
export type InitPresetName = (typeof InitPresetName)["Type"]

export const PackageManagerKind = Schema.Literals(["pnpm", "yarn", "bun", "npm"])
export type PackageManagerKind = (typeof PackageManagerKind)["Type"]

export const InitFileAction = Schema.Literals([
  "created",
  "overwritten",
  "updated",
  "skipped-exists",
  "would-create",
  "would-overwrite",
  "would-update",
  "already-configured",
])
export type InitFileAction = (typeof InitFileAction)["Type"]

export class InitFileResult extends Schema.Class<InitFileResult, { readonly brand: unique symbol }>(
  "splint/init/InitFileResult",
)({
  path: Schema.String,
  action: InitFileAction,
  note: Schema.NullOr(Schema.String),
}) {}

export class InitReport extends Schema.Class<InitReport, { readonly brand: unique symbol }>(
  "splint/init/InitReport",
)({
  targetDir: Schema.String,
  packageManager: PackageManagerKind,
  detectedLinters: Schema.Array(LinterKind),
  preset: InitPresetName,
  dryRun: Schema.Boolean,
  files: Schema.Array(InitFileResult),
  nextSteps: Schema.Array(Schema.String),
}) {}

export interface InitOptions {
  readonly preset?: InitPresetName | undefined
  readonly dryRun?: boolean | undefined
  readonly force?: boolean | undefined
  readonly claudeHook?: boolean | undefined
}

const PackageJsonTypeSchema = Schema.Struct({
  type: Schema.optional(Schema.String),
})
const decodePackageJsonType = Schema.decodeUnknownOption(
  Schema.fromJsonString(PackageJsonTypeSchema),
)

const ClaudeHookCommandSchema = Schema.StructWithRest(
  Schema.Struct({
    type: Schema.String,
    command: Schema.optional(Schema.String),
  }),
  [Schema.Record(Schema.String, Schema.Json)],
)

const ClaudeHookGroupSchema = Schema.StructWithRest(
  Schema.Struct({
    hooks: Schema.Array(ClaudeHookCommandSchema),
  }),
  [Schema.Record(Schema.String, Schema.Json)],
)

const ClaudeHooksObjectSchema = Schema.StructWithRest(
  Schema.Struct({
    Stop: Schema.optional(Schema.Array(ClaudeHookGroupSchema)),
  }),
  [Schema.Record(Schema.String, Schema.Json)],
)

const ClaudeSettingsSchema = Schema.StructWithRest(
  Schema.Struct({
    hooks: Schema.optional(ClaudeHooksObjectSchema),
  }),
  [Schema.Record(Schema.String, Schema.Json)],
)

const decodeRawJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))
const decodeClaudeSettingsValue = Schema.decodeUnknownEffect(ClaudeSettingsSchema)
const encodeClaudeSettings = Schema.encodeSync(
  Schema.fromJsonString(ClaudeSettingsSchema, { space: 2 }),
)
const encodeInitReportJson = Schema.encodeSync(Schema.fromJsonString(InitReport, { space: 2 }))

const LOCKFILE_PM_PAIRS: ReadonlyArray<readonly [string, PackageManagerKind]> = [
  ["pnpm-lock.yaml", "pnpm"],
  ["bun.lock", "bun"],
  ["bun.lockb", "bun"],
  ["yarn.lock", "yarn"],
  ["package-lock.json", "npm"],
]

const detectPackageManager = Effect.fnUntraced(function* (
  resolvedTarget: string,
  stopDir: string,
): Effect.fn.Return<PackageManagerKind, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  let current = resolvedTarget

  while (true) {
    for (const [lockfile, pm] of LOCKFILE_PM_PAIRS) {
      const exists = yield* fs
        .exists(path.join(current, lockfile))
        .pipe(Effect.orElseSucceed(() => false))
      if (exists) {
        return pm
      }
    }
    if (current === stopDir) {
      return "npm"
    }
    const parent = path.dirname(current)
    if (parent === current) {
      return "npm"
    }
    current = parent
  }
})

const execPrefixFor = (pm: PackageManagerKind): "pnpm exec" | "yarn" | "bunx" | "npx" => {
  switch (pm) {
    case "pnpm":
      return "pnpm exec"
    case "yarn":
      return "yarn"
    case "bun":
      return "bunx"
    case "npm":
      return "npx"
  }
}

const isEsmPackage = Effect.fnUntraced(function* (
  resolvedTarget: string,
  stopDir: string,
): Effect.fn.Return<boolean, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  let current = resolvedTarget

  while (true) {
    const pkgPath = path.join(current, "package.json")
    const raw = yield* fs.readFileString(pkgPath).pipe(Effect.orElseSucceed(() => null))
    if (raw !== null) {
      const decoded = decodePackageJsonType(raw)
      return decoded._tag === "Some" && decoded.value.type === "module"
    }
    if (current === stopDir) {
      return true
    }
    const parent = path.dirname(current)
    if (parent === current) {
      return true
    }
    current = parent
  }
})

const presetCallExpression = (
  preset: InitPresetName,
): "presets.typescriptBoundary()" | "presets.antiSlop()" | "presets.antiSlopStrict()" => {
  switch (preset) {
    case "typescript-boundary":
      return "presets.typescriptBoundary()"
    case "anti-slop":
      return "presets.antiSlop()"
    case "anti-slop-strict":
      return "presets.antiSlopStrict()"
  }
}

export const renderSplintConfigTemplate = (preset?: InitPresetName): string => {
  const presetHint =
    preset !== undefined
      ? `  // Example for narrowing to one preset: presets: [${presetCallExpression(preset)}],`
      : "  // Example for narrowing to one preset: presets: [presets.antiSlop()],"
  return [
    'import { defineConfig } from "@zacharytamas/splint"',
    "",
    "export default defineConfig({",
    "  // All built-in presets (TypeScript boundary, anti-slop, architecture, React) are enabled by default.",
    "  // Omit `presets` to keep all built-in handlers, or pass `presets: []` to opt out.",
    presetHint,
    "",
    "  // Add repo-specific rule handlers here (checked before presets; first match wins).",
    "  // Tip: run `splint rank . --unmatched` to generate starter handlers for uncovered rules.",
    "  handlers: [],",
    "})",
    "",
  ].join("\n")
}

const buildNextSteps = (
  pm: PackageManagerKind,
  detectedLinters: ReadonlyArray<LinterKind>,
  preset: InitPresetName,
  claudeHookConfigured: boolean,
): ReadonlyArray<string> => {
  const exec = execPrefixFor(pm)
  const oxHelper =
    preset === "typescript-boundary"
      ? "oxlintConfigs.typescriptBoundary()"
      : "oxlintConfigs.antiSlop()"
  const steps: Array<string> = []

  if (detectedLinters.length === 0) {
    steps.push(
      `Add a Biome (\`biome.json\`) or Oxlint (\`oxlint.config.ts\`) config extending \`@zacharytamas/splint/configs/${preset}\` (Biome) or \`${oxHelper}\` (Oxlint).`,
    )
  } else {
    if (detectedLinters.includes("biome")) {
      steps.push(
        `In \`biome.json\`, add \`"extends": ["@zacharytamas/splint/configs/${preset}"]\` to share the matching rules between your IDE and Splint.`,
      )
    }
    if (detectedLinters.includes("oxlint")) {
      steps.push(
        `In \`oxlint.config.ts\`, extend \`${oxHelper}\` from \`@zacharytamas/splint/oxlint/configs\`.`,
      )
    }
  }

  steps.push(`Verify your setup: \`${exec} splint doctor .\``)
  steps.push(`Rank hotspots: \`${exec} splint rank .\``)
  steps.push(`Discover unmatched repo rules: \`${exec} splint rank . --unmatched\``)
  if (!claudeHookConfigured) {
    steps.push(
      `Optional: wire a Claude Code Stop hook automatically with \`${exec} splint init --claude-hook\`.`,
    )
  }
  return steps
}

const formatShellArg = (value: string): string =>
  /^[A-Za-z0-9_./@][A-Za-z0-9_./@-]*$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`

const configureClaudeHook = Effect.fnUntraced(function* (
  claudeRootDir: string,
  hookTarget: string,
  pm: PackageManagerKind,
  dryRun: boolean,
): Effect.fn.Return<InitFileResult, ConfigError, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const claudeDir = path.join(claudeRootDir, ".claude")
  const settingsPath = path.join(claudeDir, "settings.json")
  const formattedTarget = formatShellArg(hookTarget)
  const hookCommand = `${execPrefixFor(pm)} splint check ${formattedTarget} --changed --diff --hook claude --limit 5`

  const exists = yield* fs.exists(settingsPath).pipe(Effect.orElseSucceed(() => false))
  let current: (typeof ClaudeSettingsSchema)["Type"] = {}

  if (exists) {
    const raw = yield* fs.readFileString(settingsPath).pipe(
      Effect.mapError(
        (err) =>
          new ConfigError({
            message: `Failed to read ${settingsPath}: ${err.message}`,
            configPath: settingsPath,
          }),
      ),
    )
    if (raw.trim().length > 0) {
      const parsedJson = yield* decodeRawJson(raw).pipe(
        Effect.mapError(
          (err) =>
            new ConfigError({
              message: `Invalid JSON syntax in ${settingsPath}: ${err.message}`,
              configPath: settingsPath,
            }),
        ),
      )
      current = yield* decodeClaudeSettingsValue(parsedJson).pipe(
        Effect.mapError(
          (err) =>
            new ConfigError({
              message: `Unexpected settings structure in ${settingsPath}: ${err.message}`,
              configPath: settingsPath,
            }),
        ),
      )
    }
  }

  const existingStops = current.hooks?.Stop ?? []
  const targetToken = `splint check ${formattedTarget}`
  const alreadyHasSplint = existingStops.some((group) =>
    group.hooks.some((entry) => {
      const cmd = entry.command
      if (cmd === undefined || !cmd.includes("splint check")) {
        return false
      }
      const matchesTarget =
        cmd === hookCommand || cmd.includes(`${targetToken} `) || cmd.endsWith(targetToken)
      if (hookTarget === ".") {
        return matchesTarget
      }
      const matchesRepoRoot = cmd.includes("splint check . ") || cmd.endsWith("splint check .")
      return matchesTarget || matchesRepoRoot
    }),
  )
  if (alreadyHasSplint) {
    return new InitFileResult({
      path: settingsPath,
      action: "already-configured",
      note: `Claude Code Stop hook already covers \`${targetToken}\`.`,
    })
  }

  const nextSettings: (typeof ClaudeSettingsSchema)["Type"] = {
    ...current,
    hooks: {
      ...(current.hooks ?? {}),
      Stop: [
        ...existingStops,
        {
          hooks: [
            {
              type: "command",
              command: hookCommand,
            },
          ],
        },
      ],
    },
  }

  if (dryRun) {
    return new InitFileResult({
      path: settingsPath,
      action: exists ? "would-update" : "would-create",
      note: `Would add Stop hook: ${hookCommand}`,
    })
  }

  yield* fs.makeDirectory(claudeDir, { recursive: true }).pipe(
    Effect.mapError(
      (err) =>
        new ConfigError({
          message: `Failed to create ${claudeDir}: ${err.message}`,
          configPath: settingsPath,
        }),
    ),
  )
  yield* fs.writeFileString(settingsPath, `${encodeClaudeSettings(nextSettings)}\n`).pipe(
    Effect.mapError(
      (err) =>
        new ConfigError({
          message: `Failed to write ${settingsPath}: ${err.message}`,
          configPath: settingsPath,
        }),
    ),
  )

  return new InitFileResult({
    path: settingsPath,
    action: exists ? "updated" : "created",
    note: `Added Stop hook: ${hookCommand}`,
  })
})

/**
 * Scaffolds `splint.config.ts` (or `.mts` for CommonJS packages) and optionally merges a
 * Claude Code `Stop` hook into `.claude/settings.json` (placed at the git repository root when inside a monorepo).
 */
export const runInit = Effect.fn("splint.init.run")(function* (
  targetDir: string,
  options?: InitOptions,
): Effect.fn.Return<InitReport, ConfigError, LinterService | FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const linterService = yield* LinterService

  const resolvedTarget = path.resolve(targetDir)
  const preset: InitPresetName = options?.preset ?? "anti-slop"
  const dryRun = options?.dryRun === true
  const force = options?.force === true
  const wantClaudeHook = options?.claudeHook === true

  const gitRoot = yield* findGitRepoRoot(resolvedTarget)
  const searchStopDir = gitRoot ?? resolvedTarget

  const [pm, detectedLinters, esmPackage, discoveredConfigPath] = yield* Effect.all([
    detectPackageManager(resolvedTarget, searchStopDir),
    linterService.detectLinters(resolvedTarget),
    isEsmPackage(resolvedTarget, searchStopDir),
    discoverSplintConfigPath(resolvedTarget),
  ])

  const existingInTarget =
    discoveredConfigPath !== null && path.dirname(discoveredConfigPath) === resolvedTarget
      ? discoveredConfigPath
      : null
  const existingInAncestor =
    discoveredConfigPath !== null && existingInTarget === null ? discoveredConfigPath : null

  const targetConfigPath =
    existingInTarget ??
    path.join(resolvedTarget, esmPackage ? "splint.config.ts" : "splint.config.mts")
  const files: Array<InitFileResult> = []

  if (existingInTarget !== null && !force) {
    files.push(
      new InitFileResult({
        path: existingInTarget,
        action: "skipped-exists",
        note: "Already exists (pass --force to overwrite).",
      }),
    )
  } else if (existingInAncestor !== null && !force) {
    files.push(
      new InitFileResult({
        path: existingInAncestor,
        action: "skipped-exists",
        note: "Inherited from ancestor directory (pass --force to create a local override in targetDir).",
      }),
    )
  } else if (dryRun) {
    files.push(
      new InitFileResult({
        path: targetConfigPath,
        action: existingInTarget !== null ? "would-overwrite" : "would-create",
        note: `All built-in handlers enabled by default (linter setup preset: ${preset})`,
      }),
    )
  } else {
    yield* fs.writeFileString(targetConfigPath, renderSplintConfigTemplate(preset)).pipe(
      Effect.mapError(
        (err) =>
          new ConfigError({
            message: `Failed to write ${targetConfigPath}: ${err.message}`,
            configPath: targetConfigPath,
          }),
      ),
    )
    files.push(
      new InitFileResult({
        path: targetConfigPath,
        action: existingInTarget !== null ? "overwritten" : "created",
        note: `All built-in handlers enabled by default (linter setup preset: ${preset})`,
      }),
    )
  }

  if (wantClaudeHook) {
    const effectiveConfigDir =
      existingInAncestor !== null && !force ? path.dirname(existingInAncestor) : resolvedTarget
    const relativeTarget = normalizePath(path.relative(searchStopDir, effectiveConfigDir))
    const hookTarget =
      relativeTarget.length > 0 && !relativeTarget.startsWith("..") ? relativeTarget : "."
    const hookResult = yield* configureClaudeHook(searchStopDir, hookTarget, pm, dryRun)
    files.push(hookResult)
  }

  return new InitReport({
    targetDir: resolvedTarget,
    packageManager: pm,
    detectedLinters: [...detectedLinters],
    preset,
    dryRun,
    files,
    nextSteps: [...buildNextSteps(pm, detectedLinters, preset, wantClaudeHook)],
  })
})

export const formatInitReport = (report: InitReport): string => {
  const lines: Array<string> = []
  lines.push(report.dryRun ? "SPLINT INIT (DRY RUN)" : "SPLINT INIT")
  lines.push(`Target:  ${report.targetDir}`)
  lines.push(
    `Linters: ${report.detectedLinters.length > 0 ? report.detectedLinters.join(", ") : "none detected"}`,
  )
  lines.push(`Preset:  ${report.preset}`)
  lines.push("")

  for (const file of report.files) {
    const suffix = file.note !== null ? ` — ${file.note}` : ""
    lines.push(`- [${file.action}] ${file.path}${suffix}`)
  }

  if (report.nextSteps.length > 0) {
    lines.push("")
    lines.push("Next steps:")
    for (const [idx, step] of report.nextSteps.entries()) {
      lines.push(`${idx + 1}. ${step}`)
    }
  }

  return lines.join("\n")
}

export const formatInitReportJson = (report: InitReport): string => encodeInitReportJson(report)
