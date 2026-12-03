import fs from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"

const SCHEMA_NAME_PATTERN = /(Schema|Codec|Decoder|Contract|Model|Dto|Entity)$/i
const CONTRACT_FILE_PATTERN =
  /(?:^|\/)(?:schemas?|types?|models?|domains?|contracts?|dtos?|entities|json)\.[cm]?tsx?$/i
const PROXIMITY_ORDER = new Map([
  ["same-file", 0],
  ["imported", 1],
  ["sibling", 2],
  ["repo", 3],
])

function stripExtension(filePath) {
  return filePath.replace(/\.(?:[cm]?tsx?|[cm]?jsx?)$/, "")
}

function dirnamePosix(filePath) {
  const idx = filePath.lastIndexOf("/")
  return idx === -1 ? "" : filePath.slice(0, idx)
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
  if (
    node.kind === "function" ||
    node.kind === "method" ||
    node.kind === "import" ||
    node.kind === "file"
  ) {
    return false
  }
  if (SCHEMA_NAME_PATTERN.test(node.name)) {
    return true
  }
  const sig = node.signature ?? ""
  return sig.includes("Schema.")
}

function findEnclosingSymbol(nodesInFile, line) {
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

  return {
    id: best.id,
    name: best.name,
    qualifiedName: best.qualifiedName,
    kind: best.kind,
    filePath: best.filePath,
    startLine: best.startLine,
    endLine: best.endLine,
    signature: best.signature ?? null,
  }
}

function resolveImportedPaths(filePath, importNodes, knownFileStems) {
  const imported = new Set()
  const baseDir = dirnamePosix(filePath)

  for (const imp of importNodes) {
    if (imp.filePath !== filePath) {
      continue
    }
    const spec = imp.name
    if (!spec.startsWith(".")) {
      continue
    }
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
  }

  return imported
}

function rankNearbySchemas(filePath, enclosingSymbol, importedFiles, schemaNodes) {
  const fileDir = dirnamePosix(filePath)
  const focalTokens = new Set([
    ...tokenizeIdentifier(filePath),
    ...(enclosingSymbol !== null ? tokenizeIdentifier(enclosingSymbol.name) : []),
  ])

  const ranked = []

  for (const node of schemaNodes) {
    if (enclosingSymbol !== null && node.id === enclosingSymbol.id) {
      continue
    }

    const nodeDir = dirnamePosix(node.filePath)
    const nodeTokens = tokenizeIdentifier(node.name)
    let overlap = 0
    for (const tok of nodeTokens) {
      if (focalTokens.has(tok)) {
        overlap += 1
      }
    }

    let proximity = null
    if (node.filePath === filePath) {
      proximity = "same-file"
    } else if (importedFiles.has(node.filePath)) {
      proximity = "imported"
    } else if (nodeDir === fileDir && (overlap > 0 || CONTRACT_FILE_PATTERN.test(node.filePath))) {
      proximity = "sibling"
    } else if (overlap > 0) {
      proximity = "repo"
    }

    if (proximity === null) {
      continue
    }

    ranked.push({
      candidate: {
        name: node.name,
        kind: node.kind,
        filePath: node.filePath,
        startLine: node.startLine,
        signature: node.signature ?? null,
        proximity,
      },
      overlap,
    })
  }

  ranked.sort((a, b) => {
    const proxA = PROXIMITY_ORDER.get(a.candidate.proximity) ?? 99
    const proxB = PROXIMITY_ORDER.get(b.candidate.proximity) ?? 99
    if (proxA !== proxB) {
      return proxA - proxB
    }
    if (a.overlap !== b.overlap) {
      return b.overlap - a.overlap
    }
    return a.candidate.name.localeCompare(b.candidate.name)
  })

  return ranked.slice(0, 6).map((item) => item.candidate)
}

function mapCallSiteRows(rows, filterImportOnlyFiles) {
  const out = []
  for (const row of rows) {
    const rels = Array.from(new Set(row.edges.map((e) => e.kind)))
    const relationships = rels.length > 0 ? rels : ["calls"]
    if (
      filterImportOnlyFiles &&
      row.node.kind === "file" &&
      relationships.every((rel) => rel === "imports")
    ) {
      continue
    }
    const callLines = Array.from(
      new Set(row.edges.map((e) => e.line).filter((line) => Number.isInteger(line))),
    ).sort((a, b) => a - b)

    out.push({
      symbolName: row.node.name,
      kind: row.node.kind,
      filePath: row.node.filePath,
      startLine: row.node.startLine,
      callLines,
      relationships,
    })
  }
  return out
}

async function main() {
  const sdkEntryPath = process.argv[2]
  const requestPath = process.argv[3]
  if (!sdkEntryPath || !requestPath) {
    process.stderr.write("Usage: hydrate-worker.mjs <sdkEntryPath> <requestJsonPath>\n")
    process.exit(2)
  }

  const request = JSON.parse(fs.readFileSync(requestPath, "utf8"))
  const { targetDir, mode, locations } = request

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

    if (mode !== "ensureIndexed" && Array.isArray(locations) && locations.length > 0) {
      const uniqueLocations = new Map()
      const diagnosticFileSet = new Set()
      for (const loc of locations) {
        const key = `${loc.filePath}:${loc.line}`
        uniqueLocations.set(key, loc)
        diagnosticFileSet.add(loc.filePath)
      }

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

      const importedByFile = new Map()
      const allRelevantSchemaFiles = new Set([...diagnosticFiles, ...siblingFiles])
      for (const filePath of diagnosticFiles) {
        const imported = resolveImportedPaths(filePath, importNodes, knownFileStems)
        importedByFile.set(filePath, imported)
        for (const impFile of imported) {
          allRelevantSchemaFiles.add(impFile)
        }
      }

      const schemaNodeMap = new Map()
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
      const schemaNodes = Array.from(schemaNodeMap.values())

      const resolvedSymbolsByKey = new Map()
      const uniqueSymbols = new Map()
      for (const [key, loc] of uniqueLocations) {
        const fileNodes = nodesByFile.get(loc.filePath) ?? []
        const symbol = findEnclosingSymbol(fileNodes, loc.line)
        resolvedSymbolsByKey.set(key, symbol)
        if (symbol !== null) {
          uniqueSymbols.set(symbol.id, symbol)
        }
      }

      const edgesBySymbolId = new Map()
      for (const symbol of uniqueSymbols.values()) {
        const callerRows = cg.getCallSites(symbol.id, "callers")
        const calleeRows = cg.getCallSites(symbol.id, "callees")
        edgesBySymbolId.set(symbol.id, {
          callers: mapCallSiteRows(callerRows, true),
          callees: mapCallSiteRows(calleeRows, false),
        })
      }

      for (const [key, loc] of uniqueLocations) {
        const enclosingSymbol = resolvedSymbolsByKey.get(key) ?? null
        const edges = enclosingSymbol !== null ? edgesBySymbolId.get(enclosingSymbol.id) : undefined
        const importedFiles = importedByFile.get(loc.filePath) ?? new Set()
        const nearbySchemas = rankNearbySchemas(
          loc.filePath,
          enclosingSymbol,
          importedFiles,
          schemaNodes,
        )

        contexts.push({
          key,
          context: {
            enclosingSymbol,
            callers: edges?.callers ?? [],
            callees: edges?.callees ?? [],
            nearbySchemas,
          },
        })
      }
    }

    process.stdout.write(JSON.stringify({ indexSummary, contexts }))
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
