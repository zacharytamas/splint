import { Context, Layer, Schema } from "effect"
import { type RankedSymbolPacket, SlopReport } from "../domain.js"
import { getRuleMetaById } from "../rulesCatalog.js"
import { computeCallerFactor, computeSymbolKindFactor } from "../scoring.js"

const encodeReportJson = Schema.encodeSync(Schema.fromJsonString(SlopReport, { space: 2 }))

const padRight = (value: string, width: number): string =>
  value.length >= width ? value : `${value}${" ".repeat(width - value.length)}`

const padLeft = (value: string, width: number): string =>
  value.length >= width ? value : `${" ".repeat(width - value.length)}${value}`

const formatRulesShort = (rules: ReadonlyArray<string>): string =>
  rules.map((rule) => rule.replace(/^(?:anti-slop|biome)\//, "")).join(", ")

const formatCallerCell = (prodCount: number, testCount: number, compact: boolean): string => {
  if (testCount === 0) {
    return String(prodCount)
  }
  return compact ? `${prodCount} (+${testCount}t)` : `${prodCount} (+${testCount} test)`
}

const formatFilterCounts = (excludedCount: number, exemptedCount: number): string => {
  const parts: Array<string> = []
  if (excludedCount > 0) {
    parts.push(`${excludedCount} excluded`)
  }
  if (exemptedCount > 0) {
    parts.push(`${exemptedCount} exempted`)
  }
  return parts.length > 0 ? `; ${parts.join(", ")}` : ""
}

const renderLeaderboard = (report: SlopReport, limit?: number): string => {
  const lines: Array<string> = []
  lines.push("SLOP-GRAPH BLAST-RADIUS LEADERBOARD")
  lines.push(`Target: ${report.targetDir}`)
  lines.push(
    `Graph:  ${report.indexSummary.fileCount} files, ${report.indexSummary.nodeCount} symbols, ${report.indexSummary.edgeCount} edges (${report.indexSummary.action})`,
  )
  const filterSuffix = formatFilterCounts(report.excludedDiagnostics, report.exemptedDiagnostics)
  lines.push(
    `Totals: ${report.totalDiagnostics} anti-slop violations across ${report.totalSymbols} symbols (cumulative blast radius: ${report.totalBlastRadius}${filterSuffix})`,
  )
  lines.push("")

  if (report.packets.length === 0) {
    lines.push("No anti-slop violations found. Clean boundary types across the target.")
    return lines.join("\n")
  }

  const visible = limit !== undefined ? report.packets.slice(0, Math.max(0, limit)) : report.packets
  if (visible.length < report.packets.length) {
    lines.push(`Showing: top ${visible.length} of ${report.packets.length} symbols`)
    lines.push("")
  }

  const rows = visible.map((packet) => ({
    rank: `#${packet.rank}`,
    score: String(packet.blastRadiusScore),
    violations: String(packet.violations),
    callers: formatCallerCell(packet.inboundCallerCount, packet.testCallerCount, true),
    symbol: `${packet.symbolName}`,
    location: `${packet.filePath}:${packet.startLine}`,
    rules: formatRulesShort(packet.rules),
  }))

  const colRank = Math.max(4, ...rows.map((r) => r.rank.length))
  const colScore = Math.max(5, ...rows.map((r) => r.score.length))
  const colViol = Math.max(5, ...rows.map((r) => r.violations.length))
  const colCallers = Math.max(7, ...rows.map((r) => r.callers.length))
  const colSymbol = Math.max(6, ...rows.map((r) => r.symbol.length))
  const colLoc = Math.max(8, ...rows.map((r) => r.location.length))

  const header = [
    padRight("RANK", colRank),
    padLeft("SCORE", colScore),
    padLeft("VIOLS", colViol),
    padLeft("CALLERS", colCallers),
    padRight("SYMBOL", colSymbol),
    padRight("LOCATION", colLoc),
    "RULES",
  ].join("  ")

  lines.push(header)
  lines.push("-".repeat(Math.min(120, header.length + 18)))

  for (const row of rows) {
    lines.push(
      [
        padRight(row.rank, colRank),
        padLeft(row.score, colScore),
        padLeft(row.violations, colViol),
        padLeft(row.callers, colCallers),
        padRight(row.symbol, colSymbol),
        padRight(row.location, colLoc),
        row.rules,
      ].join("  "),
    )
  }

  lines.push("")
  lines.push(
    "Score formula: blastRadiusScore = round(weightedViolations * callerFactor * kindFactor)",
  )
  lines.push(
    "  weightedViolations = sum per rule of severityWeight * (1st: 1.0, 2nd: 0.5, 3rd+: 0.25)",
  )
  lines.push(
    "  callerFactor = prodCallers > 0 ? prodCallers + 1 : 0.5; kindFactor = 0.5 for interface/type_alias else 1",
  )
  lines.push(
    `Next step: run \`slop-graph check ${report.targetDir} --format agent-md\` for graph-hydrated repair packets.`,
  )
  return lines.join("\n")
}

const renderPacketMarkdown = (packet: RankedSymbolPacket): string => {
  const lines: Array<string> = []
  const sigText = packet.signature !== null ? ` \`${packet.signature}\`` : ""
  lines.push(
    `## #${packet.rank} \`${packet.symbolName}\` (${packet.symbolKind}) — Blast Radius: ${packet.blastRadiusScore}`,
  )
  lines.push("")
  lines.push(
    `- **Location:** \`${packet.filePath}:${packet.startLine}-${packet.endLine}\`${sigText}`,
  )
  const testNote =
    packet.testCallerCount > 0
      ? ` (+${packet.testCallerCount} test caller(s) excluded by default)`
      : ""
  const callerFactor = computeCallerFactor(packet.inboundCallerCount)
  const callerText =
    packet.inboundCallerCount > 0
      ? `${callerFactor} (${packet.inboundCallerCount} prod caller${packet.inboundCallerCount === 1 ? "" : "s"} + 1)`
      : `${callerFactor} (0 prod callers, leaf)`
  const kindFactor = computeSymbolKindFactor(packet.symbolKind)
  const kindText = kindFactor !== 1 ? ` × ${kindFactor} (${packet.symbolKind})` : ""
  lines.push(
    `- **Blast Radius Math:** \`${packet.weightedViolations} weighted (${packet.violations} violation${packet.violations === 1 ? "" : "s"}) × ${callerText}${kindText} = ${packet.blastRadiusScore}\`${testNote}`,
  )
  lines.push(`- **Rules Triggered:** ${packet.rules.map((r) => `\`${r}\``).join(", ")}`)
  lines.push("")

  lines.push("### Diagnostics")
  for (const item of packet.diagnostics) {
    lines.push(
      `- \`${item.diagnostic.filePath}:${item.diagnostic.line}:${item.diagnostic.column}\` [\`${item.diagnostic.ruleId}\`] ${item.diagnostic.message}`,
    )
    lines.push(`  - *Fix guidance:* ${item.remediationHint}`)
  }
  lines.push("")

  if (packet.sourceSnippet !== null) {
    lines.push("### Offending Source")
    lines.push("```ts")
    lines.push(packet.sourceSnippet)
    lines.push("```")
    lines.push("")
  }

  lines.push(`### 1-Hop Production Callers (${packet.callers.length})`)
  if (packet.callers.length === 0) {
    lines.push(
      "- None (0 indexed production callers; safe to tighten locally without breaking production call sites).",
    )
  } else {
    for (const caller of packet.callers) {
      const callLineText =
        caller.callLines.length > 0 ? ` (calls at L${caller.callLines.join(", L")})` : ""
      lines.push(
        `- \`${caller.symbolName}\` (${caller.kind}) in \`${caller.filePath}:${caller.startLine}\`${callLineText}`,
      )
    }
  }
  if (packet.testCallers.length > 0) {
    const testFiles = Array.from(new Set(packet.testCallers.map((c) => c.filePath)))
    const listedFiles = testFiles
      .slice(0, 5)
      .map((filePath) => `\`${filePath}\``)
      .join(", ")
    const remainder = testFiles.length > 5 ? ` (+${testFiles.length - 5} more)` : ""
    lines.push(
      `- *Test callers (${packet.testCallerCount} across ${testFiles.length} test file${testFiles.length === 1 ? "" : "s"}):* ${listedFiles}${remainder}`,
    )
  }
  lines.push("")

  lines.push(`### 1-Hop Outbound Callees & References (${packet.callees.length})`)
  if (packet.callees.length === 0) {
    lines.push("- None indexed.")
  } else {
    for (const callee of packet.callees) {
      const rel = callee.relationships.join("/")
      lines.push(
        `- \`${callee.symbolName}\` (${callee.kind}, ${rel}) in \`${callee.filePath}:${callee.startLine}\``,
      )
    }
  }
  lines.push("")

  lines.push(`### Candidate Nearby Types & Schemas (${packet.nearbySchemas.length})`)
  if (packet.nearbySchemas.length === 0) {
    lines.push(
      "- None indexed. Inspect called modules or define a focused domain contract if appropriate.",
    )
  } else {
    lines.push(
      "*Heuristic candidates from the same file, imports, or nearby contract modules — verify relevance before reusing.*",
    )
    for (const schema of packet.nearbySchemas) {
      lines.push(
        `- \`${schema.name}\` (${schema.kind}, **${schema.proximity}**) in \`${schema.filePath}:${schema.startLine}\``,
      )
    }
  }
  lines.push("")

  lines.push("### First-Try Repair Checklist")
  let stepNum = 1
  if (packet.callees.length > 0) {
    const topCallees = packet.callees
      .slice(0, 4)
      .map((c) => `\`${c.symbolName}\` (\`${c.filePath}\`)`)
      .join(", ")
    lines.push(
      `${stepNum}. Inspect 1-hop outbound callees (${topCallees}) first — if a called boundary helper returns a broad or untagged union, tightening that shared helper often fixes this symbol and sibling callers together.`,
    )
    stepNum += 1
  }
  if (packet.nearbySchemas.length > 0) {
    const topSchemas = packet.nearbySchemas
      .slice(0, 3)
      .map((s) => `\`${s.name}\``)
      .join(", ")
    lines.push(
      `${stepNum}. Check whether any candidate nearby types (${topSchemas}) genuinely model this boundary; otherwise introduce a focused domain contract where appropriate.`,
    )
    stepNum += 1
  } else {
    lines.push(
      `${stepNum}. Tighten the boundary contract with a focused domain type or decoder instead of widening or casting.`,
    )
    stepNum += 1
  }
  if (packet.callers.length > 0) {
    const callerFiles = Array.from(new Set(packet.callers.map((c) => `\`${c.filePath}\``))).join(
      ", ",
    )
    const testVerify =
      packet.testCallerCount > 0
        ? ` (and verify the ${packet.testCallerCount} test call site(s))`
        : ""
    lines.push(
      `${stepNum}. Update \`${packet.symbolName}\` and check all ${packet.callers.length} production caller(s) in ${callerFiles}${testVerify}.`,
    )
    stepNum += 1
  } else {
    const testVerify =
      packet.testCallerCount > 0
        ? ` (verify the ${packet.testCallerCount} test call site(s) stay green)`
        : ""
    lines.push(
      `${stepNum}. Tighten \`${packet.symbolName}\` locally (0 production callers)${testVerify}.`,
    )
    stepNum += 1
  }
  lines.push(
    `${stepNum}. Re-run \`slop-graph check\` and your TypeScript typechecker to confirm zero regressions.`,
  )

  return lines.join("\n")
}

