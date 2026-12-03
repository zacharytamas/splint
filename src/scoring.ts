import {
  type CalleeEdge,
  type CallerEdge,
  type HydratedDiagnostic,
  type IndexSummary,
  RankedSymbolPacket,
  type RuleGuideEntry,
  type SchemaCandidate,
  SharedEvidence,
  SplintReport,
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
  readonly referenceKeys: Set<string>
  readonly checklist: Set<string>
  readonly diagnostics: Array<HydratedDiagnostic>
  sourceSnippet: string | null
}

const TEST_FILE_PATTERN =
  /(?:^|\/)(?:__tests__|tests?|spec)(?:\/|$)|\.(?:test|spec)\.[cm]?[jt]sx?$/i

const PASSIVE_SYMBOL_KINDS: ReadonlySet<string> = new Set(["interface", "type_alias"])

export const isTestFilePath = (filePath: string): boolean =>
  TEST_FILE_PATTERN.test(filePath.replaceAll("\\", "/"))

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
  const kindFactor = PASSIVE_SYMBOL_KINDS.has(symbolKind) ? 0.5 : 1
  const visibilityFactor = isExported ? 1 : 0.6
  return Math.max(1, Math.round(weightedViolations * callerFactor * kindFactor * visibilityFactor))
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

export const buildSplintReport = (params: {
  readonly targetDir: string
  readonly configSource: string | null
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
    const baseName = symbol?.name ?? "<module>"
    const symbolName =
      symbol?.memberName !== undefined && symbol.memberName !== null
        ? `${baseName}.${symbol.memberName}`
        : baseName
    const symbolKind = symbol?.kind ?? "file"
    const isExported = symbol?.isExported ?? true
    const startLine = symbol?.startLine ?? item.diagnostic.line
    const endLine = symbol?.endLine ?? item.diagnostic.endLine
    const groupKey = `${item.diagnostic.filePath}::${symbolName}::${startLine}`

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
      if (!acc.calleesByKey.has(calleeKey)) {
        acc.calleesByKey.set(calleeKey, callee)
      }
    }

    for (const candidate of item.context.nearbyTypes) {
      const schemaKey = `${candidate.filePath}:${candidate.startLine}:${candidate.name}`
      if (!acc.typesByKey.has(schemaKey)) {
        acc.typesByKey.set(schemaKey, candidate)
      }
    }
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
    const weightedProdCallers = crossFileCallerCount + sameFileCallerCount * 0.25
    const effectiveCallers = params.includeTestCallers
      ? weightedProdCallers + testCallerCount
      : weightedProdCallers
    const blastRadiusScore = computeBlastRadiusScore(
      weightedViolations,
      effectiveCallers,
      acc.symbolKind,
      acc.isExported,
    )

    return {
      filePath: acc.filePath,
      symbolName: acc.symbolName,
      symbolKind: acc.symbolKind,
      isExported: acc.isExported,
      startLine: acc.startLine,
      endLine: acc.endLine,
      signature: acc.signature,
      violations,
      weightedViolations,
      inboundCallerCount,
      crossFileCallerCount,
      sameFileCallerCount,
      testCallerCount,
      blastRadiusScore,
      rules: Array.from(acc.rules).sort(),
      callers,
      testCallers,
      callees,
      nearbyTypes,
      referenceKeys: Array.from(acc.referenceKeys).sort(),
      sourceSnippet: acc.sourceSnippet,
      checklist: Array.from(acc.checklist),
      diagnostics: sortedDiagnostics,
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
    indexSummary: params.indexSummary,
    totalDiagnostics: params.hydratedDiagnostics.length,
    excludedDiagnostics: params.excludedDiagnostics ?? 0,
    diffFilteredDiagnostics: params.diffFilteredDiagnostics ?? 0,
    skippedDiagnostics: params.skippedDiagnostics ?? 0,
    totalSymbols: packets.length,
    totalBlastRadius,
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
}

const matchesRuleFilter = (ruleId: string, filter: string): boolean => {
  const needle = filter.trim().toLowerCase()
  const lowerRule = ruleId.toLowerCase()
  return lowerRule === needle || lowerRule.endsWith(`/${needle}`)
}

export const filterSplintReport = (
  report: SplintReport,
  options: SplintFilterOptions,
): SplintReport => {
  const ruleFilter = options.rule
  const minCallers = options.minCallers
  const fileFilter = options.file?.replaceAll("\\", "/")
  const includeTestCallers = options.includeTestCallers ?? false

  if (
    ruleFilter === undefined &&
    minCallers === undefined &&
    fileFilter === undefined &&
    !includeTestCallers
  ) {
    return report
  }

  const matched: Array<RankedSymbolPacket> = []

  for (const packet of report.packets) {
    if (fileFilter !== undefined && !packet.filePath.includes(fileFilter)) {
      continue
    }
    const effectiveCallers = includeTestCallers
      ? packet.inboundCallerCount + packet.testCallerCount
      : packet.inboundCallerCount
    if (minCallers !== undefined && effectiveCallers < minCallers) {
      continue
    }

    const diagnostics =
      ruleFilter !== undefined
        ? packet.diagnostics.filter(
            (item) =>
              matchesRuleFilter(item.handlerId, ruleFilter) ||
              matchesRuleFilter(item.diagnostic.category, ruleFilter),
          )
        : packet.diagnostics

    if (diagnostics.length === 0) {
      continue
    }

    const violations = diagnostics.length
    const weightedViolations = computeWeightedViolations(diagnostics)
    const rules = Array.from(new Set(diagnostics.map((d) => d.handlerId))).sort()
    const referenceKeys = Array.from(new Set(diagnostics.flatMap((d) => d.referenceKeys))).sort()
    const checklist = Array.from(new Set(diagnostics.flatMap((d) => d.checklist)))
    const weightedProdCallers = packet.crossFileCallerCount + packet.sameFileCallerCount * 0.25
    const scoredCallers = includeTestCallers
      ? weightedProdCallers + packet.testCallerCount
      : weightedProdCallers
    const blastRadiusScore = computeBlastRadiusScore(
      weightedViolations,
      scoredCallers,
      packet.symbolKind,
      packet.isExported,
    )

    matched.push(
      new RankedSymbolPacket({
        ...packet,
        violations,
        weightedViolations,
        blastRadiusScore,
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
    indexSummary: report.indexSummary,
    totalDiagnostics,
    excludedDiagnostics: report.excludedDiagnostics,
    diffFilteredDiagnostics: report.diffFilteredDiagnostics,
    skippedDiagnostics: report.skippedDiagnostics,
    totalSymbols: packets.length,
    totalBlastRadius,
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
