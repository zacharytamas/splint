import { Effect, FileSystem, Path, Result, Schema } from "effect"
import type { ChildProcessSpawner } from "effect/process"
import { loadSplintConfig, normalizeLinterEntries } from "./configLoader.js"
import { LinterKind, moduleExportsRefKey, symbolRefKey, UnresolvedEvidenceRef } from "./domain.js"
import type { DiagnosticInput, SplintConfig } from "./handlers.js"
import {
  CodeGraphService,
  type ModuleExportsRefRequest,
  type SymbolRefRequest,
} from "./services/CodeGraphService.js"
import { findConfigUpwards, type LinterTargetConfig } from "./services/LinterAdapter.js"
import {
  detectConfiguredLinters,
  LINTER_ADAPTERS,
  resolveLinterTargets,
} from "./services/LinterService.js"
import {
  PACKAGE_ROOT_DIR,
  resolveBinaryUpwards,
  runCommandOutput,
} from "./services/ProcessRunner.js"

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

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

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

const collectStaticEvidenceRefs = Effect.fnUntraced(function* (
  config: SplintConfig,
  resolvedTarget: string,
  activeLinters: ReadonlyArray<LinterKind>,
): Effect.fn.Return<{
  readonly symbolRefs: ReadonlyArray<SymbolRefRequest>
  readonly moduleExportRefs: ReadonlyArray<ModuleExportsRefRequest>
  readonly handlerIdsByRefKey: ReadonlyMap<string, ReadonlyArray<string>>
}> {
  const symbolRefs = new Map<string, SymbolRefRequest>()
  const moduleExportRefs = new Map<string, ModuleExportsRefRequest>()
  const handlerIdsByRefKey = new Map<string, Array<string>>()

  const addHandlerRef = (refKey: string, handlerId: string): void => {
    const existing = handlerIdsByRefKey.get(refKey)
    if (existing === undefined) {
      handlerIdsByRefKey.set(refKey, [handlerId])
    } else if (!existing.includes(handlerId)) {
      existing.push(handlerId)
    }
  }

  const probeDiag: DiagnosticInput = {
    filePath: "src/index.ts",
    absolutePath: `${resolvedTarget}/src/index.ts`,
    line: 1,
    column: 1,
    endLine: 1,
    endColumn: 1,
    category: "plugin",
    severity: "error",
    message: "",
    sourceLine: null,
    linter: activeLinters[0] ?? "biome",
    help: null,
    activeLinters: activeLinters.length > 0 ? activeLinters : ["biome"],
  }

  for (const handler of config.handlers ?? []) {
    const planOutcome = yield* Effect.try({
      try: () => handler.plan(probeDiag),
      catch: () => null,
    }).pipe(Effect.orElseSucceed(() => null))
    if (planOutcome === null || planOutcome.evidence === undefined) {
      continue
    }
    for (const req of planOutcome.evidence) {
      if (req._tag === "Symbol") {
        const refKey = symbolRefKey(req.filePath, req.symbolName)
        addHandlerRef(refKey, handler.id)
        if (!symbolRefs.has(refKey)) {
          symbolRefs.set(refKey, {
            refKey,
            filePath: req.filePath,
            symbolName: req.symbolName,
          })
        }
      } else if (req._tag === "ModuleExports") {
        const refKey = moduleExportsRefKey(req.filePath)
        addHandlerRef(refKey, handler.id)
        if (!moduleExportRefs.has(refKey)) {
          moduleExportRefs.set(refKey, {
            refKey,
            filePath: req.filePath,
          })
        }
      }
    }
  }

  return {
    symbolRefs: Array.from(symbolRefs.values()),
    moduleExportRefs: Array.from(moduleExportRefs.values()),
    handlerIdsByRefKey,
  }
})

const validateRefsOnDisk = Effect.fnUntraced(function* (
  resolvedTarget: string,
  symbolRefs: ReadonlyArray<SymbolRefRequest>,
  moduleExportRefs: ReadonlyArray<ModuleExportsRefRequest>,
): Effect.fn.Return<
  ReadonlyArray<UnresolvedEvidenceRef>,
  never,
  FileSystem.FileSystem | Path.Path
> {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const unresolved: Array<UnresolvedEvidenceRef> = []

  for (const ref of symbolRefs) {
    const absPath = path.resolve(resolvedTarget, ref.filePath)
    const exists = yield* fs.exists(absPath).pipe(Effect.orElseSucceed(() => false))
    if (!exists) {
      unresolved.push(
        new UnresolvedEvidenceRef({
          refKey: ref.refKey,
          kind: "symbol",
          target: `${ref.filePath}::${ref.symbolName}`,
          reason: `File \`${ref.filePath}\` does not exist.`,
        }),
      )
      continue
    }
    const content = yield* fs.readFileString(absPath).pipe(Effect.orElseSucceed(() => null))
    if (content !== null) {
      const symbolRegex = new RegExp(`\\b${escapeRegExp(ref.symbolName)}\\b`)
      if (!symbolRegex.test(content)) {
        unresolved.push(
          new UnresolvedEvidenceRef({
            refKey: ref.refKey,
            kind: "symbol",
            target: `${ref.filePath}::${ref.symbolName}`,
            reason: `Symbol \`${ref.symbolName}\` was not found in \`${ref.filePath}\`.`,
          }),
        )
      }
    }
  }

  for (const ref of moduleExportRefs) {
    const absPath = path.resolve(resolvedTarget, ref.filePath)
    const exists = yield* fs.exists(absPath).pipe(Effect.orElseSucceed(() => false))
    if (!exists) {
      unresolved.push(
        new UnresolvedEvidenceRef({
          refKey: ref.refKey,
          kind: "moduleExports",
          target: ref.filePath,
          reason: `File \`${ref.filePath}\` does not exist.`,
        }),
      )
    }
  }

  return unresolved
})