const renderRuleGuideMarkdown = (packets: ReadonlyArray<RankedSymbolPacket>): string => {
  const triggeredRuleIds = Array.from(new Set(packets.flatMap((packet) => packet.rules))).sort()

  if (triggeredRuleIds.length === 0) {
    return ""
  }

  const lines: Array<string> = []
  lines.push("## Rule Guide (Why These Rules Failed)")
  lines.push("")
  lines.push(
    "> **Core principle:** Parse untrusted data **once** at the I/O boundary into a named domain contract (interface/schema), then pass concrete types inward. Fix the root contract rather than adding `biome-ignore`, chained casts, or helper wrappers that just relocate the violation.",
  )
  lines.push("")

  for (const ruleId of triggeredRuleIds) {
    const meta = getRuleMetaById(ruleId)
    if (meta === undefined) {
      continue
    }
    lines.push(`### \`${meta.ruleId}\` (weight ${meta.severityWeight}) — ${meta.title}`)
    lines.push(`- **Intent:** ${meta.intent}`)
    lines.push(`- **Avoid:** ${meta.avoid}`)
    lines.push(`- **Preferred:** ${meta.preferredPattern}`)
    lines.push("")
  }

  return lines.join("\n").trimEnd()
}

const renderAgentMarkdown = (report: SlopReport, limit?: number): string => {
  const lines: Array<string> = []
  const visible = limit !== undefined ? report.packets.slice(0, Math.max(0, limit)) : report.packets
  const sliceSuffix =
    visible.length < report.packets.length
      ? ` (showing top ${visible.length} of ${report.packets.length})`
      : ""

  lines.push("# Slop-Graph Repair Packets")
  lines.push("")
  lines.push(`- **Target:** \`${report.targetDir}\``)
  lines.push(
    `- **Graph Index:** ${report.indexSummary.fileCount} files, ${report.indexSummary.nodeCount} symbols, ${report.indexSummary.edgeCount} edges (${report.indexSummary.action})`,
  )
  const filterNote = formatFilterCounts(report.excludedDiagnostics, report.exemptedDiagnostics)
  lines.push(
    `- **Summary:** ${report.totalDiagnostics} anti-slop diagnostic(s) across ${report.totalSymbols} symbol(s), ordered highest blast radius first${sliceSuffix}${filterNote}.`,
  )
  lines.push("")

  if (visible.length === 0) {
    lines.push("No anti-slop violations detected. Nothing to repair.")
    return lines.join("\n")
  }

  lines.push("## Priority Leaderboard")
  lines.push("")
  lines.push("| Rank | Score | Violations | Prod Callers | Symbol | Location | Rules |")
  lines.push("| ---: | ---: | ---: | ---: | --- | --- | --- |")
  for (const packet of visible) {
    const callerCol = formatCallerCell(packet.inboundCallerCount, packet.testCallerCount, false)
    lines.push(
      `| #${packet.rank} | **${packet.blastRadiusScore}** | ${packet.violations} | ${callerCol} | \`${packet.symbolName}\` | \`${packet.filePath}:${packet.startLine}\` | ${formatRulesShort(packet.rules)} |`,
    )
  }
  lines.push("")

  const ruleGuide = renderRuleGuideMarkdown(visible)
  if (ruleGuide.length > 0) {
    lines.push(ruleGuide)
    lines.push("")
  }

  lines.push("---")
  lines.push("")

  for (const packet of visible) {
    lines.push(renderPacketMarkdown(packet))
    lines.push("")
    lines.push("---")
    lines.push("")
  }

  return lines.join("\n").trimEnd()
}

const renderJson = (report: SlopReport, limit?: number): string => {
  if (limit === undefined || limit >= report.packets.length) {
    return encodeReportJson(report)
  }
  const sliced = new SlopReport({
    ...report,
    packets: report.packets.slice(0, Math.max(0, limit)),
  })
  return encodeReportJson(sliced)
}

export class ReportFormatter extends Context.Service<
  ReportFormatter,
  {
    readonly formatLeaderboard: (report: SlopReport, limit?: number) => string
    readonly formatAgentMarkdown: (report: SlopReport, limit?: number) => string
    readonly formatJson: (report: SlopReport, limit?: number) => string
  }
>()("slop-graph/services/ReportFormatter") {
  static readonly layer: Layer.Layer<ReportFormatter> = Layer.succeed(
    ReportFormatter,
    ReportFormatter.of({
      formatLeaderboard: renderLeaderboard,
      formatAgentMarkdown: renderAgentMarkdown,
      formatJson: renderJson,
    }),
  )
}
