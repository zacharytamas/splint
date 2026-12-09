import { Effect, FileSystem, Path } from "effect"
import { loadSplintConfig, normalizeLinterEntries, withDefaultPresets } from "./configLoader.js"
import {
  type CodeGraphError,
  type ConfigError,
  DEFAULT_NEARBY_TYPE_SCOPES,
  EnrichedDiagnostic,
  exampleImportersRefKey,
  type GitDiffError,
  IndexSummary,
  LintDiagnostic,
  type LinterError,
  type LinterKind,
  locationKey,
  moduleExportsRefKey,
  packetGroupKey,
  RuleGuideEntry,
  type SchemaProximity,
  SharedEvidence,
  type SplintReport,
  SymbolContext,
  symbolRefKey,
} from "./domain.js"
import { DEFAULT_FILE_IMPORTER_LIMIT } from "./enrichment/fileImporters.js"
import {
  compileHandlerIndex,
  type DiagnosticInput,
  type MatchedPlan,
  matchesPathPattern,
  normalizePath,
  planDiagnosticEffect,
  resolveHandlers,
  type SplintConfig,
} from "./handlers.js"
import { buildSplintReport, extractLineSnippet } from "./scoring.js"
import {
  type BatchEnrichmentRequest,
  CodeGraphService,
  type ExampleImportersRefRequest,
  type LocationEnrichmentPlan,
  type ModuleExportsRefRequest,
  type SymbolRefRequest,
} from "./services/CodeGraphService.js"
import { GitDiffService, type LineRange, rangeOverlaps } from "./services/GitDiffService.js"
import {
  type LinterInputFormat,
  LinterService,
  type LinterTargetConfig,
  resolveLinterTargets,
} from "./services/LinterService.js"

export interface AnalyzeOptions {
  readonly splintConfigPath?: string | undefined
  readonly splintConfigOverride?: SplintConfig | undefined
  readonly linters?: ReadonlyArray<LinterTargetConfig> | undefined
  readonly biomeConfigPath?: string | undefined
  readonly oxlintConfigPath?: string | undefined
  readonly oxlintTypeAware?: boolean | undefined
  readonly files?: ReadonlyArray<string> | undefined
  readonly changed?: boolean | undefined
  readonly diff?: boolean | undefined
  readonly baseRef?: string | undefined
  readonly exclude?: ReadonlyArray<string> | undefined
  readonly includeTestCallers?: boolean | undefined
}

export interface EnrichJsonOptions {
  readonly splintConfigPath?: string | undefined
  readonly splintConfigOverride?: SplintConfig | undefined
  readonly exclude?: ReadonlyArray<string> | undefined
  readonly includeTestCallers?: boolean | undefined
  readonly inputBaseDir?: string | undefined
}

export const INLINE_CONFIG_SOURCE = "<inline>"

const resolveSplintConfig = (
  resolvedTarget: string,
  options?: {
    readonly splintConfigPath?: string | undefined
    readonly splintConfigOverride?: SplintConfig | undefined
  },
) =>
  options?.splintConfigOverride !== undefined
    ? Effect.succeed({
        config: withDefaultPresets(options.splintConfigOverride),
        configPath: INLINE_CONFIG_SOURCE,
      })
    : loadSplintConfig(resolvedTarget, options?.splintConfigPath)

const emptyContext = new SymbolContext({
  enclosingSymbol: null,
  callers: [],
  callees: [],
  nearbyTypes: [],
})

const emptySharedEvidence = new SharedEvidence({
  symbols: [],
  moduleExports: [],
  exampleImporters: [],
  unresolvedReferences: [],
})

const DEFAULT_IMPORT_CYCLE_LIMIT = 3

const mergeOptionalLimit = (
  current: { unlimited: boolean; limit: number | undefined },
  incoming: number | undefined,
): void => {
  if (incoming === undefined) {
    current.unlimited = true
    current.limit = undefined
    return
  }
  if (current.unlimited) {
    return
  }
  current.limit = current.limit === undefined ? incoming : Math.max(current.limit, incoming)
}

