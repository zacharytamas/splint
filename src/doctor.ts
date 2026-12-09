import { Effect, FileSystem, Path, Result, Schema } from "effect"
import type { ChildProcessSpawner } from "effect/process"
import { DEFAULT_CONFIG_LABEL, loadSplintConfig, withDefaultPresets } from "./configLoader.js"
import { LinterKind } from "./domain.js"
import type { SplintConfig } from "./handlers.js"
import { resolveRunLinterTargets, resolveWorkspaceRoot } from "./pipeline.js"
import { CodeGraphService } from "./services/CodeGraphService.js"
import {
  findConfigUpwards,
  type LinterTargetConfig,
  resolveRepoBinaryWithSource,
} from "./services/LinterAdapter.js"
import { LINTER_ADAPTERS, type LinterService } from "./services/LinterService.js"
import { resolveBinaryUpwards, runCommandOutput } from "./services/ProcessRunner.js"

export const DoctorCheckStatus = Schema.Literals(["ok", "warn", "error"])
export type DoctorCheckStatus = (typeof DoctorCheckStatus)["Type"]

export class DoctorCheck extends Schema.Class<DoctorCheck, { readonly brand: unique symbol }>(
  "splint/doctor/DoctorCheck",
)({
  id: Schema.String,
  label: Schema.String,
  status: DoctorCheckStatus,
  summary: Schema.String,
  detail: Schema.NullOr(Schema.String),
  hint: Schema.NullOr(Schema.String),
}) {}

export class DoctorReport extends Schema.Class<DoctorReport, { readonly brand: unique symbol }>(
  "splint/doctor/DoctorReport",
)({
  targetDir: Schema.String,
  configSource: Schema.NullOr(Schema.String),
  activeLinters: Schema.Array(LinterKind),
  ok: Schema.Boolean,
  checks: Schema.Array(DoctorCheck),
}) {}

export interface DoctorOptions {
  readonly splintConfigPath?: string | undefined
  readonly splintConfigOverride?: SplintConfig | undefined
  readonly linters?: ReadonlyArray<LinterTargetConfig> | undefined
  readonly biomeConfigPath?: string | undefined
  readonly oxlintConfigPath?: string | undefined
  readonly oxlintTypeAware?: boolean | undefined
}

const encodeDoctorJson = Schema.encodeSync(Schema.fromJsonString(DoctorReport, { space: 2 }))

const VERSION_PROBE_TIMEOUT = "5 seconds"
const CODEGRAPH_INSPECT_TIMEOUT = "10 seconds"

const findPackageUpwards = Effect.fnUntraced(function* (
  startDir: string,
  packageName: string,
): Effect.fn.Return<string | null, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  let current = path.resolve(startDir)

  while (true) {
    const candidate = path.join(current, "node_modules", packageName, "package.json")
    const exists = yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false))
    if (exists) {
      return candidate
    }
    const parent = path.dirname(current)
    if (parent === current) {
      return null
    }
    current = parent
  }
})