const checkLinterBinary = Effect.fnUntraced(function* (
  resolvedTarget: string,
  target: LinterTargetConfig,
): Effect.fn.Return<
  ReadonlyArray<DoctorCheck>,
  never,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const path = yield* Path.Path
  const adapter = LINTER_ADAPTERS[target.name]
  const checks: Array<DoctorCheck> = []

  const effectiveConfigPath =
    target.configPath !== undefined
      ? path.resolve(target.configPath)
      : yield* findConfigUpwards(resolvedTarget, adapter.configCandidates)

  const repoBin = yield* resolveBinaryUpwards(resolvedTarget, adapter.binaryName)
  const bundledBin =
    repoBin === null ? yield* resolveBinaryUpwards(PACKAGE_ROOT_DIR, adapter.binaryName) : null
  const binaryPath = repoBin ?? bundledBin ?? adapter.binaryName
  const binarySource = repoBin !== null ? "repo" : bundledBin !== null ? "bundled" : "PATH"

  const versionResult = yield* runCommandOutput(binaryPath, ["--version"], {
    cwd: resolvedTarget,
  }).pipe(Effect.result)

  const installCmd = target.name === "oxlint" ? "pnpm add -D oxlint" : "pnpm add -D @biomejs/biome"

  if (Result.isFailure(versionResult)) {
    checks.push(
      new DoctorCheck({
        id: `linter:${target.name}`,
        label: `Linter (${target.name})`,
        status: "error",
        summary: `${adapter.displayName} binary could not be executed (${binaryPath}).`,
        detail: versionResult.failure.message,
        hint: `Install ${adapter.displayName} in this repository: \`${installCmd}\`.`,
      }),
    )
  } else if (versionResult.success.exitCode !== 0) {
    checks.push(
      new DoctorCheck({
        id: `linter:${target.name}`,
        label: `Linter (${target.name})`,
        status: "error",
        summary: `${adapter.displayName} binary exited with code ${versionResult.success.exitCode} (${binaryPath}).`,
        detail: versionResult.success.stderr.trim() || null,
        hint: `Verify your ${adapter.displayName} installation or reinstall with \`${installCmd}\`.`,
      }),
    )
  } else {
    const versionLine =
      versionResult.success.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.length > 0) ?? adapter.displayName
    checks.push(
      new DoctorCheck({
        id: `linter:${target.name}`,
        label: `Linter (${target.name})`,
        status: effectiveConfigPath !== null ? "ok" : "warn",
        summary: `${versionLine} (${binarySource}: ${binaryPath})`,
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
          hint: "Install it with: `pnpm add -D oxlint-tsgolint`.",
        }),
      )
    }
  }

  return checks
})

/**
 * Inspects a repository's Splint setup (config discovery/validation, linter configs & binaries,
 * CodeGraph runtime/index health, and static handler `evidence.*` references) without mutating files.
 */