export const buildBatchRequest = (
  planned: ReadonlyArray<{ readonly diagnostic: LintDiagnostic; readonly matched: MatchedPlan }>,
): {
  readonly batchRequest: BatchEnrichmentRequest
  readonly refKeysByDiagnosticIndex: ReadonlyArray<ReadonlyArray<string>>
  readonly handlerRequestsTestCallers: boolean
} => {
  const locPlans = new Map<
    string,
    {
      readonly key: string
      readonly filePath: string
      readonly line: number
      readonly columns: Set<number>
      wantCallers: boolean
      wantTransitiveCallers: boolean
      wantCallerSnippets: boolean
      callerLimit: { unlimited: boolean; limit: number | undefined }
      wantCallees: boolean
      wantCalleeSignatures: boolean
      wantCalleeDocstrings: boolean
      calleeLimit: { unlimited: boolean; limit: number | undefined }
      wantNearbyTypes: boolean
      nearbyTypeScopes: Set<SchemaProximity>
      nearbyTypeLimit: { unlimited: boolean; limit: number | undefined }
      wantImportCycles: boolean
      importCycleLimit: number
      wantFileImporters: boolean
      wantFileImporterTests: boolean
      wantFileImporterSnippets: boolean
      fileImporterLimit: number
    }
  >()

  const symbolRefs = new Map<string, SymbolRefRequest>()
  const moduleExportRefs = new Map<string, ModuleExportsRefRequest>()
  const exampleImporterRefs = new Map<
    string,
    {
      readonly refKey: string
      readonly specifier: string
      readonly limitState: { unlimited: boolean; limit: number | undefined }
    }
  >()
  const refKeysByDiagnosticIndex: Array<Array<string>> = []
  let handlerRequestsTestCallers = false

  for (const entry of planned) {
    const diag = entry.diagnostic
    const locKey = locationKey(diag.filePath, diag.line)
    let locPlan = locPlans.get(locKey)
    if (locPlan === undefined) {
      locPlan = {
        key: locKey,
        filePath: diag.filePath,
        line: diag.line,
        columns: new Set<number>(),
        wantCallers: false,
        wantTransitiveCallers: false,
        wantCallerSnippets: false,
        callerLimit: { unlimited: false, limit: undefined },
        wantCallees: false,
        wantCalleeSignatures: false,
        wantCalleeDocstrings: false,
        calleeLimit: { unlimited: false, limit: undefined },
        wantNearbyTypes: false,
        nearbyTypeScopes: new Set<SchemaProximity>(),
        nearbyTypeLimit: { unlimited: false, limit: undefined },
        wantImportCycles: false,
        importCycleLimit: 0,
        wantFileImporters: false,
        wantFileImporterTests: false,
        wantFileImporterSnippets: false,
        fileImporterLimit: 0,
      }
      locPlans.set(locKey, locPlan)
    }
    if (diag.column > 0) {
      locPlan.columns.add(diag.column)
    }

    const diagRefKeys: Array<string> = []
    const requests = entry.matched.plan.evidence ?? [{ _tag: "EnclosingSymbol" }]

    for (const req of requests) {
      switch (req._tag) {
        case "EnclosingSymbol":
          break
        case "Callers":
          locPlan.wantCallers = true
          if (req.includeTransitive !== false) {
            locPlan.wantTransitiveCallers = true
          }
          if (req.includeTests === true) {
            handlerRequestsTestCallers = true
          }
          if (req.includeSnippets !== false) {
            locPlan.wantCallerSnippets = true
          }
          mergeOptionalLimit(locPlan.callerLimit, req.limit)
          break
        case "Callees":
          locPlan.wantCallees = true
          if (req.includeSignatures !== false) {
            locPlan.wantCalleeSignatures = true
          }
          if (req.includeDocstrings === true) {
            locPlan.wantCalleeDocstrings = true
          }
          mergeOptionalLimit(locPlan.calleeLimit, req.limit)
          break
        case "NearbyTypes":
          locPlan.wantNearbyTypes = true
          for (const scope of req.scopes ?? DEFAULT_NEARBY_TYPE_SCOPES) {
            locPlan.nearbyTypeScopes.add(scope)
          }
          mergeOptionalLimit(locPlan.nearbyTypeLimit, req.limit)
          break
        case "ImportCycles":
          locPlan.wantImportCycles = true
          locPlan.importCycleLimit = Math.max(
            locPlan.importCycleLimit,
            req.limit ?? DEFAULT_IMPORT_CYCLE_LIMIT,
          )
          break
        case "FileImporters":
          locPlan.wantFileImporters = true
          if (req.includeTests === true) {
            locPlan.wantFileImporterTests = true
          }
          if (req.includeSnippets === true) {
            locPlan.wantFileImporterSnippets = true
          }
          locPlan.fileImporterLimit = Math.max(
            locPlan.fileImporterLimit,
            req.limit ?? DEFAULT_FILE_IMPORTER_LIMIT,
          )
          break
        case "Symbol": {
          const refKey = symbolRefKey(req.filePath, req.symbolName)
          diagRefKeys.push(refKey)
          if (!symbolRefs.has(refKey)) {
            symbolRefs.set(refKey, {
              refKey,
              filePath: req.filePath,
              symbolName: req.symbolName,
            })
          }
          break
        }
        case "ModuleExports": {
          const refKey = moduleExportsRefKey(req.filePath)
          diagRefKeys.push(refKey)
          if (!moduleExportRefs.has(refKey)) {
            moduleExportRefs.set(refKey, {
              refKey,
              filePath: req.filePath,
            })
          }
          break
        }
        case "ExampleImporters": {
          const refKey = exampleImportersRefKey(req.specifier)
          diagRefKeys.push(refKey)
          let existing = exampleImporterRefs.get(refKey)
          if (existing === undefined) {
            existing = {
              refKey,
              specifier: req.specifier,
              limitState: { unlimited: false, limit: undefined },
            }
            exampleImporterRefs.set(refKey, existing)
          }
          mergeOptionalLimit(existing.limitState, req.limit)
          break
        }
      }
    }

    refKeysByDiagnosticIndex.push(Array.from(new Set(diagRefKeys)))
  }

  const locationPlans: Array<LocationEnrichmentPlan> = Array.from(locPlans.values()).map(
    (plan) => ({
      key: plan.key,
      filePath: plan.filePath,
      line: plan.line,
      columns: plan.columns.size > 0 ? Array.from(plan.columns).sort((a, b) => a - b) : undefined,
      wantCallers: plan.wantCallers,
      wantCallerSnippets: plan.wantCallerSnippets,
      callerLimit: plan.callerLimit.unlimited ? undefined : plan.callerLimit.limit,
      wantCallees: plan.wantCallees,
      wantCalleeSignatures: plan.wantCalleeSignatures,
      wantCalleeDocstrings: plan.wantCalleeDocstrings,
      calleeLimit: plan.calleeLimit.unlimited ? undefined : plan.calleeLimit.limit,
      wantNearbyTypes: plan.wantNearbyTypes,
      nearbyTypeScopes:
        plan.nearbyTypeScopes.size > 0 ? Array.from(plan.nearbyTypeScopes) : undefined,
      nearbyTypeLimit: plan.nearbyTypeLimit.unlimited ? undefined : plan.nearbyTypeLimit.limit,
      wantTransitiveCallers: plan.wantTransitiveCallers,
      wantImportCycles: plan.wantImportCycles,
      importCycleLimit: plan.wantImportCycles ? plan.importCycleLimit : undefined,
      wantFileImporters: plan.wantFileImporters,
      wantFileImporterTests: plan.wantFileImporterTests,
      wantFileImporterSnippets: plan.wantFileImporterSnippets,
      fileImporterLimit: plan.wantFileImporters ? plan.fileImporterLimit : undefined,
    }),
  )

  const finalizedExampleRefs: Array<ExampleImportersRefRequest> = Array.from(
    exampleImporterRefs.values(),
  ).map((entry) => ({
    refKey: entry.refKey,
    specifier: entry.specifier,
    limit: entry.limitState.unlimited ? undefined : entry.limitState.limit,
  }))

  return {
    batchRequest: {
      locationPlans,
      symbolRefs: Array.from(symbolRefs.values()),
      moduleExportRefs: Array.from(moduleExportRefs.values()),
      exampleImporterRefs: finalizedExampleRefs,
    },
    refKeysByDiagnosticIndex,
    handlerRequestsTestCallers,
  }
}