const checkLinterBinary = Effect.fnUntraced(function* (
  resolvedTarget: string,
  target: LinterTargetConfig,
): Effect.fn.Return<
  ReadonlyArray<DoctorCheck>,
  never,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const adapter = LINTER_ADAPTERS[target.name]
  const checks: Array<DoctorCheck> = []

  const explicitConfigPath =
    target.configPath !== undefined ? path.resolve(target.configPath) : null
  const explicitConfigExists =
    explicitConfigPath !== null
      ? yield* fs.exists(explicitConfigPath).pipe(Effect.orElseSucceed(() => false))
      : false
  const effectiveConfigPath =
    explicitConfigPath !== null
      ? explicitConfigPath
      : yield* findConfigUpwards(resolvedTarget, adapter.configCandidates)

  const resolvedBin = yield* resolveRepoBinaryWithSource(resolvedTarget, adapter.binaryName)
  const versionResult = yield* runCommandOutput(resolvedBin.path, ["--version"], {
    cwd: resolvedTarget,
  }).pipe(Effect.timeoutOption(VERSION_PROBE_TIMEOUT), Effect.result)

  const pkgName = target.name === "oxlint" ? "oxlint" : "@biomejs/biome"

  if (Result.isFailure(versionResult)) {
    checks.push(
      new DoctorCheck({
        id: `linter:${target.name}`,
        label: `Linter (${target.name})`,
        status: "error",
        summary: `${adapter.displayName} binary could not be executed (${resolvedBin.path}).`,
        detail: versionResult.failure.message,
        hint: `Install \`${pkgName}\` as a devDependency in this repository.`,
      }),
    )
  } else if (versionResult.success._tag === "None") {
    checks.push(
      new DoctorCheck({
        id: `linter:${target.name}`,
        label: `Linter (${target.name})`,
        status: "error",
        summary: `${adapter.displayName} binary timed out after ${VERSION_PROBE_TIMEOUT} (${resolvedBin.path}).`,
        detail: null,
        hint: `Verify \`${resolvedBin.path} --version\` runs cleanly in your shell.`,
      }),
    )
  } else if (versionResult.success.value.exitCode !== 0) {
    checks.push(
      new DoctorCheck({
        id: `linter:${target.name}`,
        label: `Linter (${target.name})`,
        status: "error",
        summary: `${adapter.displayName} binary exited with code ${versionResult.success.value.exitCode} (${resolvedBin.path}).`,
        detail: versionResult.success.value.stderr.trim() || null,
        hint: `Verify your ${adapter.displayName} installation or reinstall \`${pkgName}\`.`,
      }),
    )
  } else {
    const versionLine =
      versionResult.success.value.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.length > 0) ?? adapter.displayName
    if (explicitConfigPath !== null && !explicitConfigExists) {
      checks.push(
        new DoctorCheck({
          id: `linter:${target.name}`,
          label: `Linter (${target.name})`,
          status: "error",
          summary: `${versionLine} (${resolvedBin.source}: ${resolvedBin.path}) — configured config file not found.`,
          detail: `Config file not found: ${explicitConfigPath}`,
          hint: `Check the \`configPath\` for \`${target.name}\` in \`splint.config.ts\` or your \`--${target.name}-config\` flag.`,
        }),
      )
    } else {
      checks.push(
        new DoctorCheck({
          id: `linter:${target.name}`,
          label: `Linter (${target.name})`,
          status: effectiveConfigPath !== null ? "ok" : "warn",
          summary: `${versionLine} (${resolvedBin.source}: ${resolvedBin.path})`,
          detail:
            effectiveConfigPath !== null
              ? `Config: ${effectiveConfigPath}`
              : `No ${adapter.configCandidates.join(" / ")} found; ${adapter.displayName} defaults will be used.`,
          hint:
            effectiveConfigPath === null
              ? `Add a ${adapter.configCandidates[0]} config file so your IDE and Splint enforce the same rules.`
              : null,
        }),
      )
    }
  }

  if (target.name === "oxlint" && target.typeAware === true) {
    const tsgolintBin = yield* resolveBinaryUpwards(resolvedTarget, "tsgolint")
    const tsgolintPkg =
      tsgolintBin === null ? yield* findPackageUpwards(resolvedTarget, "oxlint-tsgolint") : null
    if (tsgolintBin !== null || tsgolintPkg !== null) {
      checks.push(
        new DoctorCheck({
          id: "linter:oxlint-tsgolint",
          label: "Oxlint type-aware",
          status: "ok",
          summary: "oxlint-tsgolint is installed for --type-aware rules.",
          detail: tsgolintBin ?? tsgolintPkg,
          hint: null,
        }),
      )
    } else {
      checks.push(
        new DoctorCheck({
          id: "linter:oxlint-tsgolint",
          label: "Oxlint type-aware",
          status: "error",
          summary: "Oxlint type-aware mode is enabled, but `oxlint-tsgolint` was not found.",
          detail: null,
          hint: "Install `oxlint-tsgolint` as a devDependency in this repository.",
        }),
      )
    }
  }

  return checks
})

/**
 * Inspects a repository's Splint setup (config discovery/validation, handler ID collisions,
 * linter configs & binaries, and read-only CodeGraph runtime/index health) without mutating files.
 */
