import {
  type CalleeEdge,
  type CallerEdge,
  type HydratedDiagnostic,
  type IndexSummary,
  RankedSymbolPacket,
  type SchemaCandidate,
  SlopReport,
} from "./domain.js"

interface SymbolAccumulator {
  readonly filePath: string
  readonly symbolName: string
  readonly symbolKind: string
  startLine: number
  endLine: number
  signature: string | null
  readonly rules: Set<string>
  readonly callersByKey: Map<string, CallerEdge>
  readonly calleesByKey: Map<string, CalleeEdge>
  readonly schemasByKey: Map<string, SchemaCandidate>
  readonly diagnostics: Array<HydratedDiagnostic>
  sourceSnippet: string | null
}

const TEST_FILE_PATTERN =
  /(?:^|\/)(?:__tests__|tests?|spec)(?:\/|$)|\.(?:test|spec)\.[cm]?[jt]sx?$/i

export const isTestFilePath = (filePath: string): boolean =>
  TEST_FILE_PATTERN.test(filePath.replaceAll("\\", "/"))

export const computeBlastRadiusScore = (violations: number, inboundCallerCount: number): number =>
  violations * Math.max(1, inboundCallerCount)

export const buildSlopReport = (params: {
  readonly targetDir: string
  readonly indexSummary: IndexSummary
  readonly hydratedDiagnostics: ReadonlyArray<HydratedDiagnostic>
  readonly symbolSnippets?: ReadonlyMap<string, string> | undefined
  readonly includeTestCallers?: boolean | undefined
}): SlopReport => {
  const buckets = new Map<string, SymbolAccumulator>()

  for (const item of params.hydratedDiagnostics) {
    const symbol = item.context.enclosingSymbol
    const symbolName = symbol?.name ?? "<module>"
    const symbolKind = symbol?.kind ?? "file"
    const startLine = symbol?.startLine ?? item.diagnostic.line
    const endLine = symbol?.endLine ?? item.diagnostic.endLine
    const groupKey = `${item.diagnostic.filePath}::${symbolName}::${startLine}`

    let acc = buckets.get(groupKey)
    if (acc === undefined) {
      acc = {
        filePath: item.diagnostic.filePath,
        symbolName,
        symbolKind,
        startLine,
        endLine,
        signature: symbol?.signature ?? null,
        rules: new Set<string>(),
        callersByKey: new Map<string, CallerEdge>(),
        calleesByKey: new Map<string, CalleeEdge>(),
        schemasByKey: new Map<string, SchemaCandidate>(),
        diagnostics: [],
        sourceSnippet: params.symbolSnippets?.get(groupKey) ?? item.sourceSnippet,
      }
      buckets.set(groupKey, acc)
    } else {
      acc.startLine = Math.min(acc.startLine, startLine)
      acc.endLine = Math.max(acc.endLine, endLine)
      if (acc.sourceSnippet === null && item.sourceSnippet !== null) {
        acc.sourceSnippet = item.sourceSnippet
      }
    }

    acc.rules.add(item.diagnostic.ruleId)
    acc.diagnostics.push(item)

    for (const caller of item.context.callers) {
      const callerKey = `${caller.filePath}:${caller.startLine}:${caller.symbolName}`
      if (!acc.callersByKey.has(callerKey)) {
        acc.callersByKey.set(callerKey, caller)
      }
    }

    for (const callee of item.context.callees) {
      const calleeKey = `${callee.filePath}:${callee.startLine}:${callee.symbolName}`
      if (!acc.calleesByKey.has(calleeKey)) {
        acc.calleesByKey.set(calleeKey, callee)
      }
    }

    for (const schema of item.context.nearbySchemas) {
      const schemaKey = `${schema.filePath}:${schema.startLine}:${schema.name}`
      if (!acc.schemasByKey.has(schemaKey)) {
        acc.schemasByKey.set(schemaKey, schema)
      }
    }
  }

  const unsorted = Array.from(buckets.values()).map((acc) => {
    const allCallers = Array.from(acc.callersByKey.values()).sort((a, b) =>
      `${a.filePath}:${a.startLine}`.localeCompare(`${b.filePath}:${b.startLine}`),
    )
    const callers = allCallers.filter((caller) => !isTestFilePath(caller.filePath))
    const testCallers = allCallers.filter((caller) => isTestFilePath(caller.filePath))
    const callees = Array.from(acc.calleesByKey.values()).sort((a, b) =>
      `${a.filePath}:${a.startLine}`.localeCompare(`${b.filePath}:${b.startLine}`),
    )
    const nearbySchemas = Array.from(acc.schemasByKey.values())
    const sortedDiagnostics = [...acc.diagnostics].sort((a, b) => {
      if (a.diagnostic.line !== b.diagnostic.line) {
        return a.diagnostic.line - b.diagnostic.line
      }
      return a.diagnostic.column - b.diagnostic.column
    })
    const violations = sortedDiagnostics.length
    const inboundCallerCount = callers.length
    const testCallerCount = testCallers.length
    const effectiveCallers = params.includeTestCallers
      ? inboundCallerCount + testCallerCount
      : inboundCallerCount
    const blastRadiusScore = computeBlastRadiusScore(violations, effectiveCallers)

    return {
      filePath: acc.filePath,
      symbolName: acc.symbolName,
      symbolKind: acc.symbolKind,
      startLine: acc.startLine,
      endLine: acc.endLine,
      signature: acc.signature,
      violations,
      inboundCallerCount,
      testCallerCount,
      blastRadiusScore,
      rules: Array.from(acc.rules).sort(),
      callers,
      testCallers,
      callees,
      nearbySchemas,
      sourceSnippet: acc.sourceSnippet,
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

  return new SlopReport({
    targetDir: params.targetDir,
    indexSummary: params.indexSummary,
    totalDiagnostics: params.hydratedDiagnostics.length,
    totalSymbols: packets.length,
    totalBlastRadius,
    packets,
  })
}

export interface SlopFilterOptions {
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

export const filterSlopReport = (report: SlopReport, options: SlopFilterOptions): SlopReport => {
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
        ? packet.diagnostics.filter((item) => matchesRuleFilter(item.diagnostic.ruleId, ruleFilter))
        : packet.diagnostics

    if (diagnostics.length === 0) {
      continue
    }

    const violations = diagnostics.length
    const rules = Array.from(new Set(diagnostics.map((d) => d.diagnostic.ruleId))).sort()
    const blastRadiusScore = computeBlastRadiusScore(violations, effectiveCallers)

    matched.push(
      new RankedSymbolPacket({
        ...packet,
        violations,
        blastRadiusScore,
        rules,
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

  return new SlopReport({
    targetDir: report.targetDir,
    indexSummary: report.indexSummary,
    totalDiagnostics,
    totalSymbols: packets.length,
    totalBlastRadius,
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