export const resolveWorkspaceRoot = (
  resolvedTarget: string,
  configPath: string | null,
  path: Path.Path,
): string => {
  if (configPath === null || configPath === INLINE_CONFIG_SOURCE) {
    return resolvedTarget
  }
  const configBaseDir = path.dirname(configPath)
  const rel = path.relative(configBaseDir, resolvedTarget)
  if (rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel)) {
    return configBaseDir
  }
  return resolvedTarget
}

export interface ResolvedRunLinterTargets {
  readonly targets: ReadonlyArray<LinterTargetConfig>
  readonly usedDefaultFallback: boolean
}

export const resolveRunLinterTargets = Effect.fn("splint.resolveRunLinterTargets")(function* (
  resolvedTarget: string,
  loaded: {
    readonly configPath: string | null
    readonly config: SplintConfig | null
  },
  options?: {
    readonly linters?: ReadonlyArray<LinterTargetConfig> | undefined
    readonly biomeConfigPath?: string | undefined
    readonly oxlintConfigPath?: string | undefined
    readonly oxlintTypeAware?: boolean | undefined
  },
): Effect.fn.Return<ResolvedRunLinterTargets, never, LinterService | Path.Path> {
  const linterService = yield* LinterService
  const path = yield* Path.Path
  const configBaseDir =
    loaded.configPath !== null && loaded.configPath !== INLINE_CONFIG_SOURCE
      ? path.dirname(loaded.configPath)
      : resolvedTarget
  const configTargets =
    loaded.config?.linters !== undefined
      ? normalizeLinterEntries(loaded.config.linters).map((entry) =>
          entry.configPath !== undefined && !path.isAbsolute(entry.configPath)
            ? { ...entry, configPath: path.resolve(configBaseDir, entry.configPath) }
            : entry,
        )
      : undefined
  const hasExplicitTargets =
    (options?.linters !== undefined && options.linters.length > 0) ||
    (configTargets !== undefined && configTargets.length > 0)
  const detectedLinters = hasExplicitTargets
    ? []
    : yield* linterService.detectLinters(resolvedTarget)

  const usedDefaultFallback =
    !hasExplicitTargets &&
    detectedLinters.length === 0 &&
    options?.biomeConfigPath === undefined &&
    options?.oxlintConfigPath === undefined &&
    options?.oxlintTypeAware !== true

  const targets = resolveLinterTargets({
    explicitTargets: options?.linters,
    configTargets,
    detectedLinters,
    biomeConfigPath: options?.biomeConfigPath,
    oxlintConfigPath: options?.oxlintConfigPath,
    oxlintTypeAware: options?.oxlintTypeAware,
  })
  return { targets, usedDefaultFallback }
})