export const runDoctor = Effect.fn("splint.doctor.run")(function* (
  targetDir: string,
  options?: DoctorOptions,
): Effect.fn.Return<
  DoctorReport,
  never,
  | LinterService
  | CodeGraphService
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | Path.Path
> {
  const path = yield* Path.Path
  const codeGraph = yield* CodeGraphService
  const resolvedTarget = path.resolve(targetDir)
  const checks: Array<DoctorCheck> = []

  let loadedConfig: SplintConfig | null = null
  let configSource: string | null = null

  if (options?.splintConfigOverride !== undefined) {
    loadedConfig = withDefaultPresets(options.splintConfigOverride)
    configSource = null
    checks.push(
      new DoctorCheck({
        id: "config",
        label: "Config",
        status: "ok",
        summary: "Using inline SplintConfig override.",
        detail: null,
        hint: null,
      }),
    )
  } else {
    const configResult = yield* loadSplintConfig(resolvedTarget, options?.splintConfigPath).pipe(
      Effect.result,
    )
    if (Result.isFailure(configResult)) {
      configSource = configResult.failure.configPath
      checks.push(
        new DoctorCheck({
          id: "config",
          label: "Config",
          status: "error",
          summary: configResult.failure.message,
          detail: `Path: ${configResult.failure.configPath}`,
          hint: "Fix the error in your Splint config and re-run `splint doctor`.",
        }),
      )
    } else {
      loadedConfig = configResult.success.config
      configSource = configResult.success.configPath
      const presetNames = (loadedConfig.presets ?? []).map((p) => p.name)
      const presetHandlerCount = (loadedConfig.presets ?? []).reduce(
        (sum, p) => sum + p.handlers.length,
        0,
      )
      const userHandlerCount = loadedConfig.handlers?.length ?? 0
      const excludeCount = loadedConfig.exclude?.length ?? 0
      const presetSummary =
        presetNames.length > 0
          ? `presets: ${presetNames.join(", ")} (${presetHandlerCount} handler(s))`
          : "presets: none"
      if (configSource !== null) {
        checks.push(
          new DoctorCheck({
            id: "config",
            label: "Config",
            status: "ok",
            summary: `Loaded ${configSource}`,
            detail: `${presetSummary}; ${userHandlerCount} custom handler(s); ${excludeCount} exclude pattern(s)`,
            hint: null,
          }),
        )
      } else {
        checks.push(
          new DoctorCheck({
            id: "config",
            label: "Config",
            status: "ok",
            summary: `Using default config (${DEFAULT_CONFIG_LABEL})`,
            detail: `${presetSummary}; 0 custom handler(s)`,
            hint: "Create a `splint.config.ts` to customize presets or add repo-specific rule handlers.",
          }),
        )
      }
    }
  }

  if (loadedConfig !== null) {
    const seenIds = new Set<string>()
    const duplicateIds = new Set<string>()
    for (const handler of loadedConfig.handlers ?? []) {
      if (seenIds.has(handler.id)) {
        duplicateIds.add(handler.id)
      } else {
        seenIds.add(handler.id)
      }
    }
    for (const preset of loadedConfig.presets ?? []) {
      for (const handler of preset.handlers) {
        if (seenIds.has(handler.id)) {
          duplicateIds.add(handler.id)
        } else {
          seenIds.add(handler.id)
        }
      }
    }
    if (duplicateIds.size > 0) {
      checks.push(
        new DoctorCheck({
          id: "config-duplicates",
          label: "Config handlers",
          status: "warn",
          summary: `Duplicate handler ID(s): ${Array.from(duplicateIds).join(", ")}`,
          detail:
            "Handlers with the same `id` share Rule Guide entries and `--rule` filter labels (matching order still depends on each handler's `match` clause).",
          hint: "Give each custom handler a distinct `id` (e.g. prefix with `repo/`).",
        }),
      )
    }
  }

  const { targets, usedDefaultFallback } = yield* resolveRunLinterTargets(
    resolvedTarget,
    { configPath: configSource, config: loadedConfig },
    options,
  )
  const activeLinters = targets.map((entry) => entry.name)

  if (usedDefaultFallback) {
    checks.push(
      new DoctorCheck({
        id: "linter-detection",
        label: "Linter detection",
        status: "warn",
        summary: "No Biome or Oxlint config detected; falling back to Biome defaults.",
        detail: `Searched upwards from ${resolvedTarget} to the repository root.`,
        hint: "Add a linter config file (or configure `linters` in `splint.config.ts`).",
      }),
    )
  }

  for (const target of targets) {
    const linterChecks = yield* checkLinterBinary(resolvedTarget, target)
    checks.push(...linterChecks)
  }

  const workspaceRoot = resolveWorkspaceRoot(resolvedTarget, configSource, path)
  const inspectResult = yield* codeGraph
    .inspectIndex(workspaceRoot)
    .pipe(Effect.timeoutOption(CODEGRAPH_INSPECT_TIMEOUT), Effect.result)

  if (Result.isFailure(inspectResult)) {
    checks.push(
      new DoctorCheck({
        id: "codegraph",
        label: "CodeGraph",
        status: "error",
        summary: inspectResult.failure.message,
        detail: inspectResult.failure.stderr.length > 0 ? inspectResult.failure.stderr : null,
        hint: "Reinstall `@zacharytamas/splint` so `@colbymchenry/codegraph` matches your platform.",
      }),
    )
  } else if (inspectResult.success._tag === "None") {
    checks.push(
      new DoctorCheck({
        id: "codegraph",
        label: "CodeGraph",
        status: "error",
        summary: `CodeGraph index inspection timed out after ${CODEGRAPH_INSPECT_TIMEOUT}.`,
        detail: `Workspace root: ${workspaceRoot}`,
        hint: "Check for locked `.codegraph/` SQLite files or rebuild the index.",
      }),
    )
  } else {
    const inspect = inspectResult.success.value
    if (!inspect.initialized) {
      checks.push(
        new DoctorCheck({
          id: "codegraph",
          label: "CodeGraph",
          status: "ok",
          summary: "CodeGraph runtime ready (index not yet initialized).",
          detail:
            "The local `.codegraph/` SQLite index is created automatically on the first run with diagnostics.",
          hint: null,
        }),
      )
    } else {
      const isComplete = inspect.indexState === "complete"
      checks.push(
        new DoctorCheck({
          id: "codegraph",
          label: "CodeGraph",
          status: isComplete ? "ok" : "warn",
          summary: `Index ${inspect.indexState ?? "unknown"} (${inspect.indexSummary.fileCount} files, ${inspect.indexSummary.nodeCount} symbols, ${inspect.indexSummary.edgeCount} edges)`,
          detail:
            inspect.staleFileCount > 0
              ? `${inspect.staleFileCount} changed file(s) pending incremental sync.`
              : "Index is up to date.",
          hint: !isComplete
            ? "Run `splint rank` or `splint check` to rebuild the incomplete CodeGraph index."
            : null,
        }),
      )
    }
  }

  const ok = checks.every((check) => check.status !== "error")

  return new DoctorReport({
    targetDir: resolvedTarget,
    configSource,
    activeLinters,
    ok,
    checks,
  })
})

