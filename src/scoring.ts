import {
  CalleeEdge,
  type CallerEdge,
  type FileImporterEdge,
  formatSymbolDisplayName,
  type HydratedDiagnostic,
  type ImportCycle,
  type IndexSummary,
  type LinterKind,
  packetGroupKey,
  RankedSymbolPacket,
  type RationaleNote,
  type RuleGuideEntry,
  type SchemaCandidate,
  SharedEvidence,
  SplintReport,
  type TransitiveCallerEdge,
  type UnlinkedReference,
} from "./domain.js"

interface SymbolAccumulator {
  readonly filePath: string
  readonly symbolName: string
  readonly symbolKind: string
  isExported: boolean
  startLine: number
  endLine: number
  signature: string | null
  readonly rules: Set<string>
  readonly callersByKey: Map<string, CallerEdge>
  totalProdCallers: number
  totalCrossFileCallers: number
  totalSameFileCallers: number
  totalTestCallers: number
  readonly calleesByKey: Map<string, CalleeEdge>
  readonly typesByKey: Map<string, SchemaCandidate>
  readonly transitiveByKey: Map<string, TransitiveCallerEdge>
  totalTransitiveCallers: number
  readonly unlinkedByKey: Map<string, UnlinkedReference>
  totalUnlinkedCallSites: number
  readonly rationaleByKey: Map<string, RationaleNote>
  readonly importCyclesByKey: Map<string, ImportCycle>
  readonly fileImportersByKey: Map<string, FileImporterEdge>
  totalFileImporters: number
  totalTestFileImporters: number
  readonly referenceKeys: Set<string>
  readonly checklist: Set<string>
  readonly diagnostics: Array<HydratedDiagnostic>
  sourceSnippet: string | null
}

const TEST_FILE_PATTERN =
  /(?:^|\/)(?:__tests__|tests?|spec)(?:\/|$)|\.(?:test|spec)\.[cm]?[jt]sx?$/i

const PASSIVE_SYMBOL_KINDS: ReadonlySet<string> = new Set(["interface", "type_alias"])
export const SAME_FILE_CALLER_WEIGHT = 0.25
export const PRIVATE_VISIBILITY_FACTOR = 0.6
export const PASSIVE_KIND_FACTOR = 0.5

export interface ScoreBreakdown {
  readonly weightedProdCallers: number
  readonly effectiveCallers: number
  readonly callerFactor: number
  readonly kindFactor: number
  readonly visibilityFactor: number
  readonly score: number
}

export const isTestFilePath = (filePath: string): boolean =>
  TEST_FILE_PATTERN.test(filePath.replaceAll("\\", "/"))

export const isBlockingSeverity = (severity: string): boolean => {
  const normalized = severity.toLowerCase()
  return normalized === "error" || normalized === "fatal"
}

export const countReportSeverities = (
  report: SplintReport,
): { readonly errors: number; readonly warnings: number; readonly other: number } => {
  let errors = 0
  let warnings = 0
  let other = 0
  for (const packet of report.packets) {
    for (const item of packet.diagnostics) {
      const sev = item.diagnostic.severity.toLowerCase()
      if (sev === "error" || sev === "fatal") {
        errors += 1
      } else if (sev === "warning") {
        warnings += 1
      } else {
        other += 1
      }
    }
  }
  return { errors, warnings, other }
}

export const countBlockingDiagnostics = (report: SplintReport, failOnWarnings = false): number => {
  const counts = countReportSeverities(report)
  return failOnWarnings ? counts.errors + counts.warnings : counts.errors
}

