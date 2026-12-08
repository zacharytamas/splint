import { Effect, FileSystem, Path, Schema } from "effect"
import { ConfigError, LinterKind } from "./domain.js"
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
    command: Schema.String,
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

const decodeClaudeSettings = Schema.decodeUnknownEffect(Schema.fromJsonString(ClaudeSettingsSchema))
const encodeClaudeSettings = Schema.encodeSync(
  Schema.fromJsonString(ClaudeSettingsSchema, { space: 2 }),
)
const encodeInitReportJson = Schema.encodeSync(Schema.fromJsonString(InitReport, { space: 2 }))

const CONFIG_CANDIDATES = [
  "splint.config.ts",
  "splint.config.mts",
  "splint.config.mjs",
  "splint.config.js",
] as const

const detectPackageManager = Effect.fnUntraced(function* (
  resolvedTarget: string,
): Effect.fn.Return<PackageManagerKind, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  let current = resolvedTarget

  while (true) {
    if (
      yield* fs.exists(path.join(current, "pnpm-lock.yaml")).pipe(Effect.orElseSucceed(() => false))
    ) {
      return "pnpm"
    }
    if (
      (yield* fs.exists(path.join(current, "bun.lock")).pipe(Effect.orElseSucceed(() => false))) ||
      (yield* fs.exists(path.join(current, "bun.lockb")).pipe(Effect.orElseSucceed(() => false)))
    ) {
      return "bun"
    }
    if (yield* fs.exists(path.join(current, "yarn.lock")).pipe(Effect.orElseSucceed(() => false))) {
      return "yarn"
    }
    if (
      yield* fs
        .exists(path.join(current, "package-lock.json"))
        .pipe(Effect.orElseSucceed(() => false))
    ) {
      return "npm"
    }
    const hasGit = yield* fs
      .exists(path.join(current, ".git"))
      .pipe(Effect.orElseSucceed(() => false))
    if (hasGit) {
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
): Effect.fn.Return<boolean, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const pkgPath = path.join(resolvedTarget, "package.json")
  const raw = yield* fs.readFileString(pkgPath).pipe(Effect.orElseSucceed(() => null))
  if (raw === null) {
    return true
  }
  const decoded = decodePackageJsonType(raw)
  return decoded._tag === "Some" && decoded.value.type === "module"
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

export const renderSplintConfigTemplate = (preset: InitPresetName): string =>
  [
    'import { defineConfig, presets } from "@zacharytamas/splint"',
    "",
    "export default defineConfig({",
    `  presets: [${presetCallExpression(preset)}],`,
    "",
    "  // Add repo-specific rule handlers here (checked before presets; first match wins).",
    "  // Tip: run `splint rank . --unmatched` to generate starter handlers for uncovered rules.",
    "  handlers: [],",
    "})",
    "",
  ].join("\n")

const buildNextSteps = (
  pm: PackageManagerKind,
  detectedLinters: ReadonlyArray<LinterKind>,
  preset: InitPresetName,
  claudeHookConfigured: boolean,
): ReadonlyArray<string> => {
  const exec = execPrefixFor(pm)
  const steps: Array<string> = []

  if (detectedLinters.length === 0) {
    steps.push(
      `Add a Biome (\`biome.json\`) or Oxlint (\`oxlint.config.ts\`) config extending \`@zacharytamas/splint/configs/${preset}\` (Biome) or \`oxlintConfigs.antiSlop()\` (Oxlint).`,
    )
  } else {
    if (detectedLinters.includes("biome")) {
      steps.push(
        `In \`biome.json\`, add \`"extends": ["@zacharytamas/splint/configs/${preset}"]\` to share the matching rules between your IDE and Splint.`,
      )
    }
    if (detectedLinters.includes("oxlint")) {
      const oxHelper =
        preset === "typescript-boundary"
          ? "oxlintConfigs.typescriptBoundary()"
          : "oxlintConfigs.antiSlop()"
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

const configureClaudeHook = Effect.fnUntraced(function* (
  resolvedTarget: string,
  pm: PackageManagerKind,
  dryRun: boolean,
): Effect.fn.Return<InitFileResult, ConfigError, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const claudeDir = path.join(resolvedTarget, ".claude")
  const settingsPath = path.join(claudeDir, "settings.json")
  const hookCommand = `${execPrefixFor(pm)} splint check . --changed --diff --hook claude --limit 5`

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
      current = yield* decodeClaudeSettings(raw).pipe(
        Effect.mapError(
          (err) =>
            new ConfigError({
              message: `Invalid JSON in ${settingsPath}: ${err.message}`,
              configPath: settingsPath,
            }),
        ),
      )
    }
  }

  const existingStops = current.hooks?.Stop ?? []
  const alreadyHasSplint = existingStops.some((group) =>
    group.hooks.some((entry) => entry.command.includes("splint check")),
  )
  if (alreadyHasSplint) {
    return new InitFileResult({
      path: settingsPath,
      action: "already-configured",
      note: "Claude Code Stop hook already contains a `splint check` command.",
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
 * Claude Code `Stop` hook into `.claude/settings.json`.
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

  const [pm, detectedLinters, esmPackage] = yield* Effect.all([
    detectPackageManager(resolvedTarget),
    linterService.detectLinters(resolvedTarget),
    isEsmPackage(resolvedTarget),
  ])

  let existingConfigPath: string | null = null
  for (const candidate of CONFIG_CANDIDATES) {
    const candidatePath = path.join(resolvedTarget, candidate)
    if (yield* fs.exists(candidatePath).pipe(Effect.orElseSucceed(() => false))) {
      existingConfigPath = candidatePath
      break
    }
  }

  const targetConfigPath =
    existingConfigPath ??
    path.join(resolvedTarget, esmPackage ? "splint.config.ts" : "splint.config.mts")
  const files: Array<InitFileResult> = []

  if (existingConfigPath !== null && !force) {
    files.push(
      new InitFileResult({
        path: existingConfigPath,
        action: "skipped-exists",
        note: "Already exists (pass --force to overwrite).",
      }),
    )
  } else if (dryRun) {
    files.push(
      new InitFileResult({
        path: targetConfigPath,
        action: existingConfigPath !== null ? "would-overwrite" : "would-create",
        note: `Preset: ${presetCallExpression(preset)}`,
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
        action: existingConfigPath !== null ? "overwritten" : "created",
        note: `Preset: ${presetCallExpression(preset)}`,
      }),
    )
  }

  if (wantClaudeHook) {
    const hookResult = yield* configureClaudeHook(resolvedTarget, pm, dryRun)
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