const formatStatusBadge = (status: DoctorCheckStatus): "[OK]  " | "[WARN]" | "[ERR] " => {
  switch (status) {
    case "ok":
      return "[OK]  "
    case "warn":
      return "[WARN]"
    case "error":
      return "[ERR] "
  }
}

export const formatDoctorReport = (report: DoctorReport): string => {
  const lines: Array<string> = []
  lines.push("SPLINT DOCTOR")
  lines.push(`Target: ${report.targetDir}`)
  if (report.activeLinters.length > 0) {
    lines.push(`Active: ${report.activeLinters.join(", ")}`)
  }
  lines.push("")

  for (const check of report.checks) {
    lines.push(`${formatStatusBadge(check.status)} ${check.label}: ${check.summary}`)
    if (check.detail !== null) {
      lines.push(`       ${check.detail}`)
    }
    if (check.hint !== null) {
      lines.push(`       Hint: ${check.hint}`)
    }
  }

  const okCount = report.checks.filter((check) => check.status === "ok").length
  const warnCount = report.checks.filter((check) => check.status === "warn").length
  const errorCount = report.checks.filter((check) => check.status === "error").length

  lines.push("")
  lines.push(`Summary: ${okCount} ok, ${warnCount} warning(s), ${errorCount} error(s)`)
  return lines.join("\n")
}

export const formatDoctorReportJson = (report: DoctorReport): string => encodeDoctorJson(report)