export const enrichDiagnostics = Effect.fn("splint.enrichDiagnostics")(function* (params: {
  readonly targetDir: string
  readonly workspaceRoot?: string | undefined
  readonly diagnostics: ReadonlyArray<LintDiagnostic>
  readonly config: SplintConfig
  readonly configSource: string | null
  readonly linters: ReadonlyArray<LinterKind>
  readonly cliExclude?: ReadonlyArray<string> | undefined
  readonly includeTestCallers?: boolean | undefined
  readonly diffLinesByFile?: ReadonlyMap<string, ReadonlyArray<LineRange>> | undefined
}): Effect.fn.Return<
  SplintReport,
  CodeGraphError | ConfigError,
  CodeGraphService | FileSystem.FileSystem | Path.Path
> {
  const codeGraph = yield* CodeGraphService
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const resolvedTarget = path.resolve(params.targetDir)
  const resolvedGraphRoot =
    params.workspaceRoot !== undefined ? path.resolve(params.workspaceRoot) : resolvedTarget
  const isAncestorRoot = resolvedGraphRoot !== resolvedTarget

  const configExcludePatterns = params.config.exclude ?? []
  const cliExcludePatterns = params.cliExclude ?? []
  const includedDiagnostics: Array<LintDiagnostic> = []
  let excludedDiagnostics = 0

  for (const diag of params.diagnostics) {
    const workspaceRelPath = isAncestorRoot
      ? normalizePath(path.relative(resolvedGraphRoot, diag.absolutePath))
      : diag.filePath
    const excludedByConfig = configExcludePatterns.some((pat) =>
      matchesPathPattern(workspaceRelPath, pat),
    )
    const excludedByCli = cliExcludePatterns.some(
      (pat) =>
        matchesPathPattern(workspaceRelPath, pat) ||
        (isAncestorRoot && matchesPathPattern(diag.filePath, pat)),
    )
    if (excludedByConfig || excludedByCli) {
      excludedDiagnostics += 1
      continue
    }
    includedDiagnostics.push(
      isAncestorRoot ? new LintDiagnostic({ ...diag, filePath: workspaceRelPath }) : diag,
    )
  }

  let effectiveDiffLinesByFile = params.diffLinesByFile
  if (isAncestorRoot && params.diffLinesByFile !== undefined) {
    const rebased = new Map<string, ReadonlyArray<LineRange>>()
    for (const [targetRelFile, ranges] of params.diffLinesByFile) {
      const absFile = path.resolve(resolvedTarget, targetRelFile)
      rebased.set(normalizePath(path.relative(resolvedGraphRoot, absFile)), ranges)
    }
    effectiveDiffLinesByFile = rebased
  }

  if (includedDiagnostics.length === 0) {
    return buildSplintReport({
      targetDir: params.targetDir,
      configSource: params.configSource,
      linters: params.linters,
      indexSummary: new IndexSummary({
        action: "skipped",
        fileCount: 0,
        nodeCount: 0,
        edgeCount: 0,
      }),
      enrichedDiagnostics: [],
      ruleGuide: [],
      sharedEvidence: emptySharedEvidence,
      excludedDiagnostics,
      diffFilteredDiagnostics: 0,
      skippedDiagnostics: 0,
      includeTestCallers: params.includeTestCallers,
    })
  }

  const uniqueAbsolutePaths = Array.from(new Set(includedDiagnostics.map((d) => d.absolutePath)))
  const fileEntries = yield* Effect.forEach(
    uniqueAbsolutePaths,
    (absPath) =>
      fs.readFileString(absPath).pipe(
        Effect.map((content) => [absPath, content] as const),
        Effect.orElseSucceed(() => [absPath, null] as const),
      ),
    { concurrency: 8 },
  )
  const fileContents = new Map<string, string | null>(fileEntries)

  const handlerIndex = compileHandlerIndex(resolveHandlers(withDefaultPresets(params.config)))
  const planned: Array<{ readonly diagnostic: LintDiagnostic; readonly matched: MatchedPlan }> = []
  let skippedDiagnostics = 0
  const ruleGuideById = new Map<string, RuleGuideEntry>()

  for (const rawDiag of includedDiagnostics) {
    const content = fileContents.get(rawDiag.absolutePath) ?? null
    const sourceLine =
      rawDiag.sourceLine ??
      (content !== null ? (content.split(/\r?\n/)[rawDiag.line - 1] ?? null) : null)

    const diagInput: DiagnosticInput = {
      filePath: rawDiag.filePath,
      absolutePath: rawDiag.absolutePath,
      line: rawDiag.line,
      column: rawDiag.column,
      endLine: rawDiag.endLine,
      endColumn: rawDiag.endColumn,
      category: rawDiag.category,
      severity: rawDiag.severity,
      message: rawDiag.message,
      sourceLine,
      linter: rawDiag.linter,
      help: rawDiag.help,
      activeLinters: params.linters.length > 0 ? params.linters : [rawDiag.linter],
    }

    const matchResult = yield* planDiagnosticEffect(diagInput, handlerIndex, params.configSource)
    if (matchResult === "skip") {
      skippedDiagnostics += 1
      continue
    }

    const enrichedDiag = new LintDiagnostic({
      ...rawDiag,
      ruleId: matchResult.handlerId,
      sourceLine,
    })

    if (matchResult.plan.intent !== undefined && !ruleGuideById.has(matchResult.handlerId)) {
      ruleGuideById.set(
        matchResult.handlerId,
        new RuleGuideEntry({
          ruleId: matchResult.handlerId,
          title: matchResult.plan.title ?? matchResult.handlerId,
          intent: matchResult.plan.intent,
          avoid: matchResult.plan.avoid ?? null,
          preferred: matchResult.plan.preferred ?? null,
          weight: matchResult.weight,
        }),
      )
    }

    planned.push({ diagnostic: enrichedDiag, matched: matchResult })
  }

  if (planned.length === 0) {
    return buildSplintReport({
      targetDir: params.targetDir,
      configSource: params.configSource,
      linters: params.linters,
      indexSummary: new IndexSummary({
        action: "skipped",
        fileCount: 0,
        nodeCount: 0,
        edgeCount: 0,
      }),
      enrichedDiagnostics: [],
      ruleGuide: [],
      sharedEvidence: emptySharedEvidence,
      excludedDiagnostics,
      diffFilteredDiagnostics: 0,
      skippedDiagnostics,
      includeTestCallers: params.includeTestCallers,
    })
  }

  const { batchRequest, refKeysByDiagnosticIndex, handlerRequestsTestCallers } =
    buildBatchRequest(planned)
  const {
    indexSummary,
    contexts: contextsByLoc,
    sharedEvidence,
  } = yield* codeGraph.ensureIndexedAndEnrich(resolvedGraphRoot, batchRequest)

  const symbolLinesByGroup = new Map<
    string,
    {
      readonly absolutePath: string
      startLine: number
      endLine: number
      readonly flaggedLines: Set<number>
    }
  >()

  const enrichedDiagnostics: Array<EnrichedDiagnostic> = []
  let diffFilteredDiagnostics = 0

  for (let idx = 0; idx < planned.length; idx += 1) {
    const entry = planned[idx]
    if (entry === undefined) {
      continue
    }
    const diagnostic = entry.diagnostic
    const matched = entry.matched
    const context =
      contextsByLoc.get(locationKey(diagnostic.filePath, diagnostic.line)) ?? emptyContext
    const symbol = context.enclosingSymbol
    const symbolStart = symbol?.startLine ?? diagnostic.line
    const symbolEnd = symbol?.endLine ?? diagnostic.endLine

    if (effectiveDiffLinesByFile !== undefined) {
      const changedRanges = effectiveDiffLinesByFile.get(diagnostic.filePath)
      if (changedRanges === undefined || !rangeOverlaps(symbolStart, symbolEnd, changedRanges)) {
        diffFilteredDiagnostics += 1
        continue
      }
    }

    const groupKey = packetGroupKey(diagnostic.filePath, symbol, diagnostic.line)

    const existing = symbolLinesByGroup.get(groupKey)
    if (existing === undefined) {
      symbolLinesByGroup.set(groupKey, {
        absolutePath: diagnostic.absolutePath,
        startLine: symbolStart,
        endLine: symbolEnd,
        flaggedLines: new Set([diagnostic.line]),
      })
    } else {
      existing.startLine = Math.min(existing.startLine, symbolStart)
      existing.endLine = Math.max(existing.endLine, symbolEnd)
      existing.flaggedLines.add(diagnostic.line)
    }

    const content = fileContents.get(diagnostic.absolutePath) ?? null
    const snippet =
      content !== null
        ? extractLineSnippet(
            content,
            diagnostic.line,
            diagnostic.endLine,
            new Set([diagnostic.line]),
            1,
          )
        : null

    enrichedDiagnostics.push(
      new EnrichedDiagnostic({
        diagnostic,
        handlerId: matched.handlerId,
        matchedHandler: matched.matched,
        ruleWeight: matched.weight,
        context,
        referenceKeys: [...(refKeysByDiagnosticIndex[idx] ?? [])],
        sourceSnippet: snippet,
        remediationHint: matched.plan.remediationHint ?? null,
        checklist: [...(matched.plan.checklist ?? [])],
      }),
    )
  }

  const symbolSnippets = new Map<string, string>()
  for (const [groupKey, span] of symbolLinesByGroup) {
    const content = fileContents.get(span.absolutePath) ?? null
    if (content !== null) {
      const cappedEnd = Math.min(span.endLine, span.startLine + 35)
      symbolSnippets.set(
        groupKey,
        extractLineSnippet(content, span.startLine, cappedEnd, span.flaggedLines, 0),
      )
    }
  }

  return buildSplintReport({
    targetDir: params.targetDir,
    configSource: params.configSource,
    linters: params.linters,
    indexSummary,
    enrichedDiagnostics,
    ruleGuide: Array.from(ruleGuideById.values()),
    sharedEvidence,
    excludedDiagnostics,
    diffFilteredDiagnostics,
    skippedDiagnostics,
    symbolSnippets,
    includeTestCallers: params.includeTestCallers ?? handlerRequestsTestCallers,
  })
})

