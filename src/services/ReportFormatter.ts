import { Context, Layer, Schema } from "effect"
import { DEFAULT_CONFIG_LABEL } from "../configLoader.js"
import {
  type LinterKind,
  type RankedSymbolPacket,
  type RuleGuideEntry,
  resolveLinterMetadata,
  SharedEvidence,
  SplintReport,
} from "../domain.js"
import {
  computeScoreBreakdown,
  countBlockingDiagnostics,
  countReportSeverities,
  isBlockingSeverity,
  isTestFilePath,
  SAME_FILE_CALLER_WEIGHT,
} from "../scoring.js"

const encodeReportJson = Schema.encodeSync(Schema.fromJsonString(SplintReport, { space: 2 }))

const ClaudeHookBlockSchema = Schema.Struct({
  decision: Schema.Literal("block"),
  reason: Schema.String,
})
const encodeClaudeHookBlock = Schema.encodeSync(Schema.fromJsonString(ClaudeHookBlockSchema))

const ClaudeHookNoticeSchema = Schema.Struct({
  systemMessage: Schema.String,
})
const encodeClaudeHookNotice = Schema.encodeSync(Schema.fromJsonString(ClaudeHookNoticeSchema))

const renderFencedCode = (code: string, lang: string, indent = ""): Array<string> => {
  const longestRun = Math.max(0, ...Array.from(code.matchAll(/`+/g), (m) => m[0].length))
  const fence = "`".repeat(Math.max(3, longestRun + 1))
  return [
    `${indent}${fence}${lang}`,
    ...code.split("\n").map((line) => `${indent}${line}`),
    `${indent}${fence}`,
  ]
}

const padRight = (value: string, width: number): string =>
  value.length >= width ? value : `${value}${" ".repeat(width - value.length)}`

const padLeft = (value: string, width: number): string =>
  value.length >= width ? value : `${" ".repeat(width - value.length)}${value}`

const formatRulesShort = (rules: ReadonlyArray<string>): string =>
  rules
    .map((rule) =>
      rule.replace(/^(?:anti-slop|arch|biome|oxlint|ts|typescript|eslint|lint\/[a-z]+)\//, ""),
    )
    .join(", ")

const formatLinterPhrasing = (
  linters: ReadonlyArray<LinterKind>,
): { readonly ignoreDirective: string; readonly exemptionConfig: string } => {
  const meta = resolveLinterMetadata(linters)
  return {
    ignoreDirective: meta.ignoreDirective,
    exemptionConfig: meta.exemptionConfig,
  }
}

const formatCallerCell = (
  crossFileCount: number,
  sameFileCount: number,
  testCount: number,
  compact: boolean,
  transitiveCount = 0,
): string => {
  const parts: Array<string> = []
  if (sameFileCount > 0) {
    parts.push(compact ? `${sameFileCount}L` : `${sameFileCount} local`)
  }
  if (testCount > 0) {
    parts.push(compact ? `${testCount}t` : `${testCount} test`)
  }
  if (transitiveCount > 0) {
    parts.push(`${transitiveCount} 2-hop`)
  }
  if (parts.length === 0) {
    return String(crossFileCount)
  }
  return `${crossFileCount} (+${parts.join(", ")})`
}

const formatFilterSummary = (report: SplintReport): string => {
  const parts: Array<string> = []
  if (report.excludedDiagnostics > 0) {
    parts.push(`${report.excludedDiagnostics} excluded`)
  }
  if (report.diffFilteredDiagnostics > 0) {
    parts.push(`${report.diffFilteredDiagnostics} outside diff`)
  }
  if (report.skippedDiagnostics > 0) {
    parts.push(`${report.skippedDiagnostics} skipped by handler`)
  }
  return parts.length > 0 ? `; ${parts.join(", ")}` : ""
}

const sliceReport = (report: SplintReport, limit?: number): SplintReport => {
  if (limit === undefined || limit >= report.packets.length) {
    return report
  }
  const visible = report.packets.slice(0, Math.max(0, limit))
  const activeRules = new Set(visible.flatMap((p) => p.rules))
  const activeRefs = new Set(visible.flatMap((p) => p.referenceKeys))
  return new SplintReport({
    ...report,
    ruleGuide: report.ruleGuide.filter((entry) => activeRules.has(entry.ruleId)),
    sharedEvidence: new SharedEvidence({
      symbols: report.sharedEvidence.symbols.filter((s) => activeRefs.has(s.refKey)),
      moduleExports: report.sharedEvidence.moduleExports.filter((m) => activeRefs.has(m.refKey)),
      exampleImporters: report.sharedEvidence.exampleImporters.filter((e) =>
        activeRefs.has(e.refKey),
      ),
      unresolvedReferences: report.sharedEvidence.unresolvedReferences.filter((entry) =>
        activeRefs.has(entry.refKey),
      ),
    }),
    packets: visible,
  })
}

const HIGH_SCORE_COLOR_THRESHOLD = 20
const ELEVATED_SCORE_COLOR_THRESHOLD = 10

const ansi = (text: string, code: string, enabled: boolean): string =>
  enabled ? `\x1b[${code}m${text}\x1b[0m` : text

const renderLeaderboard = (
  report: SplintReport,
  limit?: number,
  options?: { readonly color?: boolean | undefined },
): string => {
  const color = options?.color === true
  const lines: Array<string> = []
  lines.push(ansi("SPLINT BLAST-RADIUS LEADERBOARD", "1;36", color))
  lines.push(`Target: ${report.targetDir}`)
  if (report.linters.length > 0) {
    lines.push(`Linter: ${report.linters.join(", ")}`)
  }
  if (report.configSource !== null) {
    lines.push(`Config: ${report.configSource}`)
  } else {
    lines.push(`Config: (default: ${DEFAULT_CONFIG_LABEL})`)
  }
  lines.push(
    `Graph:  ${report.indexSummary.fileCount} files, ${report.indexSummary.nodeCount} symbols, ${report.indexSummary.edgeCount} edges (${report.indexSummary.action})`,
  )
  lines.push(
    `Totals: ${report.totalDiagnostics} diagnostic(s) across ${report.totalSymbols} symbol(s) (cumulative blast radius: ${report.totalBlastRadius}${formatFilterSummary(report)})`,
  )
  lines.push("")

  if (report.packets.length === 0) {
    lines.push(ansi("No actionable diagnostics found.", "32", color))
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
    scoreNum: packet.blastRadiusScore,
    violations: String(packet.violations),
    callers: formatCallerCell(
      packet.crossFileCallerCount,
      packet.sameFileCallerCount,
      packet.testCallerCount,
      true,
      packet.transitiveCallerCount,
    ),
    symbol: packet.isExported ? packet.symbolName : `${packet.symbolName} [priv]`,
    isExported: packet.isExported,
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

  lines.push(ansi(header, "1", color))
  lines.push(ansi("-".repeat(Math.min(120, header.length + 18)), "2", color))

  for (const row of rows) {
    const scoreCode =
      row.scoreNum >= HIGH_SCORE_COLOR_THRESHOLD
        ? "1;31"
        : row.scoreNum >= ELEVATED_SCORE_COLOR_THRESHOLD
          ? "1;33"
          : "1"
    lines.push(
      [
        ansi(padRight(row.rank, colRank), "36", color),
        ansi(padLeft(row.score, colScore), scoreCode, color),
        padLeft(row.violations, colViol),
        padLeft(row.callers, colCallers),
        row.isExported
          ? padRight(row.symbol, colSymbol)
          : ansi(padRight(row.symbol, colSymbol), "2", color),
        ansi(padRight(row.location, colLoc), "2;36", color),
        row.rules,
      ].join("  "),
    )
  }

  lines.push("")
  lines.push(
    ansi(
      `Score formula: max(1, round(weightedViolations * callerFactor * kindFactor * visibilityFactor)) [cross-file callers = 1.0, same-file = ${SAME_FILE_CALLER_WEIGHT}]`,
      "2",
      color,
    ),
  )
  lines.push(
    `Next step: run \`splint check ${report.targetDir} --format agent-md --limit 10\` for hydrated repair packets.`,
  )
  return lines.join("\n")
}

const renderRuleGuideMarkdown = (entries: ReadonlyArray<RuleGuideEntry>): string => {
  if (entries.length === 0) {
    return ""
  }

  const lines: Array<string> = []
  lines.push("## Rule Guide")
  lines.push("")

  for (const entry of entries) {
    lines.push(`### \`${entry.ruleId}\` (weight ${entry.weight}) — ${entry.title}`)
    lines.push(`- **Intent:** ${entry.intent}`)
    if (entry.avoid !== null) {
      lines.push(`- **Avoid:** ${entry.avoid}`)
    }
    if (entry.preferred !== null) {
      lines.push(`- **Preferred:** ${entry.preferred}`)
    }
    lines.push("")
  }

  return lines.join("\n").trimEnd()
}

const renderSharedEvidenceMarkdown = (shared: SharedEvidence): string => {
  const unresolved = shared.unresolvedReferences
  const hasAny =
    shared.symbols.length > 0 ||
    shared.moduleExports.length > 0 ||
    shared.exampleImporters.length > 0 ||
    unresolved.length > 0
  if (!hasAny) {
    return ""
  }

  const lines: Array<string> = []
  lines.push("## Shared Reference Evidence")
  lines.push("")

  for (const sym of shared.symbols) {
    const sig = sym.signature !== null ? ` \`${sym.signature}\`` : ""
    lines.push(
      `### Symbol \`${sym.symbolName}\` (${sym.kind}) — \`${sym.filePath}:${sym.startLine}-${sym.endLine}\`${sig}`,
    )
    if (sym.docstring !== null && sym.docstring.trim().length > 0) {
      lines.push(`> ${sym.docstring.trim().replaceAll("\n", "\n> ")}`)
    }
    if (sym.source !== null) {
      lines.push(...renderFencedCode(sym.source, "ts"))
    }
    lines.push("")
  }

  for (const mod of shared.moduleExports) {
    lines.push(`### Module Exports — \`${mod.filePath}\` (${mod.exports.length})`)
    if (mod.exports.length === 0) {
      lines.push("- No exported symbols indexed.")
    } else {
      for (const exp of mod.exports) {
        const sig = exp.signature !== null ? ` \`${exp.signature}\`` : ""
        lines.push(`- \`${exp.name}\` (${exp.kind}, L${exp.startLine})${sig}`)
      }
    }
    lines.push("")
  }

  for (const imp of shared.exampleImporters) {
    lines.push(`### Example Usages of \`${imp.specifier}\` (${imp.examples.length})`)
    if (imp.examples.length === 0) {
      lines.push(`- No existing importers of \`${imp.specifier}\` indexed.`)
    } else {
      for (const ex of imp.examples) {
        lines.push(`- \`${ex.filePath}:${ex.importLine}\` — \`${ex.importStatement}\``)
        if (ex.snippet !== null) {
          lines.push(...renderFencedCode(ex.snippet, "ts"))
        }
      }
    }
    lines.push("")
  }

  if (unresolved.length > 0) {
    lines.push("### Unresolved Evidence References")
    lines.push(
      "*Warning: The following `splint.config.ts` evidence targets were not found in the CodeGraph index. Check for renamed files or symbols:*",
    )
    for (const ref of unresolved) {
      lines.push(`- \`${ref.refKey}\` — ${ref.reason}`)
    }
    lines.push("")
  }

  return lines.join("\n").trimEnd()
}

const renderIndirectCallerLines = (packet: RankedSymbolPacket): Array<string> => {
  const lines: Array<string> = []
  const transitive = packet.transitiveCallers ?? []
  if (transitive.length > 0) {
    const count = Math.max(packet.transitiveCallerCount ?? 0, transitive.length)
    lines.push(`- *2-hop transitive callers (${count}):*`)
    for (const caller of transitive) {
      lines.push(
        `  - \`${caller.symbolName}\` (${caller.kind}) in \`${caller.filePath}:${caller.startLine}\` (via \`${caller.viaSymbol}\`)`,
      )
    }
  }
  const unlinked = packet.unlinkedCallSites ?? []
  if (unlinked.length > 0) {
    const count = Math.max(packet.unlinkedCallSiteCount ?? 0, unlinked.length)
    const matchedName = packet.symbolName.includes(".")
      ? (packet.symbolName.split(".").at(-1) ?? packet.symbolName)
      : packet.symbolName
    lines.push(
      `- *Potential dynamic/unlinked call sites (${count} unlinked reference(s) named \`${matchedName}\` — verify before changing signature):*`,
    )
    for (const ref of unlinked) {
      lines.push(`  - \`${ref.referenceName}\` in \`${ref.filePath}:${ref.line}\``)
    }
  }
  return lines
}

const renderPacketMarkdown = (
  packet: RankedSymbolPacket,
  includeTestCallers: boolean,
  unresolvedRefKeys: ReadonlySet<string>,
): string => {
  const lines: Array<string> = []
  const sigText = packet.signature !== null ? ` \`${packet.signature}\`` : ""
  const visTag = packet.isExported ? "" : ", private"
  lines.push(
    `## #${packet.rank} \`${packet.symbolName}\` (${packet.symbolKind}${visTag}) — Blast Radius: ${packet.blastRadiusScore}`,
  )
  lines.push("")
  lines.push(
    `- **Location:** \`${packet.filePath}:${packet.startLine}-${packet.endLine}\`${sigText}`,
  )
  const breakdown = computeScoreBreakdown({
    weightedViolations: packet.weightedViolations,
    crossFileCallerCount: packet.crossFileCallerCount,
    sameFileCallerCount: packet.sameFileCallerCount,
    testCallerCount: packet.testCallerCount,
    symbolKind: packet.symbolKind,
    isExported: packet.isExported,
    includeTestCallers,
  })
  const visMath = breakdown.visibilityFactor < 1 ? ` × ${breakdown.visibilityFactor} private` : ""
  const testNote =
    packet.testCallerCount > 0
      ? includeTestCallers
        ? ` (includes ${packet.testCallerCount} test caller(s))`
        : ` (+${packet.testCallerCount} test caller(s) excluded from score)`
      : ""
  lines.push(
    `- **Score:** \`round(${packet.weightedViolations} weighted × ${breakdown.callerFactor} callerFactor × ${breakdown.kindFactor} kindFactor${visMath}) = ${packet.blastRadiusScore}\`${testNote}`,
  )
  lines.push(`- **Rules:** ${packet.rules.map((r) => `\`${r}\``).join(", ")}`)
  const resolvedRefs = packet.referenceKeys.filter((k) => !unresolvedRefKeys.has(k))
  if (resolvedRefs.length > 0) {
    lines.push(
      `- **References (see Shared Reference Evidence above):** ${resolvedRefs.map((k) => `\`${k}\``).join(", ")}`,
    )
  }
  lines.push("")

  lines.push("### Diagnostics")
  for (const item of packet.diagnostics) {
    const sevPrefix = isBlockingSeverity(item.diagnostic.severity)
      ? ""
      : `(${item.diagnostic.severity}) `
    lines.push(
      `- \`${item.diagnostic.filePath}:${item.diagnostic.line}:${item.diagnostic.column}\` [\`${item.handlerId}\`] ${sevPrefix}${item.diagnostic.message}`,
    )
    if (item.remediationHint !== null) {
      lines.push(`  - *Fix guidance:* ${item.remediationHint}`)
    }
  }
  lines.push("")

  const rationaleNotes = packet.rationaleNotes ?? []
  if (rationaleNotes.length > 0) {
    lines.push("### Design Rationale & References")
    for (const note of rationaleNotes) {
      lines.push(`- [${note.tag}] ${note.text} (L${note.line}, ${note.scope})`)
    }
    lines.push("")
  }

  const importCycles = packet.importCycles ?? []
  if (importCycles.length > 0) {
    lines.push("### Circular Imports")
    for (const cycle of importCycles) {
      if (cycle.files.length <= 2) {
        lines.push(`- ${[...cycle.files, cycle.files[0]].map((f) => `\`${f}\``).join(" -> ")}`)
      } else {
        lines.push(
          `- Mutual import cycle (${cycle.files.length} files): ${cycle.files.map((f) => `\`${f}\``).join(", ")}`,
        )
      }
    }
    lines.push("")
  }

  const fileImporters = packet.fileImporters ?? []
  const prodFileImportersShown = fileImporters.filter((imp) => !isTestFilePath(imp.filePath)).length
  const totalFileImporters = packet.totalFileImporters ?? prodFileImportersShown
  const totalTestFileImporters = packet.totalTestFileImporters ?? 0
  if (fileImporters.length > 0 || totalTestFileImporters > 0) {
    const testSuffix =
      totalTestFileImporters > 0
        ? ` (+${totalTestFileImporters} test file${totalTestFileImporters === 1 ? "" : "s"})`
        : ""
    lines.push(`### File Importers (${totalFileImporters}${testSuffix})`)
    if (fileImporters.length === 0) {
      lines.push("- None (0 indexed production importers).")
    } else {
      for (const imp of fileImporters) {
        const loc = imp.importLine !== null ? `:${imp.importLine}` : ""
        const stmt = imp.importStatement !== null ? ` — \`${imp.importStatement}\`` : ""
        lines.push(`- \`${imp.filePath}${loc}\`${stmt}`)
        if (imp.snippet !== undefined && imp.snippet !== null) {
          lines.push(...renderFencedCode(imp.snippet, "ts", "  "))
        }
      }
      if (totalFileImporters > prodFileImportersShown) {
        lines.push(
          `- *Showing ${prodFileImportersShown} of ${totalFileImporters} production importers.*`,
        )
      }
    }
    lines.push("")
  }

  if (packet.sourceSnippet !== null) {
    lines.push("### Offending Source")
    lines.push(...renderFencedCode(packet.sourceSnippet, "ts"))
    lines.push("")
  }

  const indirectCallerLines = renderIndirectCallerLines(packet)
  if (packet.callers.length > 0 || packet.testCallers.length > 0) {
    const scopeSummary =
      packet.sameFileCallerCount > 0
        ? ` — ${packet.crossFileCallerCount} cross-file, ${packet.sameFileCallerCount} same-file`
        : ""
    lines.push(`### 1-Hop Production Callers (${packet.inboundCallerCount}${scopeSummary})`)
    const snippetsShown = packet.callers.filter(
      (caller) => caller.snippet !== undefined && caller.snippet !== null,
    ).length
    if (snippetsShown > 0 && snippetsShown < packet.callers.length) {
      lines.push(
        `*Showing usage snippets for ${snippetsShown} of ${packet.callers.length} callers (distributed across files).*`,
      )
    }
    if (packet.callers.length === 0) {
      lines.push("- None (0 indexed production callers).")
    } else {
      for (const caller of packet.callers) {
        const callLineText =
          caller.callLines.length > 0 ? ` (calls at L${caller.callLines.join(", L")})` : ""
        const sameFileTag = caller.filePath === packet.filePath ? " [same-file]" : ""
        const confidenceTag =
          caller.confidence === "heuristic" || caller.confidence === "inferred"
            ? ` [${caller.confidence}]`
            : ""
        lines.push(
          `- \`${caller.symbolName}\` (${caller.kind}) in \`${caller.filePath}:${caller.startLine}\`${callLineText}${sameFileTag}${confidenceTag}`,
        )
        if (caller.snippet !== undefined && caller.snippet !== null) {
          lines.push(...renderFencedCode(caller.snippet, "ts", "  "))
        }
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
    lines.push(...indirectCallerLines)
    lines.push("")
  } else if (indirectCallerLines.length > 0) {
    lines.push("### Indirect & Unlinked Callers")
    lines.push(...indirectCallerLines)
    lines.push("")
  }

  if (packet.callees.length > 0) {
    lines.push(`### 1-Hop Outbound Callees & References (${packet.callees.length})`)
    for (const callee of packet.callees) {
      const rel = callee.relationships.join("/")
      const sig = callee.signature !== null ? ` — \`${callee.signature}\`` : ""
      lines.push(
        `- \`${callee.symbolName}\` (${callee.kind}, ${rel}) in \`${callee.filePath}:${callee.startLine}\`${sig}`,
      )
      if (callee.docstring !== undefined && callee.docstring !== null) {
        lines.push(`  - *Doc:* ${callee.docstring}`)
      }
    }
    lines.push("")
  }

  if (packet.nearbyTypes.length > 0) {
    lines.push(`### Candidate Nearby Types & Schemas (${packet.nearbyTypes.length})`)
    lines.push(
      "*Heuristic candidates from the same file, imports, or nearby contract modules — verify relevance before reusing.*",
    )
    for (const candidate of packet.nearbyTypes) {
      lines.push(
        `- \`${candidate.name}\` (${candidate.kind}, **${candidate.proximity}**) in \`${candidate.filePath}:${candidate.startLine}\``,
      )
    }
    lines.push("")
  }

  lines.push("### Repair Checklist")
  let stepNum = 1
  for (const customStep of packet.checklist) {
    lines.push(`${stepNum}. ${customStep}`)
    stepNum += 1
  }
  if (packet.checklist.length === 0) {
    if (packet.callees.length > 0) {
      const topCallees = packet.callees
        .slice(0, 4)
        .map((c) => `\`${c.symbolName}\` (\`${c.filePath}\`)`)
        .join(", ")
      lines.push(
        `${stepNum}. Inspect 1-hop outbound callees (${topCallees}) first — tightening a shared helper contract often fixes this symbol and sibling callers together.`,
      )
      stepNum += 1
    }
    if (packet.callers.length > 0) {
      const callerFiles = Array.from(new Set(packet.callers.map((c) => `\`${c.filePath}\``))).join(
        ", ",
      )
      lines.push(
        `${stepNum}. Update \`${packet.symbolName}\` and verify all ${packet.callers.length} production caller(s) in ${callerFiles}.`,
      )
      stepNum += 1
    }
  }
  lines.push(`${stepNum}. Re-run \`splint check\` and your typechecker to verify zero regressions.`)

  return lines.join("\n")
}

const renderAgentMarkdownCore = (
  report: SplintReport,
  limit?: number,
  budgetNotice?: string,
): string => {
  const sliced = sliceReport(report, limit)
  const visible = sliced.packets
  const sliceSuffix =
    visible.length < report.packets.length
      ? ` (showing top ${visible.length} of ${report.packets.length})`
      : ""

  const lines: Array<string> = []
  lines.push("# Splint Repair Packets")
  lines.push("")
  lines.push(`- **Target:** \`${report.targetDir}\``)
  if (report.linters.length > 0) {
    lines.push(`- **Linters:** ${report.linters.map((l) => `\`${l}\``).join(", ")}`)
  }
  if (report.configSource !== null) {
    lines.push(`- **Config:** \`${report.configSource}\``)
  } else {
    lines.push(`- **Config:** default (\`${DEFAULT_CONFIG_LABEL}\`)`)
  }
  lines.push(
    `- **Graph Index:** ${report.indexSummary.fileCount} files, ${report.indexSummary.nodeCount} symbols, ${report.indexSummary.edgeCount} edges (${report.indexSummary.action})`,
  )
  const sevCounts = countReportSeverities(report)
  const sevBreakdown =
    sevCounts.warnings > 0
      ? ` (${sevCounts.errors} error${sevCounts.errors === 1 ? "" : "s"}, ${sevCounts.warnings} warning${sevCounts.warnings === 1 ? "" : "s"})`
      : ""
  lines.push(
    `- **Summary:** ${report.totalDiagnostics} diagnostic(s)${sevBreakdown} across ${report.totalSymbols} symbol(s), ordered highest blast radius first${sliceSuffix}${formatFilterSummary(report)}.`,
  )
  lines.push("")

  const phrasing = formatLinterPhrasing(report.linters)
  lines.push(
    `- **Repair discipline:** Fix the underlying type boundary. Never evade rules with out-parameters (\`fooInto(..., out)\`), generic \`<T>(x: T): T\` cast wrappers (\`as T\`), widened types (\`Record<string, unknown>\` / \`object\`), or ${phrasing.ignoreDirective}. If a flagged site is a genuinely untyped low-level runtime/proxy boundary, propose a scoped exemption (${phrasing.exemptionConfig}) instead of contorting the code.`,
  )
  lines.push("")

  if (budgetNotice !== undefined) {
    lines.push(budgetNotice)
    lines.push("")
  }

  if (visible.length === 0) {
    if (budgetNotice === undefined) {
      lines.push("No actionable diagnostics detected. Nothing to repair.")
    }
    return lines.join("\n").trimEnd()
  }

  lines.push("## Priority Leaderboard")
  lines.push("")
  lines.push("| Rank | Score | Violations | Prod Callers | Symbol | Location | Rules |")
  lines.push("| ---: | ---: | ---: | ---: | --- | --- | --- |")
  for (const packet of visible) {
    const callerCol = formatCallerCell(
      packet.crossFileCallerCount,
      packet.sameFileCallerCount,
      packet.testCallerCount,
      false,
      packet.transitiveCallerCount,
    )
    const symCell = packet.isExported
      ? `\`${packet.symbolName}\``
      : `\`${packet.symbolName}\` *(private)*`
    lines.push(
      `| #${packet.rank} | **${packet.blastRadiusScore}** | ${packet.violations} | ${callerCol} | ${symCell} | \`${packet.filePath}:${packet.startLine}\` | ${formatRulesShort(packet.rules)} |`,
    )
  }
  lines.push("")

  const ruleGuide = renderRuleGuideMarkdown(sliced.ruleGuide)
  if (ruleGuide.length > 0) {
    lines.push(ruleGuide)
    lines.push("")
  }

  const sharedRef = renderSharedEvidenceMarkdown(sliced.sharedEvidence)
  if (sharedRef.length > 0) {
    lines.push(sharedRef)
    lines.push("")
  }

  lines.push("---")
  lines.push("")

  const includeTestCallers = sliced.includeTestCallers === true
  const unresolvedRefKeys = new Set(
    sliced.sharedEvidence.unresolvedReferences.map((entry) => entry.refKey),
  )
  for (const packet of visible) {
    lines.push(renderPacketMarkdown(packet, includeTestCallers, unresolvedRefKeys))
    lines.push("")
    lines.push("---")
    lines.push("")
  }

  return lines.join("\n").trimEnd()
}

const renderAgentMarkdown = (
  report: SplintReport,
  limit?: number,
  options?: { readonly maxChars?: number | undefined },
): string => {
  const maxChars = options?.maxChars
  const full = renderAgentMarkdownCore(report, limit)
  if (maxChars === undefined || full.length <= maxChars) {
    return full
  }

  const initialCount =
    limit !== undefined
      ? Math.min(Math.max(0, limit), report.packets.length)
      : report.packets.length

  // Binary-search the largest number of complete symbol packets (preserving valid Markdown fences
  // and pruned Rule Guide / Shared Reference Evidence) that fits inside `maxChars` in O(log n) renders.
  let lo = 1
  let hi = initialCount - 1
  let bestCandidate: string | null = null

  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2)
    const notice = `> **Output truncated to fit \`--max-chars ${maxChars}\`:** showing top ${mid} of ${report.packets.length} symbol(s). Re-run with \`--limit ${mid}\`, \`--changed --diff\`, or a higher \`--max-chars\`.`
    const candidate = renderAgentMarkdownCore(report, mid, notice)
    if (candidate.length <= maxChars) {
      bestCandidate = candidate
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }

  if (bestCandidate !== null) {
    return bestCandidate
  }

  const fallbackNotice = `> **Output truncated to fit \`--max-chars ${maxChars}\`:** top symbol packet exceeded budget (${report.packets.length} symbol(s) omitted). Re-run with \`--limit 1\` or a higher \`--max-chars\`.`
  const headerOnly = renderAgentMarkdownCore(report, 0, fallbackNotice)
  if (headerOnly.length <= maxChars) {
    return headerOnly
  }
  const suffix = "\n... (truncated to --max-chars)"
  const clipAt = Math.max(0, maxChars - suffix.length)
  return `${headerOnly.slice(0, clipAt)}${suffix}`.slice(0, maxChars)
}

const normalizePluginMessageForGrouping = (message: string): string =>
  message
    .replace(/`[^`]+`/g, "`<id>`")
    .replace(/"[^"]+"/g, '"<val>"')
    .replace(/'[^']+'/g, "'<val>'")
    .trim()

const deriveSuggestedHandlerId = (category: string, handlerId: string): string => {
  if (category === "plugin") {
    const base = handlerId.replace(/^plugin\//, "").replace(/-[a-f0-9]{6}$/, "")
    return `repo/${base.length > 0 ? base : "custom-plugin-rule"}`
  }
  const tail = category.split("/").pop() ?? category
  const kebab = tail
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
  return `repo/${kebab.length > 0 ? kebab : "custom-rule"}`
}

const extractFirstLine = (message: string): string =>
  message.split(/\r?\n/)[0]?.trim() ?? message.trim()

const extractMatchPhrase = (message: string): string => {
  const firstSentence = extractFirstLine(message)
  if (firstSentence.length <= 72) {
    return firstSentence
  }
  const clipped = firstSentence.slice(0, 72)
  const lastSpace = clipped.lastIndexOf(" ")
  return lastSpace >= 24 ? clipped.slice(0, lastSpace) : clipped
}

const escapeRegexLiteral = (value: string): string => value.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")

const buildPluginMessageRegexLiteral = (firstLine: string): string => {
  const tokenPattern = /(`[^`]+`|"[^"]+"|'[^']+')/g
  let pattern = ""
  let cursor = 0
  for (const match of firstLine.matchAll(tokenPattern)) {
    const start = match.index ?? 0
    if (start > cursor) {
      pattern += escapeRegexLiteral(firstLine.slice(cursor, start))
    }
    const token = match[0]
    if (token.startsWith("`")) {
      pattern += "`[^`]+`"
    } else if (token.startsWith('"')) {
      pattern += '"[^"]+"'
    } else {
      pattern += "'[^']+'"
    }
    cursor = start + token.length
  }
  if (cursor < firstLine.length) {
    pattern += escapeRegexLiteral(firstLine.slice(cursor))
  }
  return `/${pattern}/`
}

const renderUnmatchedScaffolding = (report: SplintReport): string => {
  const groups = new Map<
    string,
    {
      readonly linter: LinterKind
      readonly category: string
      readonly handlerId: string
      readonly sampleLocation: string
      readonly sampleMessage: string
      readonly distinctFirstLines: Set<string>
      count: number
    }
  >()

  for (const packet of report.packets) {
    for (const item of packet.diagnostics) {
      if (item.matchedHandler) {
        continue
      }
      const groupDiscriminator =
        item.diagnostic.category === "plugin"
          ? normalizePluginMessageForGrouping(item.diagnostic.message)
          : item.diagnostic.category
      const key = `${item.diagnostic.linter}::${item.diagnostic.category}::${groupDiscriminator}`
      const firstLine = extractFirstLine(item.diagnostic.message)
      const existing = groups.get(key)
      if (existing === undefined) {
        groups.set(key, {
          linter: item.diagnostic.linter,
          category: item.diagnostic.category,
          handlerId: item.handlerId,
          sampleLocation: `${item.diagnostic.filePath}:${item.diagnostic.line}`,
          sampleMessage: item.diagnostic.message,
          distinctFirstLines: new Set([firstLine]),
          count: 1,
        })
      } else {
        existing.count += 1
        existing.distinctFirstLines.add(firstLine)
      }
    }
  }

  if (groups.size === 0) {
    return ""
  }

  const ordered = Array.from(groups.values()).sort(
    (a, b) => b.count - a.count || a.handlerId.localeCompare(b.handlerId),
  )

  const usedIds = new Map<string, number>()
  const allocateUniqueId = (baseId: string): string => {
    const count = usedIds.get(baseId) ?? 0
    usedIds.set(baseId, count + 1)
    return count === 0 ? baseId : `${baseId}-${count + 1}`
  }

  const lines: Array<string> = []
  lines.push("## Suggested `splint.config.ts` Handlers (Unmatched Diagnostics)")
  lines.push("")
  lines.push(
    `Found ${ordered.length} unmatched diagnostic pattern(s). Paste into \`defineConfig({ ... })\` in \`splint.config.ts\`:`,
  )
  lines.push("")

  const snippetLines: Array<string> = [
    'import { defineHandler, evidence } from "@zacharytamas/splint"',
    "",
    "handlers: [",
  ]

  for (const [idx, group] of ordered.entries()) {
    const suggestedId = allocateUniqueId(deriveSuggestedHandlerId(group.category, group.handlerId))
    const sampleFirstLine = extractFirstLine(group.sampleMessage)
    const hasVariableMessage = group.category === "plugin" && group.distinctFirstLines.size > 1
    const messageMatcherExpr = hasVariableMessage
      ? buildPluginMessageRegexLiteral(sampleFirstLine)
      : JSON.stringify(extractMatchPhrase(group.sampleMessage))
    const titlePhrase = hasVariableMessage
      ? extractMatchPhrase(normalizePluginMessageForGrouping(sampleFirstLine))
      : extractMatchPhrase(group.sampleMessage)
    const matchExpr =
      group.category === "plugin"
        ? `{ linter: ${JSON.stringify(group.linter)}, category: "plugin", message: ${messageMatcherExpr} }`
        : JSON.stringify(group.category)

    snippetLines.push(
      `  // ${group.count} diagnostic(s) — e.g. ${group.sampleLocation} (${group.linter} / ${group.category})`,
    )
    snippetLines.push("  defineHandler({")
    snippetLines.push(`    id: ${JSON.stringify(suggestedId)},`)
    snippetLines.push(`    match: ${matchExpr},`)
    snippetLines.push("    weight: 2,")
    snippetLines.push("    plan: () => ({")
    snippetLines.push(`      title: ${JSON.stringify(titlePhrase)},`)
    snippetLines.push(
      '      intent: "Explain why this rule matters and what boundary invariant it enforces.",',
    )
    snippetLines.push("      evidence: [")
    snippetLines.push("        evidence.enclosingSymbol(),")
    snippetLines.push("        evidence.callers({ includeTests: false }),")
    snippetLines.push("      ],")
    snippetLines.push("    }),")
    snippetLines.push("  }),")
    if (idx < ordered.length - 1) {
      snippetLines.push("")
    }
  }

  snippetLines.push("]")
  lines.push(...renderFencedCode(snippetLines.join("\n"), "ts"))
  return lines.join("\n")
}

const renderUnresolvedWarnings = (report: SplintReport): ReadonlyArray<string> =>
  report.sharedEvidence.unresolvedReferences.map(
    (ref) => `Warning [UnresolvedEvidence]: ${ref.refKey} — ${ref.reason}`,
  )

const renderJson = (report: SplintReport, limit?: number): string =>
  encodeReportJson(sliceReport(report, limit))

const renderClaudeHook = (
  report: SplintReport,
  limit?: number,
  options?: {
    readonly scopedToChanges?: boolean | undefined
    readonly failOnWarnings?: boolean | undefined
    readonly maxChars?: number | undefined
  },
): string => {
  const blockingCount = countBlockingDiagnostics(report, options?.failOnWarnings === true)
  if (blockingCount === 0) {
    return ""
  }
  const markdown = renderAgentMarkdown(report, limit, { maxChars: options?.maxChars })
  const scopeText = options?.scopedToChanges ? " in your changes" : ""
  const phrasing = formatLinterPhrasing(report.linters)
  return encodeClaudeHookBlock({
    decision: "block",
    reason: `Splint found ${blockingCount} blocking lint diagnostic(s)${scopeText}. Fix the underlying type boundaries before finishing (do not evade rules with out-parameters, generic \`<T>(x: T): T\` cast wrappers, or ${phrasing.ignoreDirective}; propose a scoped exemption if a low-level boundary is genuinely untyped):\n\n${markdown}`,
  })
}

const renderClaudeHookNotice = (message: string): string =>
  encodeClaudeHookNotice({ systemMessage: message })

export class ReportFormatter extends Context.Service<
  ReportFormatter,
  {
    readonly formatLeaderboard: (
      report: SplintReport,
      limit?: number,
      options?: { readonly color?: boolean | undefined },
    ) => string
    readonly formatAgentMarkdown: (
      report: SplintReport,
      limit?: number,
      options?: { readonly maxChars?: number | undefined },
    ) => string
    readonly formatJson: (report: SplintReport, limit?: number) => string
    readonly formatUnmatchedScaffolding: (report: SplintReport) => string
    readonly formatUnresolvedWarnings: (report: SplintReport) => ReadonlyArray<string>
    readonly formatClaudeHook: (
      report: SplintReport,
      limit?: number,
      options?: {
        readonly scopedToChanges?: boolean | undefined
        readonly failOnWarnings?: boolean | undefined
        readonly maxChars?: number | undefined
      },
    ) => string
    readonly formatClaudeHookNotice: (message: string) => string
  }
>()("splint/services/ReportFormatter") {
  static readonly layer: Layer.Layer<ReportFormatter> = Layer.succeed(
    ReportFormatter,
    ReportFormatter.of({
      formatLeaderboard: renderLeaderboard,
      formatAgentMarkdown: renderAgentMarkdown,
      formatJson: renderJson,
      formatUnmatchedScaffolding: renderUnmatchedScaffolding,
      formatUnresolvedWarnings: renderUnresolvedWarnings,
      formatClaudeHook: renderClaudeHook,
      formatClaudeHookNotice: renderClaudeHookNotice,
    }),
  )
}
