import fs from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"

const PASCAL_SCHEMA_NAME_PATTERN = /^[A-Z][A-Za-z0-9]*(?:Schema|Codec|Decoder|Contract|Dto)$/
const TEST_FILE_PATTERN =
  /(?:^|\/)(?:__tests__|tests?|spec)(?:\/|$)|\.(?:test|spec)\.[cm]?[jt]sx?$/i
const PROXIMITY_ORDER = new Map([
  ["caller-type", 0],
  ["same-file", 1],
  ["imported", 2],
  ["sibling", 3],
  ["repo", 4],
])
const PASSIVE_TYPE_KINDS = new Set(["interface", "type_alias"])
const MEMBER_NAME_IGNORE = new Set([
  "export",
  "readonly",
  "public",
  "private",
  "protected",
  "type",
  "interface",
  "class",
  "function",
  "const",
  "let",
  "var",
  "return",
  "if",
  "else",
  "for",
  "while",
  "switch",
  "case",
  "default",
  "extends",
  "implements",
  "import",
  "from",
])
const MAX_CALLER_SNIPPETS = 6

function stripExtension(filePath) {
  return filePath.replace(/\.(?:[cm]?tsx?|[cm]?jsx?)$/, "")
}

function dirnamePosix(filePath) {
  const idx = filePath.lastIndexOf("/")
  return idx === -1 ? "" : filePath.slice(0, idx)
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function tokenizeIdentifier(input) {
  const parts = input
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 3)
  return new Set(parts)
}

function isSchemaOrTypeNode(node) {
  if (node.kind === "interface" || node.kind === "type_alias") {
    return true
  }
  if (node.kind !== "constant" && node.kind !== "variable") {
    return false
  }
  const sig = node.signature ?? ""
  if (sig.includes("Schema.")) {
    return true
  }
  return PASCAL_SCHEMA_NAME_PATTERN.test(node.name)
}

function createFileLineReader(targetDir) {
  const cache = new Map()
  return (relPath) => {
    if (cache.has(relPath)) {
      return cache.get(relPath)
    }
    try {
      const absPath = path.join(targetDir, relPath)
      const lines = fs.readFileSync(absPath, "utf8").split(/\r?\n/)
      cache.set(relPath, lines)
      return lines
    } catch {
      cache.set(relPath, null)
      return null
    }
  }
}