export const analyzeRepository = Effect.fn("splint.analyzeRepository")(function* (
  targetDir: string,
  options?: AnalyzeOptions,
): Effect.fn.Return<
  SplintReport,
  LinterError | CodeGraphError | ConfigError | GitDiffError,
  LinterService | CodeGraphService | GitDiffService | FileSystem.FileSystem | Path.Path
> {
  const linterService = yield* LinterService
  const gitDiff = yield* GitDiffService
  const path = yield* Path.Path

  const resolvedTarget = path.resolve(targetDir)
  const loaded = yield* resolveSplintConfig(resolvedTarget, options)
  const { targets } = yield* resolveRunLinterTargets(resolvedTarget, loaded, options)
  const activeLinters = targets.map((entry) => entry.name)

  const useChanged = options?.changed === true || options?.diff === true
  let targetFiles = options?.files
  let diffLinesByFile: ReadonlyMap<string, ReadonlyArray<LineRange>> | undefined

  if (useChanged) {
    const diffResult = yield* gitDiff.getChangedWorktree(resolvedTarget, options?.baseRef)
    if (diffResult.changedFiles.length === 0) {
      return buildSplintReport({
        targetDir,
        configSource: loaded.configPath,
        linters: activeLinters,
        indexSummary: new IndexSummary({
          action: "skipped",
          fileCount: 0,
          nodeCount: 0,
          edgeCount: 0,
        }),
        enrichedDiagnostics: [],
        ruleGuide: [],
        sharedEvidence: emptySharedEvidence,
        includeTestCallers: options?.includeTestCallers,
      })
    }
    targetFiles = diffResult.changedFiles
    if (options?.diff === true) {
      diffLinesByFile = diffResult.changedLinesByFile
    }
  }

  const checkResult = yield* linterService.check(resolvedTarget, {
    targets,
    files: targetFiles,
  })

  const workspaceRoot = resolveWorkspaceRoot(resolvedTarget, loaded.configPath, path)

  return yield* enrichDiagnostics({
    targetDir,
    workspaceRoot,
    diagnostics: checkResult.diagnostics,
    config: loaded.config,
    configSource: loaded.configPath,
    linters: checkResult.linters,
    cliExclude: options?.exclude,
    includeTestCallers: options?.includeTestCallers,
    diffLinesByFile,
  })
})