export const computeWeightedViolations = (
  diagnostics: ReadonlyArray<HydratedDiagnostic>,
): number => {
  const countsByRule = new Map<string, { count: number; weight: number }>()
  for (const item of diagnostics) {
    const key = item.handlerId
    const existing = countsByRule.get(key)
    if (existing === undefined) {
      countsByRule.set(key, { count: 1, weight: item.ruleWeight })
    } else {
      existing.count += 1
      existing.weight = Math.max(existing.weight, item.ruleWeight)
    }
  }

  let total = 0
  for (const entry of countsByRule.values()) {
    let repeatMultiplier = 1
    if (entry.count >= 2) {
      repeatMultiplier += 0.5
    }
    if (entry.count >= 3) {
      repeatMultiplier += (entry.count - 2) * 0.25
    }
    total += entry.weight * repeatMultiplier
  }
  return Math.round(total * 100) / 100
}

export const computeBlastRadiusScore = (
  weightedViolations: number,
  effectiveCallerCount: number,
  symbolKind = "function",
  isExported = true,
): number => {
  const callerFactor = effectiveCallerCount > 0 ? effectiveCallerCount + 1 : 0.5
  const kindFactor = PASSIVE_SYMBOL_KINDS.has(symbolKind) ? PASSIVE_KIND_FACTOR : 1
  const visibilityFactor = isExported ? 1 : PRIVATE_VISIBILITY_FACTOR
  return Math.max(1, Math.round(weightedViolations * callerFactor * kindFactor * visibilityFactor))
}

export const computeScoreBreakdown = (params: {
  readonly weightedViolations: number
  readonly crossFileCallerCount: number
  readonly sameFileCallerCount: number
  readonly testCallerCount?: number | undefined
  readonly symbolKind?: string | undefined
  readonly isExported?: boolean | undefined
  readonly includeTestCallers?: boolean | undefined
}): ScoreBreakdown => {
  const weightedProdCallers =
    params.crossFileCallerCount + params.sameFileCallerCount * SAME_FILE_CALLER_WEIGHT
  const effectiveCallers = params.includeTestCallers
    ? weightedProdCallers + (params.testCallerCount ?? 0)
    : weightedProdCallers
  const callerFactor = effectiveCallers > 0 ? Math.round((effectiveCallers + 1) * 100) / 100 : 0.5
  const kindFactor = PASSIVE_SYMBOL_KINDS.has(params.symbolKind ?? "function")
    ? PASSIVE_KIND_FACTOR
    : 1
  const visibilityFactor = (params.isExported ?? true) ? 1 : PRIVATE_VISIBILITY_FACTOR
  const score = computeBlastRadiusScore(
    params.weightedViolations,
    effectiveCallers,
    params.symbolKind ?? "function",
    params.isExported ?? true,
  )
  return {
    weightedProdCallers,
    effectiveCallers,
    callerFactor,
    kindFactor,
    visibilityFactor,
    score,
  }
}

const pruneSharedEvidence = (
  shared: SharedEvidence,
  packets: ReadonlyArray<RankedSymbolPacket>,
): SharedEvidence => {
  const activeKeys = new Set(packets.flatMap((packet) => packet.referenceKeys))
  return new SharedEvidence({
    symbols: shared.symbols.filter((s) => activeKeys.has(s.refKey)),
    moduleExports: shared.moduleExports.filter((m) => activeKeys.has(m.refKey)),
    exampleImporters: shared.exampleImporters.filter((e) => activeKeys.has(e.refKey)),
    unresolvedReferences: shared.unresolvedReferences.filter((entry) =>
      activeKeys.has(entry.refKey),
    ),
  })
}

const pruneRuleGuide = (
  ruleGuide: ReadonlyArray<RuleGuideEntry>,
  packets: ReadonlyArray<RankedSymbolPacket>,
): Array<RuleGuideEntry> => {
  const activeRules = new Set(packets.flatMap((packet) => packet.rules))
  return ruleGuide
    .filter((entry) => activeRules.has(entry.ruleId))
    .sort((a, b) => a.ruleId.localeCompare(b.ruleId))
}