export const runDoctor = Effect.fn("splint.doctor")(function* (
  targetDir: string,
  options?: DoctorOptions,
): Effect.fn.Return<
  DoctorReport,
  never,
  CodeGraphService | ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const path = yield* Path.Path
  const codeGraph = yield* CodeGraphService
  const resolvedTarget = path.resolve(targetDir)
  const checks: Array<DoctorCheck> = []

  let loadedConfig: SplintConfig | null = null
  let configSource: string | null = null

  if (options?.splintConfigOverride !== undefined) {
    loadedConfig = options.splintConfigOverride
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
            summary: "Using default config (presets.typescriptBoundary())",
            detail: `${presetSummary}; 0 custom handler(s)`,
            hint: "Create a `splint.config.ts` to customize presets or add repo-specific rule handlers.",
          }),
        )
      }

      const seenUserIds = new Set<string>()
      const duplicateUserIds = new Set<string>()
      for (const handler of loadedConfig.handlers ?? []) {
        if (seenUserIds.has(handler.id)) {
          duplicateUserIds.add(handler.id)
        } else {
          seenUserIds.add(handler.id)
        }
      }
      if (duplicateUserIds.size > 0) {
        checks.push(
          new DoctorCheck({
            id: "config-duplicates",
            label: "Config handlers",
            status: "warn",
            summary: `Duplicate custom handler ID(s): ${Array.from(duplicateUserIds).join(", ")}`,
            detail:
              "Handlers are evaluated in order (first match wins), so later duplicates may be shadowed.",
            hint: "Give each custom handler in `splint.config.ts` a distinct `id`.",
          }),
        )
      }
    }
  }

  const configBaseDir = configSource !== null ? path.dirname(configSource) : resolvedTarget
  const configTargets =
    loadedConfig?.linters !== undefined
      ? normalizeLinterEntries(loadedConfig.linters).map((entry) =>
          entry.configPath !== undefined && !path.isAbsolute(entry.configPath)
            ? { ...entry, configPath: path.resolve(configBaseDir, entry.configPath) }
            : entry,
        )
      : undefined

  const hasExplicitTargets =
    (options?.linters !== undefined && options.linters.length > 0) ||
    (configTargets !== undefined && configTargets.length > 0)
  const detectedLinters = hasExplicitTargets ? [] : yield* detectConfiguredLinters(resolvedTarget)

  if (
    !hasExplicitTargets &&
    detectedLinters.length === 0 &&
    options?.biomeConfigPath === undefined &&
    options?.oxlintConfigPath === undefined &&
    options?.oxlintTypeAware !== true
  ) {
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

  const targets = resolveLinterTargets({
    explicitTargets: options?.linters,
    configTargets,
    detectedLinters,
    biomeConfigPath: options?.biomeConfigPath,
    oxlintConfigPath: options?.oxlintConfigPath,
    oxlintTypeAware: options?.oxlintTypeAware,
  })
  const activeLinters = targets.map((entry) => entry.name)

  for (const target of targets) {
    const linterChecks = yield* checkLinterBinary(resolvedTarget, target)
    checks.push(...linterChecks)
  }

  const staticRefs =
    loadedConfig !== null
      ? yield* collectStaticEvidenceRefs(loadedConfig, resolvedTarget, activeLinters)
      : {
          symbolRefs: [],
          moduleExportRefs: [],
          handlerIdsByRefKey: new Map<string, ReadonlyArray<string>>(),
        }
  const totalStaticRefs = staticRefs.symbolRefs.length + staticRefs.moduleExportRefs.length

  const inspectResult = yield* codeGraph
    .inspectIndex(resolvedTarget, {
      symbolRefs: staticRefs.symbolRefs,
      moduleExportRefs: staticRefs.moduleExportRefs,
    })
    .pipe(Effect.result)

  let unresolvedRefs: ReadonlyArray<UnresolvedEvidenceRef> = []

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
    if (totalStaticRefs > 0) {
      unresolvedRefs = yield* validateRefsOnDisk(
        resolvedTarget,
        staticRefs.symbolRefs,
        staticRefs.moduleExportRefs,
      )
    }
  } else {
    const inspect = inspectResult.success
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
      if (totalStaticRefs > 0) {
        unresolvedRefs = yield* validateRefsOnDisk(
          resolvedTarget,
          staticRefs.symbolRefs,
          staticRefs.moduleExportRefs,
        )
      }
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
      unresolvedRefs = inspect.unresolvedReferences
    }
  }

  if (totalStaticRefs > 0) {
    if (unresolvedRefs.length === 0) {
      checks.push(
        new DoctorCheck({
          id: "evidence-refs",
          label: "Evidence refs",
          status: "ok",
          summary: `All ${totalStaticRefs} static handler evidence reference(s) resolved.`,
          detail: null,
          hint: null,
        }),
      )
    } else {
      for (const ref of unresolvedRefs) {
        const owners = staticRefs.handlerIdsByRefKey.get(ref.refKey) ?? []
        const ownerLabel =
          owners.length > 0 ? `Handler ${owners.map((id) => `"${id}"`).join(", ")}` : "Config"
        checks.push(
          new DoctorCheck({
            id: `evidence-ref:${ref.refKey}`,
            label: "Evidence ref",
            status: "warn",
            summary: `${ownerLabel} references unresolved \`${ref.refKey}\`.`,
            detail: ref.reason,
            hint: "Update the path/symbol name in `splint.config.ts` or remove the stale evidence request.",
          }),
        )
      }
    }
  }

  const ok = checks.every((check) => check.status !== "error")

  return new DoctorReport({
    targetDir,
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

  let okCount = 0
  let warnCount = 0
  let errorCount = 0

  for (const check of report.checks) {
    if (check.status === "ok") {
      okCount += 1
    } else if (check.status === "warn") {
      warnCount += 1
    } else {
      errorCount += 1
    }
    lines.push(`${formatStatusBadge(check.status)} ${check.label}: ${check.summary}`)
    if (check.detail !== null) {
      lines.push(`       ${check.detail}`)
    }
    if (check.hint !== null) {
      lines.push(`       Hint: ${check.hint}`)
    }
  }

  lines.push("")
  lines.push(`Summary: ${okCount} ok, ${warnCount} warning(s), ${errorCount} error(s)`)
  return lines.join("\n")
}

export const formatDoctorReportJson = (report: DoctorReport): string => encodeDoctorJson(report)
