import fs from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"

const TEST_FILE_PATTERN =
  /(?:^|\/)(?:__tests__|tests?|spec)(?:\/|$)|\.(?:test|spec)\.[cm]?[jt]sx?$/i
const PASCAL_SCHEMA_NAME_PATTERN = /^[A-Z][A-Za-z0-9]*(?:Schema|Codec|Decoder|Contract|Dto)$/
const MAX_CALLER_TYPE_SOURCES = 6
const MAX_UNLINKED_FETCH = 25
const MIN_UNLINKED_NAME_LENGTH = 4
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
const UNLINKED_NAME_STOP_SET = new Set([
  "get",
  "set",
  "has",
  "add",
  "map",
  "run",
  "keys",
  "values",
  "entries",
  "forEach",
  "filter",
  "reduce",
  "slice",
  "split",
  "join",
  "push",
  "pop",
  "shift",
  "sort",
  "find",
  "some",
  "every",
  "includes",
  "indexOf",
  "replace",
  "match",
  "test",
  "exec",
  "trim",
  "toString",
  "valueOf",
  "toJSON",
  "then",
  "catch",
  "finally",
  "apply",
  "call",
  "bind",
  "next",
  "close",
  "open",
  "read",
  "write",
  "send",
  "emit",
  "once",
])

const MAX_IMPORT_STATEMENT_LENGTH = 160

function toRawNode(node, includeDocstring = false) {
  const raw = {
    id: node.id,
    name: node.name,
    qualifiedName: node.qualifiedName,
    kind: node.kind,
    filePath: node.filePath,
    startLine: node.startLine,
    endLine: node.endLine,
    signature: node.signature ?? null,
    isExported: node.isExported === true,
  }
  if (includeDocstring) {
    raw.docstring = node.docstring ?? null
  }
  return raw
}

function toRawCallSiteRow(row, includeDocstring = false) {
  return {
    node: toRawNode(row.node, includeDocstring),
    edges: row.edges.map((e) => ({
      kind: e.kind,
      line: Number.isInteger(e.line) ? e.line : null,
      column: Number.isInteger(e.column) ? e.column : null,
      refName: e.metadata?.refName != null ? String(e.metadata.refName) : null,
      provenance: e.provenance ?? null,
      resolvedBy: e.metadata?.resolvedBy ?? null,
      confidence: Number.isFinite(e.metadata?.confidence) ? e.metadata.confidence : null,
    })),
  }
}

function formatImportStatementText(raw) {
  if (!raw) {
    return null
  }
  const collapsed = raw.replace(/\s+/g, " ").trim()
  if (collapsed.length === 0) {
    return null
  }
  return collapsed.length > MAX_IMPORT_STATEMENT_LENGTH
    ? `${collapsed.slice(0, MAX_IMPORT_STATEMENT_LENGTH - 1)}…`
    : collapsed
}

function stripCommentsPreservingStrings(source) {
  let out = ""
  let i = 0
  let quote = null
  while (i < source.length) {
    const ch = source[i]
    const next = source[i + 1]
    if (quote !== null) {
      out += ch
      if (ch === "\\" && next !== undefined) {
        out += next
        i += 2
        continue
      }
      if (ch === quote) {
        quote = null
      }
      i += 1
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      out += ch
      i += 1
      continue
    }
    if (ch === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") {
        i += 1
      }
      continue
    }
    if (ch === "/" && next === "*") {
      i += 2
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        i += 1
      }
      i += 2
      out += " "
      continue
    }
    out += ch
    i += 1
  }
  return out
}

const INLINE_TYPE_SPECIFIER_RE =
  /^type\s+(?:(?:["'][^"']*["']|[A-Za-z_$][A-Za-z0-9_$]*)\s+as\s+(?:["'][^"']*["']|[A-Za-z_$][A-Za-z0-9_$]*)|(?!as\b)(?:["'][^"']*["']|[A-Za-z_$][A-Za-z0-9_$]*))$/