const addUnique = <A>(
  target: Map<string, A>,
  items: ReadonlyArray<A> | undefined,
  keyOf: (item: A) => string,
): void => {
  for (const item of items ?? []) {
    const key = keyOf(item)
    if (!target.has(key)) {
      target.set(key, item)
    }
  }
}

export const buildSplintReport = (params: {
  readonly targetDir: string
  readonly configSource: string | null
  readonly linters?: ReadonlyArray<LinterKind> | undefined
  readonly indexSummary: IndexSummary
  readonly hydratedDiagnostics: ReadonlyArray<HydratedDiagnostic>
  readonly ruleGuide: ReadonlyArray<RuleGuideEntry>
  readonly sharedEvidence: SharedEvidence
  readonly excludedDiagnostics?: number | undefined
  readonly diffFilteredDiagnostics?: number | undefined
  readonly skippedDiagnostics?: number | undefined
  readonly symbolSnippets?: ReadonlyMap<string, string> | undefined
  readonly includeTestCallers?: boolean | undefined
}): SplintReport => {
  const buckets = new Map<string, SymbolAccumulator>()

  for (const item of params.hydratedDiagnostics) {
    const symbol = item.context.enclosingSymbol
    const symbolName = formatSymbolDisplayName(symbol)
    const symbolKind = symbol?.kind ?? "file"
    const isExported = symbol?.isExported ?? true
    const startLine = symbol?.startLine ?? item.diagnostic.line
    const endLine = symbol?.endLine ?? item.diagnostic.endLine
    const groupKey = packetGroupKey(item.diagnostic.filePath, symbol, item.diagnostic.line)

    let acc = buckets.get(groupKey)
    if (acc === undefined) {
      acc = {
        filePath: item.diagnostic.filePath,
        symbolName,
        symbolKind,
        isExported,
        startLine,
        endLine,
        signature: symbol?.signature ?? null,
        rules: new Set<string>(),
        callersByKey: new Map<string, CallerEdge>(),
        totalProdCallers: 0,
        totalCrossFileCallers: 0,
        totalSameFileCallers: 0,
        totalTestCallers: 0,
        calleesByKey: new Map<string, CalleeEdge>(),
        typesByKey: new Map<string, SchemaCandidate>(),
        transitiveByKey: new Map<string, TransitiveCallerEdge>(),
        totalTransitiveCallers: 0,
        unlinkedByKey: new Map<string, UnlinkedReference>(),
        totalUnlinkedCallSites: 0,
        rationaleByKey: new Map<string, RationaleNote>(),
        importCyclesByKey: new Map<string, ImportCycle>(),
        fileImportersByKey: new Map<string, FileImporterEdge>(),
        totalFileImporters: 0,
        totalTestFileImporters: 0,
        referenceKeys: new Set<string>(),
        checklist: new Set<string>(),
        diagnostics: [],
        sourceSnippet: params.symbolSnippets?.get(groupKey) ?? item.sourceSnippet,
      }
      buckets.set(groupKey, acc)
    } else {
      acc.isExported = acc.isExported || isExported
      acc.startLine = Math.min(acc.startLine, startLine)
      acc.endLine = Math.max(acc.endLine, endLine)
      if (acc.sourceSnippet === null && item.sourceSnippet !== null) {
        acc.sourceSnippet = item.sourceSnippet
      }
    }

    acc.rules.add(item.handlerId)
    acc.diagnostics.push(item)

    for (const refKey of item.referenceKeys) {
      acc.referenceKeys.add(refKey)
    }
    for (const step of item.checklist) {
      acc.checklist.add(step)
    }

    for (const caller of item.context.callers) {
      const callerKey = `${caller.filePath}:${caller.startLine}:${caller.symbolName}`
      if (!acc.callersByKey.has(callerKey)) {
        acc.callersByKey.set(callerKey, caller)
      }
    }
    if (item.context.totalProdCallers !== undefined) {
      acc.totalProdCallers = Math.max(acc.totalProdCallers, item.context.totalProdCallers)
    }
    if (item.context.totalCrossFileCallers !== undefined) {
      acc.totalCrossFileCallers = Math.max(
        acc.totalCrossFileCallers,
        item.context.totalCrossFileCallers,
      )
    }
    if (item.context.totalSameFileCallers !== undefined) {
      acc.totalSameFileCallers = Math.max(
        acc.totalSameFileCallers,
        item.context.totalSameFileCallers,
      )
    }
    if (item.context.totalTestCallers !== undefined) {
      acc.totalTestCallers = Math.max(acc.totalTestCallers, item.context.totalTestCallers)
    }

    for (const callee of item.context.callees) {
      const calleeKey = `${callee.filePath}:${callee.startLine}:${callee.symbolName}`
      const existing = acc.calleesByKey.get(calleeKey)
      if (existing === undefined) {
        acc.calleesByKey.set(calleeKey, callee)
      } else if (
        (existing.docstring === undefined || existing.docstring === null) &&
        callee.docstring !== undefined &&
        callee.docstring !== null
      ) {
        acc.calleesByKey.set(
          calleeKey,
          new CalleeEdge({
            ...existing,
            signature: existing.signature ?? callee.signature,
            docstring: callee.docstring,
          }),
        )
      }
    }

    for (const candidate of item.context.nearbyTypes) {
      const schemaKey = `${candidate.filePath}:${candidate.startLine}:${candidate.name}`
      if (!acc.typesByKey.has(schemaKey)) {
        acc.typesByKey.set(schemaKey, candidate)
      }
    }

    const ctx = item.context
    addUnique(
      acc.transitiveByKey,
      ctx.transitiveCallers,
      (c) => `${c.filePath}:${c.startLine}:${c.symbolName}`,
    )
    acc.totalTransitiveCallers = Math.max(
      acc.totalTransitiveCallers,
      ctx.totalTransitiveProdCallers ?? 0,
    )
    addUnique(
      acc.unlinkedByKey,
      ctx.unlinkedCallSites,
      (r) => `${r.filePath}:${r.line}:${r.referenceName}`,
    )
    acc.totalUnlinkedCallSites = Math.max(
      acc.totalUnlinkedCallSites,
      ctx.totalUnlinkedCallSites ?? 0,
    )
    addUnique(acc.rationaleByKey, ctx.rationaleNotes, (n) => `${n.kind}:${n.tag}:${n.line}`)
    addUnique(acc.importCyclesByKey, ctx.importCycles, (c) => c.files.join("\u0000"))
    addUnique(acc.fileImportersByKey, ctx.fileImporters, (imp) => imp.filePath)
    acc.totalFileImporters = Math.max(acc.totalFileImporters, ctx.totalFileImporters ?? 0)
    acc.totalTestFileImporters = Math.max(
      acc.totalTestFileImporters,
      ctx.totalTestFileImporters ?? 0,
    )
  }

  const unsorted = Array.from(buckets.values()).map((acc) => {
    const allCallers = Array.from(acc.callersByKey.values()).sort((a, b) =>
      `${a.filePath}:${a.startLine}`.localeCompare(`${b.filePath}:${b.startLine}`),
    )
    const callers = allCallers
      .filter((caller) => !isTestFilePath(caller.filePath))
      .sort((a, b) => {
        const aCross = a.filePath !== acc.filePath ? 0 : 1
        const bCross = b.filePath !== acc.filePath ? 0 : 1
        if (aCross !== bCross) {
          return aCross - bCross
        }
        return `${a.filePath}:${a.startLine}`.localeCompare(`${b.filePath}:${b.startLine}`)
      })
    const testCallers = allCallers.filter((caller) => isTestFilePath(caller.filePath))
    const callees = Array.from(acc.calleesByKey.values()).sort((a, b) =>
      `${a.filePath}:${a.startLine}`.localeCompare(`${b.filePath}:${b.startLine}`),
    )
    const nearbyTypes = Array.from(acc.typesByKey.values())
    const transitiveCallers = Array.from(acc.transitiveByKey.values())
    const unlinkedCallSites = Array.from(acc.unlinkedByKey.values())
    const rationaleNotes = Array.from(acc.rationaleByKey.values())
    const importCycles = Array.from(acc.importCyclesByKey.values())
    const fileImporters = Array.from(acc.fileImportersByKey.values()).sort((a, b) =>
      a.filePath.localeCompare(b.filePath),
    )
    const sortedDiagnostics = [...acc.diagnostics].sort((a, b) => {
      if (a.diagnostic.line !== b.diagnostic.line) {
        return a.diagnostic.line - b.diagnostic.line
      }
      return a.diagnostic.column - b.diagnostic.column
    })
    const violations = sortedDiagnostics.length
    const weightedViolations = computeWeightedViolations(sortedDiagnostics)
    const visibleCrossFile = callers.filter((c) => c.filePath !== acc.filePath).length
    const visibleSameFile = callers.filter((c) => c.filePath === acc.filePath).length
    const inboundCallerCount = Math.max(callers.length, acc.totalProdCallers)
    const sameFileCallerCount = Math.max(visibleSameFile, acc.totalSameFileCallers)
    const crossFileCallerCount = Math.max(
      visibleCrossFile,
      acc.totalCrossFileCallers,
      Math.max(0, inboundCallerCount - sameFileCallerCount),
    )
    const testCallerCount = Math.max(testCallers.length, acc.totalTestCallers)
    const isExported = acc.isExported || crossFileCallerCount > 0
    const breakdown = computeScoreBreakdown({
      weightedViolations,
      crossFileCallerCount,
      sameFileCallerCount,
      testCallerCount,
      symbolKind: acc.symbolKind,
      isExported,
      includeTestCallers: params.includeTestCallers,
    })

    const visibleProdFileImporters = fileImporters.filter(
      (imp) => !isTestFilePath(imp.filePath),
    ).length
    const visibleTestFileImporters = fileImporters.length - visibleProdFileImporters
    const totalFileImporters =
      acc.totalFileImporters > 0 || visibleProdFileImporters > 0
        ? Math.max(acc.totalFileImporters, visibleProdFileImporters)
        : undefined
    const totalTestFileImporters =
      acc.totalTestFileImporters > 0 || visibleTestFileImporters > 0
        ? Math.max(acc.totalTestFileImporters, visibleTestFileImporters)
        : undefined

    return {
      filePath: acc.filePath,
      symbolName: acc.symbolName,
      symbolKind: acc.symbolKind,
      isExported,
      startLine: acc.startLine,
      endLine: acc.endLine,
      signature: acc.signature,
      violations,
      weightedViolations,
      inboundCallerCount,
      crossFileCallerCount,
      sameFileCallerCount,
      testCallerCount,
      blastRadiusScore: breakdown.score,
      rules: Array.from(acc.rules).sort(),
      callers,
      testCallers,
      callees,
      nearbyTypes,
      referenceKeys: Array.from(acc.referenceKeys).sort(),
      sourceSnippet: acc.sourceSnippet,
      checklist: Array.from(acc.checklist),
      diagnostics: sortedDiagnostics,
      transitiveCallers: transitiveCallers.length > 0 ? transitiveCallers : undefined,
      transitiveCallerCount:
        acc.totalTransitiveCallers > 0 || transitiveCallers.length > 0
          ? Math.max(acc.totalTransitiveCallers, transitiveCallers.length)
          : undefined,
      unlinkedCallSites: unlinkedCallSites.length > 0 ? unlinkedCallSites : undefined,
      unlinkedCallSiteCount:
        acc.totalUnlinkedCallSites > 0 || unlinkedCallSites.length > 0
          ? Math.max(acc.totalUnlinkedCallSites, unlinkedCallSites.length)
          : undefined,
      rationaleNotes: rationaleNotes.length > 0 ? rationaleNotes : undefined,
      importCycles: importCycles.length > 0 ? importCycles : undefined,
      fileImporters: fileImporters.length > 0 ? fileImporters : undefined,
      totalFileImporters,
      totalTestFileImporters,
    }
  })

  unsorted.sort((a, b) => {
    if (a.blastRadiusScore !== b.blastRadiusScore) {
      return b.blastRadiusScore - a.blastRadiusScore
    }
    if (a.inboundCallerCount !== b.inboundCallerCount) {
      return b.inboundCallerCount - a.inboundCallerCount
    }
    if (a.weightedViolations !== b.weightedViolations) {
      return b.weightedViolations - a.weightedViolations
    }
    if (a.violations !== b.violations) {
      return b.violations - a.violations
    }
    const pathCmp = a.filePath.localeCompare(b.filePath)
    if (pathCmp !== 0) {
      return pathCmp
    }
    return a.startLine - b.startLine
  })

  const packets = unsorted.map(
    (entry, idx) =>
      new RankedSymbolPacket({
        ...entry,
        rank: idx + 1,
      }),
  )

  const totalBlastRadius = packets.reduce<number>((sum, packet) => sum + packet.blastRadiusScore, 0)

  return new SplintReport({
    targetDir: params.targetDir,
    configSource: params.configSource,
    linters: [...(params.linters ?? [])],
    indexSummary: params.indexSummary,
    totalDiagnostics: params.hydratedDiagnostics.length,
    excludedDiagnostics: params.excludedDiagnostics ?? 0,
    diffFilteredDiagnostics: params.diffFilteredDiagnostics ?? 0,
    skippedDiagnostics: params.skippedDiagnostics ?? 0,
    totalSymbols: packets.length,
    totalBlastRadius,
    includeTestCallers: params.includeTestCallers === true,
    ruleGuide: pruneRuleGuide(params.ruleGuide, packets),
    sharedEvidence: pruneSharedEvidence(params.sharedEvidence, packets),
    packets,
  })
}

