import { Effect, FileSystem, Path } from "effect"
import { filterDiagnosticsByConfig, loadSlopGraphConfig, parseExcludePatterns } from "./config.js"
import {
  type BiomeError,
  type CodeGraphError,
  type ConfigError,
  DiagnosticLocation,
  HydratedDiagnostic,
  IndexSummary,
  locationKey,
  type SlopReport,
  SymbolContext,
} from "./domain.js"
import { classifyDiagnostic } from "./rulesCatalog.js"
import { buildSlopReport, extractLineSnippet } from "./scoring.js"
import { BiomeService } from "./services/BiomeService.js"
import { CodeGraphService } from "./services/CodeGraphService.js"

export interface AnalyzeOptions {
  readonly configPath?: string | undefined
  readonly includeTestCallers?: boolean | undefined
  readonly exclude?: ReadonlyArray<string> | undefined
}

const emptyContext = new SymbolContext({
  enclosingSymbol: null,
  callers: [],
  callees: [],
  nearbySchemas: [],
})

export const analyzeRepository = Effect.fn("slop-graph.analyzeRepository")(function* (
  targetDir: string,
  options?: AnalyzeOptions,
): Effect.fn.Return<
  SlopReport,
  BiomeError | CodeGraphError | ConfigError,
  BiomeService | CodeGraphService | FileSystem.FileSystem | Path.Path
> {
  const biome = yield* BiomeService
  const codeGraph = yield* CodeGraphService
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  const resolvedTarget = path.resolve(targetDir)
  const fileConfig = yield* loadSlopGraphConfig(resolvedTarget)
  const cliExcludes = parseExcludePatterns(options?.exclude ?? [])
  const mergedConfig = {
    exclude: [...fileConfig.exclude, ...cliExcludes],
    exemptions: fileConfig.exemptions,
  }

  const rawDiagnostics = yield* biome.check(resolvedTarget, options)
  const {
    kept: diagnostics,
    excludedCount,
    exemptedCount,
  } = filterDiagnosticsByConfig(rawDiagnostics, mergedConfig)

  if (diagnostics.length === 0) {
    return buildSlopReport({
      targetDir,
      indexSummary: new IndexSummary({
        action: "skipped",
        fileCount: 0,
        nodeCount: 0,
        edgeCount: 0,
      }),
      hydratedDiagnostics: [],
      excludedDiagnostics: excludedCount,
      exemptedDiagnostics: exemptedCount,
    })
  }

  const locations = diagnostics.map(
    (diag) =>
      new DiagnosticLocation({
        filePath: diag.filePath,
        line: diag.line,
      }),
  )

  const uniqueAbsolutePaths = Array.from(new Set(diagnostics.map((d) => d.absolutePath)))

  const [{ indexSummary, contexts: contextsByLoc }, fileEntries] = yield* Effect.all(
    [
      codeGraph.ensureIndexedAndHydrate(resolvedTarget, locations),
      Effect.forEach(
        uniqueAbsolutePaths,
        (absPath) =>
          fs.readFileString(absPath).pipe(
            Effect.map((content) => [absPath, content] as const),
            Effect.orElseSucceed(() => [absPath, null] as const),
          ),
        { concurrency: 8 },
      ),
    ],
    { concurrency: 2 },
  )

  const fileContents = new Map<string, string | null>(fileEntries)

  const symbolLinesByGroup = new Map<
    string,
    {
      readonly absolutePath: string
      startLine: number
      endLine: number
      readonly flaggedLines: Set<number>
    }
  >()

  const hydratedDiagnostics = diagnostics.map((diagnostic) => {
    const context =
      contextsByLoc.get(locationKey(diagnostic.filePath, diagnostic.line)) ?? emptyContext
    const symbol = context.enclosingSymbol
    const symbolName = symbol?.name ?? "<module>"
    const startLine = symbol?.startLine ?? diagnostic.line
    const endLine = symbol?.endLine ?? diagnostic.endLine
    const groupKey = `${diagnostic.filePath}::${symbolName}::${startLine}`

    const existing = symbolLinesByGroup.get(groupKey)
    if (existing === undefined) {
      symbolLinesByGroup.set(groupKey, {
        absolutePath: diagnostic.absolutePath,
        startLine,
        endLine,
        flaggedLines: new Set([diagnostic.line]),
      })
    } else {
      existing.startLine = Math.min(existing.startLine, startLine)
      existing.endLine = Math.max(existing.endLine, endLine)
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

    const ruleMeta = classifyDiagnostic(diagnostic.category, diagnostic.message)
    const remediationHint =
      ruleMeta?.remediationHint ??
      "Tighten the type contract at the boundary and align callers with the domain schema."

    return new HydratedDiagnostic({
      diagnostic,
      context,
      sourceSnippet: snippet,
      remediationHint,
    })
  })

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

  return buildSlopReport({
    targetDir,
    indexSummary,
    hydratedDiagnostics,
    symbolSnippets,
    includeTestCallers: options?.includeTestCallers,
    excludedDiagnostics: excludedCount,
    exemptedDiagnostics: exemptedCount,
  })
})
