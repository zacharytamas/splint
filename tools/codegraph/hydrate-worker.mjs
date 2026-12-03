import fs from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"

const SCHEMA_NAME_PATTERN = /(Schema|Codec|Decoder|Contract|Model|Dto|Entity)$/i
const CONTRACT_FILE_PATTERN =
  /(?:^|\/)(?:schemas?|types?|models?|domains?|contracts?|dtos?|entities|json)\.[cm]?tsx?$/i
const TEST_FILE_PATTERN =
  /(?:^|\/)(?:__tests__|tests?|spec)(?:\/|$)|\.(?:test|spec)\.[cm]?[jt]sx?$/i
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

function rankNearbySchemas(
  filePath,
  enclosingSymbol,
  importedFiles,
  schemaNodes,
  allowedScopes,
  limit,
) {
  const fileDir = dirnamePosix(filePath)
  const scopeSet = new Set(
    allowedScopes && allowedScopes.length > 0
      ? allowedScopes
      : ["same-file", "imported", "sibling"],
  )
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

    if (proximity === null || !scopeSet.has(proximity)) {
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

  return ranked.slice(0, limit ?? 6).map((item) => item.candidate)
}

function mapCallerRows(rows, limit) {
  const prod = []
  const tests = []
  for (const row of rows) {
    const rels = Array.from(new Set(row.edges.map((e) => e.kind)))
    const relationships = rels.length > 0 ? rels : ["calls"]
    if (row.node.kind === "file" && relationships.every((rel) => rel === "imports")) {
      continue
    }
    const callLines = Array.from(
      new Set(row.edges.map((e) => e.line).filter((line) => Number.isInteger(line))),
    ).sort((a, b) => a - b)

    const mapped = {
      symbolName: row.node.name,
      kind: row.node.kind,
      filePath: row.node.filePath,
      startLine: row.node.startLine,
      callLines,
      relationships,
    }
    if (TEST_FILE_PATTERN.test(row.node.filePath)) {
      tests.push(mapped)
    } else {
      prod.push(mapped)
    }
  }
  const hasLimit = limit !== undefined && limit > 0
  const limitedProd = hasLimit ? prod.slice(0, limit) : prod
  const limitedTests = hasLimit ? tests.slice(0, limit) : tests
  return {
    callers: [...limitedProd, ...limitedTests],
    totalProdCallers: prod.length,
    totalTestCallers: tests.length,
  }
}

function mapCalleeRows(rows, limit, includeSignatures) {
  const out = []
  for (const row of rows) {
    const rels = Array.from(new Set(row.edges.map((e) => e.kind)))
    const relationships = rels.length > 0 ? rels : ["calls"]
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
          schemaNodes = Array.from(schemaNodeMap.values())
        }

        const callersCache = new Map()
        const calleesCache = new Map()

        for (const plan of locationPlans) {
          const fileNodes = nodesByFile.get(plan.filePath) ?? []
          const enclosingSymbol = findEnclosingSymbol(fileNodes, plan.line)

          let callers = []
          let totalProdCallers = 0
          let totalTestCallers = 0
          if (plan.wantCallers && enclosingSymbol !== null) {
            if (!callersCache.has(enclosingSymbol.id)) {
              callersCache.set(enclosingSymbol.id, cg.getCallSites(enclosingSymbol.id, "callers"))
            }
            const mappedCallers = mapCallerRows(
              callersCache.get(enclosingSymbol.id),
              plan.callerLimit,
            )
            callers = mappedCallers.callers
            totalProdCallers = mappedCallers.totalProdCallers
            totalTestCallers = mappedCallers.totalTestCallers
          }

          let callees = []
          if (plan.wantCallees && enclosingSymbol !== null) {
            if (!calleesCache.has(enclosingSymbol.id)) {
              calleesCache.set(enclosingSymbol.id, cg.getCallSites(enclosingSymbol.id, "callees"))
            }
            callees = mapCalleeRows(
              calleesCache.get(enclosingSymbol.id),
              plan.calleeLimit,
              plan.wantCalleeSignatures,
            )
          }

          let nearbyTypes = []
          if (plan.wantNearbyTypes) {
            const importedFiles = importedByFile.get(plan.filePath) ?? new Set()
            nearbyTypes = rankNearbySchemas(
              plan.filePath,
              enclosingSymbol,
              importedFiles,
              schemaNodes,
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