export interface SplintFilterOptions {
  readonly rule?: string | undefined
  readonly minCallers?: number | undefined
  readonly file?: string | undefined
  readonly includeTestCallers?: boolean | undefined
  readonly unmatchedOnly?: boolean | undefined
}

const matchesRuleFilter = (ruleId: string, filter: string): boolean => {
  const needle = filter.trim().toLowerCase()
  const lowerRule = ruleId.toLowerCase()
  if (lowerRule === needle || lowerRule.endsWith(`/${needle}`)) {
    return true
  }
  // Backwards-compatibility alias for pre-0.3 `biome/<ruleName>` IDs (e.g. `biome/noExplicitAny`)
  if (needle.startsWith("biome/")) {
    const bare = needle.slice("biome/".length)
    return bare.length > 0 && lowerRule.endsWith(`/${bare}`)
  }
  return false
}

export const filterSplintReport = (
  report: SplintReport,
  options: SplintFilterOptions,
): SplintReport => {
  const ruleFilter = options.rule
  const minCallers = options.minCallers
  const fileFilter = options.file?.replaceAll("\\", "/")
  const includeTestCallers = options.includeTestCallers ?? false
  const unmatchedOnly = options.unmatchedOnly ?? false

  if (
    ruleFilter === undefined &&
    minCallers === undefined &&
    fileFilter === undefined &&
    !includeTestCallers &&
    !unmatchedOnly
  ) {
    return report
  }

  const matched: Array<RankedSymbolPacket> = []

  for (const packet of report.packets) {
    if (fileFilter !== undefined && !packet.filePath.includes(fileFilter)) {
      continue
    }
    let diagnostics = packet.diagnostics
    if (unmatchedOnly) {
      diagnostics = diagnostics.filter((item) => !item.matchedHandler)
    }
    if (ruleFilter !== undefined) {
      diagnostics = diagnostics.filter(
        (item) =>
          matchesRuleFilter(item.handlerId, ruleFilter) ||
          matchesRuleFilter(item.diagnostic.category, ruleFilter),
      )
    }

    if (diagnostics.length === 0) {
      continue
    }

    const violations = diagnostics.length
    const weightedViolations = computeWeightedViolations(diagnostics)
    const rules = Array.from(new Set(diagnostics.map((d) => d.handlerId))).sort()
    const referenceKeys = Array.from(new Set(diagnostics.flatMap((d) => d.referenceKeys))).sort()
    const checklist = Array.from(new Set(diagnostics.flatMap((d) => d.checklist)))
    const breakdown = computeScoreBreakdown({
      weightedViolations,
      crossFileCallerCount: packet.crossFileCallerCount,
      sameFileCallerCount: packet.sameFileCallerCount,
      testCallerCount: packet.testCallerCount,
      symbolKind: packet.symbolKind,
      isExported: packet.isExported,
      includeTestCallers,
    })

    if (minCallers !== undefined && breakdown.effectiveCallers < minCallers) {
      continue
    }

    matched.push(
      new RankedSymbolPacket({
        ...packet,
        violations,
        weightedViolations,
        blastRadiusScore: breakdown.score,
        rules,
        referenceKeys,
        checklist,
        diagnostics: [...diagnostics],
      }),
    )
  }

  matched.sort((a, b) => {
    if (a.blastRadiusScore !== b.blastRadiusScore) {
      return b.blastRadiusScore - a.blastRadiusScore
    }
    if (a.inboundCallerCount !== b.inboundCallerCount) {
      return b.inboundCallerCount - a.inboundCallerCount
    }
    if (a.weightedViolations !== b.weightedViolations) {
      return b.weightedViolations - a.weightedViolations
    }
    if (a.violations !== b.violations) {
      return b.violations - a.violations
    }
    const pathCmp = a.filePath.localeCompare(b.filePath)
    if (pathCmp !== 0) {
      return pathCmp
    }
    return a.startLine - b.startLine
  })

  const packets = matched.map(
    (packet, idx) =>
      new RankedSymbolPacket({
        ...packet,
        rank: idx + 1,
      }),
  )

  const totalDiagnostics = packets.reduce<number>((sum, packet) => sum + packet.violations, 0)
  const totalBlastRadius = packets.reduce<number>((sum, packet) => sum + packet.blastRadiusScore, 0)

  return new SplintReport({
    targetDir: report.targetDir,
    configSource: report.configSource,
    linters: report.linters,
    indexSummary: report.indexSummary,
    totalDiagnostics,
    excludedDiagnostics: report.excludedDiagnostics,
    diffFilteredDiagnostics: report.diffFilteredDiagnostics,
    skippedDiagnostics: report.skippedDiagnostics,
    totalSymbols: packets.length,
    totalBlastRadius,
    includeTestCallers: includeTestCallers || report.includeTestCallers === true,
    ruleGuide: pruneRuleGuide(report.ruleGuide, packets),
    sharedEvidence: pruneSharedEvidence(report.sharedEvidence, packets),
    packets,
  })
}

export const extractLineSnippet = (
  sourceText: string,
  startLine: number,
  endLine: number,
  flaggedLines: ReadonlySet<number>,
  contextPadding = 1,
): string => {
  const lines = sourceText.split(/\r?\n/)
  const from = Math.max(1, startLine - contextPadding)
  const to = Math.min(lines.length, endLine + contextPadding)
  const width = String(to).length

  const out: Array<string> = []
  for (let lineNo = from; lineNo <= to; lineNo += 1) {
    const rawLine = lines[lineNo - 1] ?? ""
    const marker = flaggedLines.has(lineNo) ? ">" : " "
    out.push(`${marker} ${String(lineNo).padStart(width, " ")} | ${rawLine}`)
  }
  return out.join("\n")
}