export const enrichFromLinterJson = Effect.fn("splint.enrichFromLinterJson")(function* (
  targetDir: string,
  rawJson: string,
  options?: EnrichJsonOptions & { readonly format?: LinterInputFormat | undefined },
): Effect.fn.Return<
  SplintReport,
  LinterError | CodeGraphError | ConfigError,
  LinterService | CodeGraphService | FileSystem.FileSystem | Path.Path
> {
  const linterService = yield* LinterService
  const path = yield* Path.Path
  const resolvedTarget = path.resolve(targetDir)
  const loaded = yield* resolveSplintConfig(resolvedTarget, options)
  const workspaceRoot = resolveWorkspaceRoot(resolvedTarget, loaded.configPath, path)

  const parsed = yield* linterService.parseJson(rawJson, resolvedTarget, {
    format: options?.format ?? "auto",
    inputBaseDir: options?.inputBaseDir ?? process.cwd(),
  })

  return yield* enrichDiagnostics({
    targetDir,
    workspaceRoot,
    diagnostics: parsed.diagnostics,
    config: loaded.config,
    configSource: loaded.configPath,
    linters: parsed.linter !== null ? [parsed.linter] : [],
    cliExclude: options?.exclude,
    includeTestCallers: options?.includeTestCallers,
  })
})