function isTypeOnlyImportStatement(rawStatement) {
  if (!rawStatement) {
    return false
  }
  const collapsed = stripCommentsPreservingStrings(rawStatement).replace(/\s+/g, " ").trim()
  if (/^(?:import|export)\s+type\b/.test(collapsed)) {
    return true
  }
  const namedMatch = /^(?:import|export)\s*\{([^}]*)\}\s*from\b/.exec(collapsed)
  if (namedMatch !== null) {
    const specifiers = namedMatch[1]
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part.length > 0)
    if (specifiers.length > 0 && specifiers.every((spec) => INLINE_TYPE_SPECIFIER_RE.test(spec))) {
      return true
    }
  }
  return false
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
  const candidate = match?.[1]
  if (!candidate || MEMBER_NAME_IGNORE.has(candidate)) {
    return null
  }
  return candidate
}

function findEnclosingNode(nodesInFile, line) {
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
  return best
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

function describeMissingFile(targetDir, filePath) {
  const absPath = path.join(targetDir, filePath)
  return fs.existsSync(absPath)
    ? `File \`${filePath}\` is not indexed in CodeGraph.`
    : `File \`${filePath}\` does not exist.`
}

async function resolveSymbolRef(cg, targetDir, ref, trackedFileSet) {
  const fileNodes = cg.getNodesInFile(ref.filePath)
  let match = fileNodes.find((n) => n.name === ref.symbolName && n.kind !== "import")
  if (!match) {
    const byName = cg.getNodesByName(ref.symbolName)
    match = byName.find(
      (n) => n.filePath === ref.filePath || n.filePath.endsWith(`/${ref.filePath}`),
    )
  }
  if (!match) {
    let reason
    if (fileNodes.length === 0 && !trackedFileSet.has(ref.filePath)) {
      reason = describeMissingFile(targetDir, ref.filePath)
    } else {
      const available = Array.from(
        new Set(
          fileNodes
            .filter((n) => n.kind !== "import" && n.kind !== "file" && n.kind !== "property")
            .map((n) => n.name)
            .filter((name) => Boolean(name)),
        ),
      )
        .sort()
        .slice(0, 5)
      const hint =
        available.length > 0
          ? ` Available symbols: ${available.map((name) => `\`${name}\``).join(", ")}.`
          : ""
      reason = `Symbol \`${ref.symbolName}\` was not found in \`${ref.filePath}\`.${hint}`
    }
    return {
      resolved: null,
      unresolved: {
        refKey: ref.refKey,
        kind: "symbol",
        reason,
      },
    }
  }
  const source =
    (await cg.getCode(match.id)) ??
    readSnippetLines(
      path.join(targetDir, match.filePath),
      match.startLine,
      Math.min(30, match.endLine - match.startLine + 1),
    )
  return {
    resolved: {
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
    },
    unresolved: null,
  }
}