function extractMemberNameFromLine(lineText) {
  if (!lineText) {
    return null
  }
  const trimmed = lineText.trim()
  if (trimmed.length === 0 || trimmed.startsWith("//") || trimmed.startsWith("*")) {
    return null
  }
  const match =
    /^(?:readonly\s+|public\s+|private\s+|protected\s+|static\s+)*([A-Za-z_$][A-Za-z0-9_$]*)\s*\??\s*(?::|\()/.exec(
      trimmed,
    )
  if (!match) {
    return null
  }
  const candidate = match[1]
  if (!candidate || MEMBER_NAME_IGNORE.has(candidate)) {
    return null
  }
  return candidate
}

function findEnclosingSymbol(nodesInFile, line, fileLines) {
  let best = null
  let bestSpan = Number.POSITIVE_INFINITY

  for (const node of nodesInFile) {
    if (node.kind === "import" || node.kind === "file" || node.kind === "property") {
      continue
    }
    if (node.startLine <= line && line <= node.endLine) {
      const span = node.endLine - node.startLine
      const prefersFunction =
        best !== null &&
        span === bestSpan &&
        (node.kind === "function" || node.kind === "method") &&
        best.kind !== "function" &&
        best.kind !== "method"

      if (span < bestSpan || prefersFunction) {
        best = node
        bestSpan = span
      }
    }
  }

  if (best === null) {
    return null
  }

  const startLineText = fileLines !== null ? (fileLines[best.startLine - 1] ?? "") : ""
  const isExported = best.isExported === true || /^\s*export\b/.test(startLineText)

  let memberName = null
  if (PASSIVE_TYPE_KINDS.has(best.kind) && fileLines !== null) {
    const diagLineText = fileLines[line - 1] ?? ""
    const extracted = extractMemberNameFromLine(diagLineText)
    if (extracted !== null && extracted !== best.name) {
      memberName = extracted
    }
  }

  return {
    id: best.id,
    name: best.name,
    qualifiedName: best.qualifiedName,
    kind: best.kind,
    filePath: best.filePath,
    startLine: best.startLine,
    endLine: best.endLine,
    signature: best.signature ?? null,
    isExported,
    memberName,
  }
}

function resolveImportedPaths(filePath, importNodes, knownFileStems) {
  const imported = new Set()
  const baseDir = dirnamePosix(filePath)
  const knownStemsList = Array.from(knownFileStems.entries())

  for (const imp of importNodes) {
    if (imp.filePath !== filePath) {
      continue
    }
    const spec = imp.name
    if (spec.startsWith(".")) {
      const segments = (baseDir.length > 0 ? `${baseDir}/${spec}` : spec).split("/")
      const normalized = []
      for (const seg of segments) {
        if (seg === "" || seg === ".") {
          continue
        }
        if (seg === "..") {
          normalized.pop()
        } else {
          normalized.push(seg)
        }
      }
      const stem = stripExtension(normalized.join("/"))
      const match = knownFileStems.get(stem) ?? knownFileStems.get(`${stem}/index`)
      if (match !== undefined) {
        imported.add(match)
      }
      continue
    }

    // Handle subpath imports like `#runtime/execution/tools.ts`
    if (spec.startsWith("#") && spec.includes("/")) {
      const afterAlias = stripExtension(spec.slice(spec.indexOf("/") + 1))
      if (afterAlias.length > 0) {
        const suffix = `/${afterAlias}`
        for (const [stem, trackedPath] of knownStemsList) {
          if (stem === afterAlias || stem.endsWith(suffix)) {
            imported.add(trackedPath)
          }
        }
      }
    }
  }

  return imported
}

function rankNearbySchemas(
  filePath,
  enclosingSymbol,
  importedFiles,
  schemaNodes,
  callerTypeCounts,
  allowedScopes,
  limit,
) {
  const fileDir = dirnamePosix(filePath)
  const scopeSet = new Set(
    allowedScopes && allowedScopes.length > 0
      ? allowedScopes
      : ["caller-type", "same-file", "imported"],
  )
  const focalTokens = new Set([
    ...tokenizeIdentifier(filePath),
    ...(enclosingSymbol !== null ? tokenizeIdentifier(enclosingSymbol.name) : []),
    ...(enclosingSymbol?.memberName ? tokenizeIdentifier(enclosingSymbol.memberName) : []),
  ])

  const ranked = []
  const seenIds = new Set()

  for (const node of schemaNodes) {
    if (enclosingSymbol !== null && node.id === enclosingSymbol.id) {
      continue
    }
    if (seenIds.has(node.id)) {
      continue
    }

    const callerRefCount = callerTypeCounts.get(node.id) ?? 0
    const nodeDir = dirnamePosix(node.filePath)
    const nodeTokens = tokenizeIdentifier(node.name)
    let overlap = 0
    for (const tok of nodeTokens) {
      if (focalTokens.has(tok)) {
        overlap += 1
      }
    }

    let proximity = null
    if (callerRefCount > 0 && scopeSet.has("caller-type")) {
      proximity = "caller-type"
    } else if (node.filePath === filePath) {
      proximity = "same-file"
    } else if (importedFiles.has(node.filePath)) {
      proximity = "imported"
    } else if (nodeDir === fileDir && overlap > 0) {
      proximity = "sibling"
    } else if (overlap > 0) {
      proximity = "repo"
    }

    if (proximity === null || !scopeSet.has(proximity)) {
      continue
    }

    seenIds.add(node.id)
    ranked.push({
      candidate: {
        name: node.name,
        kind: node.kind,
        filePath: node.filePath,
        startLine: node.startLine,
        signature: node.signature ?? null,
        proximity,
      },
      callerRefCount,
      overlap,
    })
  }

  ranked.sort((a, b) => {
    const proxA = PROXIMITY_ORDER.get(a.candidate.proximity) ?? 99
    const proxB = PROXIMITY_ORDER.get(b.candidate.proximity) ?? 99
    if (proxA !== proxB) {
      return proxA - proxB
    }
    if (a.callerRefCount !== b.callerRefCount) {
      return b.callerRefCount - a.callerRefCount
    }
    if (a.overlap !== b.overlap) {
      return b.overlap - a.overlap
    }
    return a.candidate.name.localeCompare(b.candidate.name)
  })

  return ranked.slice(0, limit ?? 6).map((item) => item.candidate)
}

function callerUsesMember(row, memberName, readFileLines) {
  const lines = readFileLines(row.node.filePath)
  if (lines === null) {
    return true
  }
  const start = Math.max(1, row.node.startLine)
  const end = Math.min(lines.length, Math.min(row.node.endLine, start + 120))
  const escaped = escapeRegExp(memberName)
  const accessPattern = new RegExp(
    `(?:\\.${escaped}\\b|\\b${escaped}\\s*:|\\{\\s*[^}]*\\b${escaped}\\b)`,
  )
  for (let i = start; i <= end; i += 1) {
    const lineText = lines[i - 1] ?? ""
    if (accessPattern.test(lineText)) {
      return true
    }
  }
  return false
}

function readCallerSnippet(relPath, targetLine, readFileLines) {
  const lines = readFileLines(relPath)
  if (lines === null || targetLine < 1 || targetLine > lines.length) {
    return null
  }
  const from = Math.max(1, targetLine - 1)
  const to = Math.min(lines.length, targetLine + 2)
  const width = String(to).length
  const out = []
  for (let i = from; i <= to; i += 1) {
    const marker = i === targetLine ? ">" : " "
    out.push(`${marker} ${String(i).padStart(width, " ")} | ${lines[i - 1] ?? ""}`)
  }
  return out.join("\n")
}

function mapCallerRows(rows, targetFilePath, memberName, wantSnippets, limit, readFileLines) {
  const prodCrossFile = []
  const prodSameFile = []
  const tests = []

  for (const row of rows) {
    const rels = Array.from(new Set(row.edges.map((e) => e.kind)))
    const relationships = rels.length > 0 ? rels : ["calls"]
    if (row.node.kind === "file" && relationships.every((rel) => rel === "imports")) {
      continue
    }
    if (memberName !== null && !callerUsesMember(row, memberName, readFileLines)) {
      continue
    }

    const callLines = Array.from(
      new Set(row.edges.map((e) => e.line).filter((line) => Number.isInteger(line))),
    ).sort((a, b) => a - b)

    const mapped = {
      nodeId: row.node.id,
      symbolName: row.node.name,
      kind: row.node.kind,
      filePath: row.node.filePath,
      startLine: row.node.startLine,
      callLines,
      relationships,
      snippet: null,
    }
    if (TEST_FILE_PATTERN.test(row.node.filePath)) {
      tests.push(mapped)
    } else if (row.node.filePath !== targetFilePath) {
      prodCrossFile.push(mapped)
    } else {
      prodSameFile.push(mapped)
    }
  }

  const sortByLoc = (a, b) =>
    a.filePath.localeCompare(b.filePath) ||
    a.startLine - b.startLine ||
    a.symbolName.localeCompare(b.symbolName)

  prodCrossFile.sort(sortByLoc)
  prodSameFile.sort(sortByLoc)
  tests.sort(sortByLoc)

  const allProd = [...prodCrossFile, ...prodSameFile]
  const hasLimit = limit !== undefined && limit > 0
  const limitedProd = hasLimit ? allProd.slice(0, limit) : allProd
  const limitedTests = hasLimit ? tests.slice(0, limit) : tests

  if (wantSnippets) {
    const snippetCount = Math.min(MAX_CALLER_SNIPPETS, limitedProd.length)
    for (let i = 0; i < snippetCount; i += 1) {
      const caller = limitedProd[i]
      const focusLine = caller.callLines[0] ?? caller.startLine
      caller.snippet = readCallerSnippet(caller.filePath, focusLine, readFileLines)
    }
  }

  const stripInternal = ({ nodeId: _nodeId, ...rest }) => rest

  return {
    callers: [...limitedProd.map(stripInternal), ...limitedTests.map(stripInternal)],
    topProdCallerNodeIds: allProd.slice(0, 6).map((c) => c.nodeId),
    totalProdCallers: allProd.length,
    totalCrossFileCallers: prodCrossFile.length,
    totalSameFileCallers: prodSameFile.length,
    totalTestCallers: tests.length,
  }
}

function mapCalleeRows(rows, limit, includeSignatures, scopeToLine) {
  const out = []
  for (const row of rows) {
    const rels = Array.from(new Set(row.edges.map((e) => e.kind)))
    const relationships = rels.length > 0 ? rels : ["calls"]
    const callLines = Array.from(
      new Set(row.edges.map((e) => e.line).filter((line) => Number.isInteger(line))),
    ).sort((a, b) => a - b)

    if (scopeToLine !== null) {
      const touchesLine = callLines.some((line) => Math.abs(line - scopeToLine) <= 1)
      if (!touchesLine) {
        continue
      }
    }

    out.push({
      symbolName: row.node.name,
      kind: row.node.kind,
      filePath: row.node.filePath,
      startLine: row.node.startLine,
      callLines,
      relationships,
      signature: includeSignatures === false ? null : (row.node.signature ?? null),
    })
  }
  return limit !== undefined && limit > 0 ? out.slice(0, limit) : out
}

function readSnippetLines(absPath, startLine, maxLines) {
  try {
    const raw = fs.readFileSync(absPath, "utf8")
    const lines = raw.split(/\r?\n/)
    const from = Math.max(1, startLine)
    const to = Math.min(lines.length, from + maxLines - 1)
    const width = String(to).length
    const out = []
    for (let i = from; i <= to; i += 1) {
      out.push(`${String(i).padStart(width, " ")} | ${lines[i - 1] ?? ""}`)
    }
    return out.join("\n")
  } catch {
    return null
  }
}

async function resolveSymbolRef(cg, targetDir, ref) {
  const fileNodes = cg.getNodesInFile(ref.filePath)
  let match = fileNodes.find((n) => n.name === ref.symbolName && n.kind !== "import")
  if (!match) {
    const byName = cg.getNodesByName(ref.symbolName)
    match = byName.find(
      (n) => n.filePath === ref.filePath || n.filePath.endsWith(`/${ref.filePath}`),
    )
  }
  if (!match) {
    return null
  }
  const source =
    (await cg.getCode(match.id)) ??
    readSnippetLines(
      path.join(targetDir, match.filePath),
      match.startLine,
      Math.min(30, match.endLine - match.startLine + 1),
    )
  return {
    refKey: ref.refKey,
    filePath: match.filePath,
    symbolName: match.name,
    kind: match.kind,
    startLine: match.startLine,
    endLine: match.endLine,
    signature: match.signature ?? null,
    docstring: match.docstring ?? null,
    source:
      source !== null && source.length > 2000
        ? `${source.slice(0, 2000)}\n// ...truncated`
        : source,
  }
}

function resolveModuleExportsRef(cg, ref) {
  const fileNodes = cg.getNodesInFile(ref.filePath)
  const exportsList = []
  const seen = new Set()
  for (const node of fileNodes) {
    if (node.kind === "file" || node.kind === "import" || node.kind === "property") {
      continue
    }
    if (node.isExported || node.kind === "export") {
      const key = `${node.name}:${node.startLine}`
      if (!seen.has(key)) {
        seen.add(key)
        exportsList.push({
          name: node.name,
          kind: node.kind,
          startLine: node.startLine,
          signature: node.signature ?? null,
        })
      }
    }
  }
  exportsList.sort((a, b) => a.startLine - b.startLine)
  return {
    refKey: ref.refKey,
    filePath: ref.filePath,
    exports: exportsList.slice(0, 40),
  }
}

function resolveExampleImportersRef(targetDir, ref, allImports) {
  const matches = []
  for (const imp of allImports) {
    const sig = imp.signature ?? ""
    if (
      imp.name === ref.specifier ||
      sig.includes(`"${ref.specifier}"`) ||
      sig.includes(`'${ref.specifier}'`)
    ) {
      matches.push(imp)
    }
  }
  matches.sort((a, b) => {
    const aTest = TEST_FILE_PATTERN.test(a.filePath) ? 1 : 0
    const bTest = TEST_FILE_PATTERN.test(b.filePath) ? 1 : 0
    if (aTest !== bTest) {
      return aTest - bTest
    }
    return a.filePath.localeCompare(b.filePath)
  })

  const limit = ref.limit ?? 2
  const seenFiles = new Set()
  const examples = []
  for (const imp of matches) {
    if (seenFiles.has(imp.filePath)) {
      continue
    }
    seenFiles.add(imp.filePath)
    examples.push({
      filePath: imp.filePath,
      importLine: imp.startLine,
      importStatement: imp.signature ?? `import ... from "${imp.name}"`,
      snippet: readSnippetLines(path.join(targetDir, imp.filePath), imp.startLine, 12),
    })
    if (examples.length >= limit) {
      break
    }
  }

  return {
    refKey: ref.refKey,
    specifier: ref.specifier,
    examples,
  }
}

async function main() {
  const sdkEntryPath = process.argv[2]
  const requestPath = process.argv[3]
  if (!sdkEntryPath || !requestPath) {
    process.stderr.write("Usage: hydrate-worker.mjs <sdkEntryPath> <requestJsonPath>\n")
    process.exit(2)
  }

  const request = JSON.parse(fs.readFileSync(requestPath, "utf8"))
  const {
    targetDir,
    mode,
    locationPlans = [],
    symbolRefs = [],
    moduleExportRefs = [],
    exampleImporterRefs = [],
  } = request

  const require = createRequire(import.meta.url)
  const sdk = require(sdkEntryPath)
  const { CodeGraph, setLogger, silentLogger } = sdk
  if (setLogger && silentLogger) {
    setLogger(silentLogger)
  }

  let cg = null
  try {
    let action = "already-fresh"
    if (mode === "ensureIndexed" || mode === "ensureAndHydrate") {
      if (!CodeGraph.isInitialized(targetDir)) {
        cg = await CodeGraph.init(targetDir, { index: true })
        const cgIgnorePath = path.join(targetDir, ".codegraph", ".gitignore")
        fs.writeFileSync(cgIgnorePath, "*\n")
        action = "initialized"
      } else {
        cg = await CodeGraph.open(targetDir, { sync: false })
        const state = cg.getIndexState()
        if (state !== "complete") {
          await cg.indexAll()
          action = "reindexed"
        } else {
          const changed = cg.getChangedFiles()
          if (changed.added.length + changed.modified.length + changed.removed.length > 0) {
            await cg.sync()
            action = "synced"
          }
        }
      }
    } else {
      cg = await CodeGraph.open(targetDir, { sync: false, readOnly: true })
    }

    const stats = cg.getStats()
    const indexSummary = {
      action,
      fileCount: stats.fileCount ?? 0,
      nodeCount: stats.nodeCount ?? 0,
      edgeCount: stats.edgeCount ?? 0,
    }

    const contexts = []
    const symbols = []
    const moduleExports = []
    const exampleImporters = []
    const readFileLines = createFileLineReader(targetDir)

    if (mode !== "ensureIndexed") {
      if (locationPlans.length > 0) {
        const diagnosticFileSet = new Set(locationPlans.map((p) => p.filePath))
        const diagnosticFiles = Array.from(diagnosticFileSet)
        const diagFileNodes = cg.getNodesInFiles(diagnosticFiles)

        const nodesByFile = new Map()
        const importNodes = []
        for (const node of diagFileNodes) {
          const existing = nodesByFile.get(node.filePath)
          if (existing !== undefined) {
            existing.push(node)
          } else {
            nodesByFile.set(node.filePath, [node])
          }
          if (node.kind === "import") {
            importNodes.push(node)
          }
        }

        const anyWantsNearbyTypes = locationPlans.some((p) => p.wantNearbyTypes)
        let schemaNodes = []
        const schemaNodeMap = new Map()
        const importedByFile = new Map()

        if (anyWantsNearbyTypes) {
          const allTrackedFiles = cg.getFiles()
          const knownFileStems = new Map()
          const diagnosticDirs = new Set(diagnosticFiles.map((filePath) => dirnamePosix(filePath)))
          const siblingFiles = new Set()

          for (const fileRec of allTrackedFiles) {
            knownFileStems.set(stripExtension(fileRec.path), fileRec.path)
            if (diagnosticDirs.has(dirnamePosix(fileRec.path))) {
              siblingFiles.add(fileRec.path)
            }
          }

          const allRelevantSchemaFiles = new Set([...diagnosticFiles, ...siblingFiles])
          for (const filePath of diagnosticFiles) {
            const imported = resolveImportedPaths(filePath, importNodes, knownFileStems)
            importedByFile.set(filePath, imported)
            for (const impFile of imported) {
              allRelevantSchemaFiles.add(impFile)
            }
          }

          for (const node of cg.getNodesByKind("interface")) {
            schemaNodeMap.set(node.id, node)
          }
          for (const node of cg.getNodesByKind("type_alias")) {
            schemaNodeMap.set(node.id, node)
          }
          for (const node of cg.getNodesInFiles(Array.from(allRelevantSchemaFiles))) {
            if (isSchemaOrTypeNode(node)) {
              schemaNodeMap.set(node.id, node)
            }
          }
          schemaNodes = Array.from(schemaNodeMap.values())
        }

        const callersCache = new Map()
        const calleesCache = new Map()

        const getCachedCallees = (nodeId) => {
          if (!calleesCache.has(nodeId)) {
            calleesCache.set(nodeId, cg.getCallSites(nodeId, "callees"))
          }
          return calleesCache.get(nodeId)
        }

        for (const plan of locationPlans) {
          const fileNodes = nodesByFile.get(plan.filePath) ?? []
          const fileLines = readFileLines(plan.filePath)
          const enclosingSymbol = findEnclosingSymbol(fileNodes, plan.line, fileLines)

          let callers = []
          let topProdCallerNodeIds = []
          let totalProdCallers = 0
          let totalCrossFileCallers = 0
          let totalSameFileCallers = 0
          let totalTestCallers = 0
          if (plan.wantCallers && enclosingSymbol !== null) {
            if (!callersCache.has(enclosingSymbol.id)) {
              callersCache.set(enclosingSymbol.id, cg.getCallSites(enclosingSymbol.id, "callers"))
            }
            const mappedCallers = mapCallerRows(
              callersCache.get(enclosingSymbol.id),
              plan.filePath,
              enclosingSymbol.memberName,
              plan.wantCallerSnippets !== false,
              plan.callerLimit,
              readFileLines,
            )
            callers = mappedCallers.callers
            topProdCallerNodeIds = mappedCallers.topProdCallerNodeIds
            totalProdCallers = mappedCallers.totalProdCallers
            totalCrossFileCallers = mappedCallers.totalCrossFileCallers
            totalSameFileCallers = mappedCallers.totalSameFileCallers
            totalTestCallers = mappedCallers.totalTestCallers
          }

          let callees = []
          if (plan.wantCallees && enclosingSymbol !== null) {
            const scopeToLine = PASSIVE_TYPE_KINDS.has(enclosingSymbol.kind) ? plan.line : null
            callees = mapCalleeRows(
              getCachedCallees(enclosingSymbol.id),
              plan.calleeLimit,
              plan.wantCalleeSignatures,
              scopeToLine,
            )
          }

          let nearbyTypes = []
          if (plan.wantNearbyTypes) {
            const callerTypeCounts = new Map()
            for (const callerNodeId of topProdCallerNodeIds) {
              const callerCallees = getCachedCallees(callerNodeId)
              const seenInCaller = new Set()
              for (const row of callerCallees) {
                const target = row.node
                if (!isSchemaOrTypeNode(target) || seenInCaller.has(target.id)) {
                  continue
                }
                seenInCaller.add(target.id)
                if (!schemaNodeMap.has(target.id)) {
                  schemaNodeMap.set(target.id, target)
                  schemaNodes.push(target)
                }
                callerTypeCounts.set(target.id, (callerTypeCounts.get(target.id) ?? 0) + 1)
              }
            }

            const importedFiles = importedByFile.get(plan.filePath) ?? new Set()
            nearbyTypes = rankNearbySchemas(
              plan.filePath,
              enclosingSymbol,
              importedFiles,
              schemaNodes,
              callerTypeCounts,
              plan.nearbyTypeScopes,
              plan.nearbyTypeLimit,
            )
          }

          contexts.push({
            key: plan.key,
            context: {
              enclosingSymbol,
              callers,
              totalProdCallers,
              totalCrossFileCallers,
              totalSameFileCallers,
              totalTestCallers,
              callees,
              nearbyTypes,
            },
          })
        }
      }

      for (const ref of symbolRefs) {
        const resolved = await resolveSymbolRef(cg, targetDir, ref)
        if (resolved !== null) {
          symbols.push(resolved)
        }
      }

      for (const ref of moduleExportRefs) {
        moduleExports.push(resolveModuleExportsRef(cg, ref))
      }

      if (exampleImporterRefs.length > 0) {
        const allImports = cg.getNodesByKind("import")
        for (const ref of exampleImporterRefs) {
          exampleImporters.push(resolveExampleImportersRef(targetDir, ref, allImports))
        }
      }
    }

    process.stdout.write(
      JSON.stringify({
        indexSummary,
        contexts,
        sharedEvidence: {
          symbols,
          moduleExports,
          exampleImporters,
        },
      }),
    )
  } finally {
    if (cg !== null) {
      cg.close()
    }
  }
}

main().catch((err) => {
  process.stderr.write(`${err?.stack ?? String(err)}\n`)
  process.exit(1)
})