function resolveModuleExportsRef(cg, targetDir, ref, trackedFileSet) {
  const fileNodes = cg.getNodesInFile(ref.filePath)
  if (fileNodes.length === 0 && !trackedFileSet.has(ref.filePath)) {
    return {
      resolved: null,
      unresolved: {
        refKey: ref.refKey,
        kind: "moduleExports",
        reason: describeMissingFile(targetDir, ref.filePath),
      },
    }
  }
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
    resolved: {
      refKey: ref.refKey,
      filePath: ref.filePath,
      exports: exportsList.slice(0, 40),
    },
    unresolved: null,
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
  const { CodeGraph, detectLanguage, setLogger, silentLogger } = sdk
  let createImportReader = null
  try {
    const modImporters = require(
      path.join(path.dirname(sdkEntryPath), "resolution", "module-importers.js"),
    )
    if (modImporters?.createImportReader) {
      createImportReader = modImporters.createImportReader
    }
  } catch {
    createImportReader = null
  }
  if (setLogger && silentLogger) {
    setLogger(silentLogger)
  }

  let cg = null
  try {
    if (mode === "inspect") {
      if (!CodeGraph.isInitialized(targetDir)) {
        process.stdout.write(
          JSON.stringify({
            initialized: false,
            indexState: null,
            staleFileCount: 0,
            indexSummary: {
              action: "skipped",
              fileCount: 0,
              nodeCount: 0,
              edgeCount: 0,
            },
          }),
        )
        return
      }
      cg = await CodeGraph.open(targetDir, { sync: false, readOnly: true })
      const indexState = cg.getIndexState()
      const stats = cg.getStats()
      const changed = cg.getChangedFiles()
      const staleFileCount = changed.added.length + changed.modified.length + changed.removed.length
      process.stdout.write(
        JSON.stringify({
          initialized: true,
          indexState: indexState ?? null,
          staleFileCount,
          indexSummary: {
            action: "already-fresh",
            fileCount: stats.fileCount ?? 0,
            nodeCount: stats.nodeCount ?? 0,
            edgeCount: stats.edgeCount ?? 0,
          },
        }),
      )
      return
    }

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

    const trackedFiles = []
    const diagnosticFileNodes = []
    const candidateSchemaNodes = []
    const callersBySymbolId = []
    const calleesBySymbolId = []
    const impactBySymbolId = []
    const unlinkedBySymbolName = []
    let circularDependencies = []
    const fileImportersByFile = []
    const symbols = []
    const moduleExports = []
    const exampleImporters = []
    const unresolvedReferences = []

    if (mode !== "ensureIndexed") {
      if (locationPlans.length > 0) {
        const diagnosticFiles = Array.from(new Set(locationPlans.map((p) => p.filePath)))
        const diagNodes = cg.getNodesInFiles(diagnosticFiles)
        const nodesByFile = new Map()
        for (const node of diagNodes) {
          const raw = toRawNode(node)
          const existing = nodesByFile.get(raw.filePath)
          if (existing !== undefined) {
            existing.push(raw)
          } else {
            nodesByFile.set(raw.filePath, [raw])
          }
        }
        for (const [filePath, nodes] of nodesByFile) {
          diagnosticFileNodes.push({ filePath, nodes })
        }

        const anyWantsNearbyTypes = locationPlans.some((p) => p.wantNearbyTypes)
        if (anyWantsNearbyTypes) {
          for (const fileRec of cg.getFiles()) {
            trackedFiles.push(fileRec.path)
          }
          const seenSchemaIds = new Set()
          const addSchemaNode = (node) => {
            if (!seenSchemaIds.has(node.id)) {
              seenSchemaIds.add(node.id)
              candidateSchemaNodes.push(toRawNode(node))
            }
          }
          for (const node of cg.getNodesByKind("interface")) {
            addSchemaNode(node)
          }
          for (const node of cg.getNodesByKind("type_alias")) {
            addSchemaNode(node)
          }
          for (const node of cg.getNodesByKind("class")) {
            addSchemaNode(node)
          }
          for (const node of cg.getNodesByKind("constant")) {
            const sig = node.signature ?? ""
            if (sig.includes("Schema.") || PASCAL_SCHEMA_NAME_PATTERN.test(node.name)) {
              addSchemaNode(node)
            }
          }
        }

        if (locationPlans.some((p) => p.wantImportCycles === true)) {
          circularDependencies = cg.findCircularDependencies()
        }

        const fetchedCallers = new Map()
        const fetchedCallees = new Map()
        const fetchedCalleesHasDocstrings = new Set()
        const fetchedImpact = new Map()
        const fetchedUnlinked = new Map()
        const fileNodesWantingImportCallees = new Set()
        const fileNodesWantingDocstrings = new Set()
        const ensureCallers = (symbolId) => {
          if (!fetchedCallers.has(symbolId)) {
            fetchedCallers.set(
              symbolId,
              cg.getCallSites(symbolId, "callers").map((row) => toRawCallSiteRow(row, false)),
            )
          }
          return fetchedCallers.get(symbolId)
        }
        const ensureCallees = (symbolId, includeDocstring = false) => {
          if (
            !fetchedCallees.has(symbolId) ||
            (includeDocstring && !fetchedCalleesHasDocstrings.has(symbolId))
          ) {
            fetchedCallees.set(
              symbolId,
              cg
                .getCallSites(symbolId, "callees")
                .map((row) => toRawCallSiteRow(row, includeDocstring)),
            )
            if (includeDocstring) {
              fetchedCalleesHasDocstrings.add(symbolId)
            }
          }
          return fetchedCallees.get(symbolId)
        }

        const fileLineCache = new Map()
        const readWorkerFileLine = (relPath, line) => {
          let lines = fileLineCache.get(relPath)
          if (lines === undefined) {
            try {
              const absPath = path.resolve(targetDir, relPath)
              lines = fs.readFileSync(absPath, "utf8").split(/\r?\n/)
            } catch {
              lines = null
            }
            fileLineCache.set(relPath, lines)
          }
          return lines !== null ? lines[line - 1] : undefined
        }

        for (const plan of locationPlans) {
          const fileNodes = nodesByFile.get(plan.filePath) ?? []
          const enclosingNode = findEnclosingNode(fileNodes, plan.line)
          if (enclosingNode === null) {
            if (plan.wantCallees) {
              const fileNode = fileNodes.find((n) => n.kind === "file")
              if (fileNode !== undefined) {
                fileNodesWantingImportCallees.add(fileNode.id)
                if (plan.wantCalleeDocstrings === true) {
                  fileNodesWantingDocstrings.add(fileNode.id)
                }
              }
            }
            continue
          }
          const symId = enclosingNode.id
          const wantsCallerTypes =
            plan.wantNearbyTypes &&
            (!plan.nearbyTypeScopes ||
              plan.nearbyTypeScopes.length === 0 ||
              plan.nearbyTypeScopes.includes("caller-type"))

          if (
            plan.wantCallers &&
            plan.wantTransitiveCallers !== false &&
            !fetchedImpact.has(symId)
          ) {
            const impact = cg.getImpactRadius(symId, 2, { maxNodes: 200, maxEdges: 1000 })
            fetchedImpact.set(symId, {
              nodes: Array.from(impact.nodes.values(), (n) => ({
                id: n.id,
                name: n.name,
                kind: n.kind,
                filePath: n.filePath,
                startLine: n.startLine,
              })),
              edges: impact.edges.map((e) => ({
                source: e.source,
                target: e.target,
                kind: e.kind,
              })),
            })
          }

          let unlinkedLookupName = enclosingNode.name
          if (PASSIVE_TYPE_KINDS.has(enclosingNode.kind)) {
            const extracted = extractMemberNameFromLine(
              readWorkerFileLine(plan.filePath, plan.line),
            )
            unlinkedLookupName =
              extracted !== null && extracted !== enclosingNode.name ? extracted : null
          }
          if (
            plan.wantCallers &&
            unlinkedLookupName !== null &&
            unlinkedLookupName.length >= MIN_UNLINKED_NAME_LENGTH &&
            !UNLINKED_NAME_STOP_SET.has(unlinkedLookupName) &&
            !fetchedUnlinked.has(unlinkedLookupName)
          ) {
            const unlinked = cg.getUnlinkedReferencesNamed(unlinkedLookupName, MAX_UNLINKED_FETCH)
            fetchedUnlinked.set(unlinkedLookupName, {
              symbolName: unlinkedLookupName,
              total: unlinked.total,
              refs:
                unlinked.total > MAX_UNLINKED_FETCH
                  ? []
                  : unlinked.refs
                      .filter((r) => Boolean(r.filePath))
                      .map((r) => ({
                        fromNodeId: r.fromNodeId,
                        referenceName: r.referenceName,
                        referenceKind: r.referenceKind,
                        filePath: r.filePath,
                        line: r.line,
                      })),
            })
          }

          if (plan.wantCallers || wantsCallerTypes) {
            const callerRows = ensureCallers(symId)
            if (wantsCallerTypes) {
              const prodCallers = callerRows.filter(
                (r) =>
                  r.node.id !== symId &&
                  r.node.kind !== "file" &&
                  !TEST_FILE_PATTERN.test(r.node.filePath),
              )
              prodCallers.sort((a, b) => {
                const aCross = a.node.filePath !== plan.filePath ? 0 : 1
                const bCross = b.node.filePath !== plan.filePath ? 0 : 1
                return aCross - bCross || a.node.filePath.localeCompare(b.node.filePath)
              })
              for (const row of prodCallers.slice(0, MAX_CALLER_TYPE_SOURCES)) {
                ensureCallees(row.node.id)
              }
            }
          }

          if (plan.wantCallees) {
            ensureCallees(symId, plan.wantCalleeDocstrings === true)
          }
        }

        if (fileNodesWantingImportCallees.size > 0) {
          const importReader = createImportReader !== null ? createImportReader(targetDir) : null
          const importMappingsCache = new Map()
          const getImportMappings = (filePath) => {
            if (importMappingsCache.has(filePath)) {
              return importMappingsCache.get(filePath)
            }
            let mappings = []
            if (importReader !== null && detectLanguage) {
              const lang = detectLanguage(filePath)
              if (lang) {
                mappings = importReader.mappings(filePath, lang)
              }
            }
            importMappingsCache.set(filePath, mappings)
            return mappings
          }
          const isDefaultImportEdge = (sourceFilePath, coveringImportNode, edge) => {
            const refName = edge.metadata?.refName != null ? String(edge.metadata.refName) : null
            if (refName === null) {
              return false
            }
            const specifier = coveringImportNode?.name ?? null
            return getImportMappings(sourceFilePath).some(
              (m) =>
                m.isDefault === true &&
                m.localName === refName &&
                (specifier === null || m.source === specifier),
            )
          }
          const defaultExportCache = new Map()
          const resolveDefaultExportNode = (targetFileNode) => {
            if (defaultExportCache.has(targetFileNode.filePath)) {
              return defaultExportCache.get(targetFileNode.filePath)
            }
            const targetNodes = cg
              .getNodesInFile(targetFileNode.filePath)
              .filter((n) => n.kind !== "file" && n.kind !== "import")
            let resolved = null
            for (const candidate of targetNodes) {
              const startLineText = readWorkerFileLine(targetFileNode.filePath, candidate.startLine)
              if (startLineText !== undefined && /^\s*export\s+default\b/.test(startLineText)) {
                resolved = candidate
                break
              }
            }
            if (resolved === null && importReader !== null && detectLanguage) {
              const lang = detectLanguage(targetFileNode.filePath)
              if (lang) {
                const exportedMap = importReader.exportedAs(targetFileNode.filePath, lang)
                for (const [localName, exportNames] of exportedMap) {
                  if (exportNames.includes("default")) {
                    const match = targetNodes.find((n) => n.name === localName)
                    if (match !== undefined) {
                      resolved = match
                      break
                    }
                  }
                }
              }
            }
            const finalNode = resolved ?? targetFileNode
            defaultExportCache.set(targetFileNode.filePath, finalNode)
            return finalNode
          }

          const fileNodeInfoById = new Map()
          for (const [filePath, nodes] of nodesByFile) {
            const fNode = nodes.find((n) => n.kind === "file")
            if (fNode !== undefined) {
              fileNodeInfoById.set(fNode.id, {
                filePath,
                importNodes: nodes.filter((n) => n.kind === "import"),
              })
            }
          }

          const outgoingImportEdges = cg.getOutgoingEdgesFrom(
            Array.from(fileNodesWantingImportCallees),
            ["imports"],
          )
          const uniqueTargetIds = Array.from(new Set(outgoingImportEdges.map((e) => e.target)))
          const targetsById =
            uniqueTargetIds.length > 0 ? cg.getNodesByIds(uniqueTargetIds) : new Map()

          const statementsWithBindingEdges = new Set()
          const findCoveringImportNode = (sourceInfo, line) =>
            Number.isInteger(line)
              ? sourceInfo.importNodes.find((n) => n.startLine <= line && line <= n.endLine)
              : undefined

          for (const edge of outgoingImportEdges) {
            const sourceInfo = fileNodeInfoById.get(edge.source)
            const targetNode = targetsById.get(edge.target)
            if (
              sourceInfo === undefined ||
              targetNode === undefined ||
              targetNode.kind === "import" ||
              targetNode.filePath === sourceInfo.filePath
            ) {
              continue
            }
            const isBindingEdge =
              targetNode.kind !== "file" || (Number.isInteger(edge.column) && edge.column > 0)
            if (isBindingEdge && Number.isInteger(edge.line)) {
              const covering = findCoveringImportNode(sourceInfo, edge.line)
              const stmtKey = `${edge.source}\u0000${covering !== undefined ? covering.startLine : edge.line}`
              statementsWithBindingEdges.add(stmtKey)
            }
          }

          const edgesByFileAndTarget = new Map()
          for (const edge of outgoingImportEdges) {
            const sourceInfo = fileNodeInfoById.get(edge.source)
            const targetNode = targetsById.get(edge.target)
            if (
              sourceInfo === undefined ||
              targetNode === undefined ||
              targetNode.kind === "import" ||
              targetNode.filePath === sourceInfo.filePath
            ) {
              continue
            }
            const covering = findCoveringImportNode(sourceInfo, edge.line)
            let effectiveTarget = targetNode
            if (targetNode.kind === "file") {
              const hasBindingColumn = Number.isInteger(edge.column) && edge.column > 0
              if (!hasBindingColumn) {
                const stmtKey = `${edge.source}\u0000${covering !== undefined ? covering.startLine : (edge.line ?? -1)}`
                if (statementsWithBindingEdges.has(stmtKey)) {
                  continue
                }
              } else if (isDefaultImportEdge(sourceInfo.filePath, covering, edge)) {
                effectiveTarget = resolveDefaultExportNode(targetNode)
              }
            }
            let byTarget = edgesByFileAndTarget.get(edge.source)
            if (byTarget === undefined) {
              byTarget = new Map()
              edgesByFileAndTarget.set(edge.source, byTarget)
            }
            let entry = byTarget.get(effectiveTarget.id)
            if (entry === undefined) {
              entry = { node: effectiveTarget, edges: [] }
              byTarget.set(effectiveTarget.id, entry)
            }
            entry.edges.push(edge)
          }
          for (const [fileNodeId, byTarget] of edgesByFileAndTarget) {
            if (!fetchedCallees.has(fileNodeId)) {
              const includeDocstring = fileNodesWantingDocstrings.has(fileNodeId)
              fetchedCallees.set(
                fileNodeId,
                Array.from(byTarget.values(), (row) => toRawCallSiteRow(row, includeDocstring)),
              )
            }
          }
        }

        const filesWantingImporters = Array.from(
          new Set(locationPlans.filter((p) => p.wantFileImporters === true).map((p) => p.filePath)),
        )
        if (filesWantingImporters.length > 0) {
          const targetFileNodes = cg.getFileNodes(filesWantingImporters)
          const targetPathById = new Map(targetFileNodes.map((n) => [n.id, n.filePath]))
          const incomingImportEdges =
            targetFileNodes.length > 0
              ? cg.getIncomingEdgesTo(
                  targetFileNodes.map((n) => n.id),
                  ["imports"],
                )
              : []
          const sourceIds = Array.from(new Set(incomingImportEdges.map((e) => e.source)))
          const sourceNodesById = sourceIds.length > 0 ? cg.getNodesByIds(sourceIds) : new Map()
          const importerPairsByTarget = new Map()
          const linesByTargetAndSource = new Map()
          const allImporterSourcePaths = new Set()

          for (const edge of incomingImportEdges) {
            const targetPath = targetPathById.get(edge.target)
            const sourceNode = sourceNodesById.get(edge.source)
            if (targetPath === undefined || sourceNode === undefined) {
              continue
            }
            if (sourceNode.filePath === targetPath) {
              continue
            }
            let sources = importerPairsByTarget.get(targetPath)
            if (sources === undefined) {
              sources = new Set()
              importerPairsByTarget.set(targetPath, sources)
            }
            sources.add(sourceNode.filePath)
            allImporterSourcePaths.add(sourceNode.filePath)
            if (Number.isInteger(edge.line)) {
              const pairKey = `${targetPath}\u0000${sourceNode.filePath}`
              let lines = linesByTargetAndSource.get(pairKey)
              if (lines === undefined) {
                lines = new Set()
                linesByTargetAndSource.set(pairKey, lines)
              }
              lines.add(edge.line)
            }
          }

          const missingImporterSources = Array.from(allImporterSourcePaths).filter(
            (filePath) => !nodesByFile.has(filePath),
          )
          const extraNodesByFile = new Map()
          if (missingImporterSources.length > 0) {
            for (const node of cg.getNodesInFiles(missingImporterSources)) {
              if (node.kind !== "import") {
                continue
              }
              const list = extraNodesByFile.get(node.filePath)
              if (list !== undefined) {
                list.push(node)
              } else {
                extraNodesByFile.set(node.filePath, [node])
              }
            }
          }

          for (const targetFilePath of filesWantingImporters) {
            const sources = Array.from(importerPairsByTarget.get(targetFilePath) ?? []).sort()
            const importers = sources.map((sourceFilePath) => {
              const candidateLines = Array.from(
                linesByTargetAndSource.get(`${targetFilePath}\u0000${sourceFilePath}`) ?? [],
              ).sort((a, b) => a - b)
              const sourceNodes =
                nodesByFile.get(sourceFilePath) ?? extraNodesByFile.get(sourceFilePath) ?? []
              let chosenLine = null
              let chosenStatement = null
              for (const line of candidateLines) {
                const coveringImportNode = sourceNodes.find(
                  (n) => n.kind === "import" && n.startLine <= line && line <= n.endLine,
                )
                const rawStatement =
                  coveringImportNode?.signature != null
                    ? coveringImportNode.signature
                    : readWorkerFileLine(sourceFilePath, line)
                const statement = formatImportStatementText(rawStatement)
                const stmtLine = coveringImportNode?.startLine ?? line
                if (chosenLine === null) {
                  chosenLine = stmtLine
                  chosenStatement = statement
                }
                if (!isTypeOnlyImportStatement(rawStatement)) {
                  chosenLine = stmtLine
                  chosenStatement = statement
                  break
                }
              }
              return {
                filePath: sourceFilePath,
                importLine: chosenLine,
                importStatement: chosenStatement,
              }
            })
            fileImportersByFile.push({ filePath: targetFilePath, importers })
          }
        }

        for (const [symbolId, rows] of fetchedCallers) {
          callersBySymbolId.push({ symbolId, rows })
        }
        for (const [symbolId, rows] of fetchedCallees) {
          calleesBySymbolId.push({ symbolId, rows })
        }
        for (const [symbolId, graph] of fetchedImpact) {
          impactBySymbolId.push({ symbolId, ...graph })
        }
        unlinkedBySymbolName.push(...fetchedUnlinked.values())
      }

      const trackedFileSet =
        symbolRefs.length > 0 || moduleExportRefs.length > 0
          ? new Set(
              trackedFiles.length > 0 ? trackedFiles : cg.getFiles().map((fileRec) => fileRec.path),
            )
          : new Set()

      const symbolOutcomes = await Promise.all(
        symbolRefs.map((ref) => resolveSymbolRef(cg, targetDir, ref, trackedFileSet)),
      )
      for (const outcome of symbolOutcomes) {
        if (outcome.resolved !== null) {
          symbols.push(outcome.resolved)
        } else if (outcome.unresolved !== null) {
          unresolvedReferences.push(outcome.unresolved)
        }
      }

      for (const ref of moduleExportRefs) {
        const outcome = resolveModuleExportsRef(cg, targetDir, ref, trackedFileSet)
        if (outcome.resolved !== null) {
          moduleExports.push(outcome.resolved)
        } else if (outcome.unresolved !== null) {
          unresolvedReferences.push(outcome.unresolved)
        }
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
        trackedFiles,
        diagnosticFileNodes,
        candidateSchemaNodes,
        callersBySymbolId,
        calleesBySymbolId,
        impactBySymbolId,
        unlinkedBySymbolName,
        circularDependencies,
        fileImportersByFile,
        sharedEvidence: {
          symbols,
          moduleExports,
          exampleImporters,
          unresolvedReferences,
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
