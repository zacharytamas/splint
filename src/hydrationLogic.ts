import fs from "node:fs"
import path from "node:path"
import { Option, Predicate, Schema } from "effect"
import {
  CalleeEdge,
  CallerEdge,
  DEFAULT_NEARBY_TYPE_SCOPES,
  type EdgeConfidence,
  FileImporterEdge,
  ImportCycle,
  RationaleNote,
  SchemaCandidate,
  type SchemaProximity,
  SymbolContext,
  SymbolRef,
  TransitiveCallerEdge,
  UnlinkedReference,
} from "./domain.js"
import { isTestFilePath } from "./scoring.js"

export const MAX_CALLER_SNIPPETS = 6

const PASCAL_SCHEMA_NAME_PATTERN = /^[A-Z][A-Za-z0-9]*(?:Schema|Codec|Decoder|Contract|Dto)$/
const PASSIVE_TYPE_KINDS: ReadonlySet<string> = new Set(["interface", "type_alias"])
const PROXIMITY_ORDER: ReadonlyMap<SchemaProximity, number> = new Map([
  ["caller-type", 0],
  ["same-file", 1],
  ["imported", 2],
  ["sibling", 3],
  ["repo", 4],
])
const MEMBER_NAME_IGNORE: ReadonlySet<string> = new Set([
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

export const RawGraphNodeSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  qualifiedName: Schema.String,
  kind: Schema.String,
  filePath: Schema.String,
  startLine: Schema.Int,
  endLine: Schema.Int,
  signature: Schema.optional(Schema.NullOr(Schema.String)),
  docstring: Schema.optional(Schema.NullOr(Schema.String)),
  isExported: Schema.optional(Schema.Boolean),
})
export type RawGraphNode = (typeof RawGraphNodeSchema)["Type"]

export const RawCallEdgeSchema = Schema.Struct({
  kind: Schema.String,
  line: Schema.optional(Schema.NullOr(Schema.Int)),
  provenance: Schema.optional(Schema.NullOr(Schema.String)),
  resolvedBy: Schema.optional(Schema.NullOr(Schema.String)),
  confidence: Schema.optional(Schema.NullOr(Schema.Finite)),
})
export type RawCallEdge = (typeof RawCallEdgeSchema)["Type"]

export const RawCallSiteRowSchema = Schema.Struct({
  node: RawGraphNodeSchema,
  edges: Schema.Array(RawCallEdgeSchema),
})
export type RawCallSiteRow = (typeof RawCallSiteRowSchema)["Type"]

export const RawImpactGraphSchema = Schema.Struct({
  symbolId: Schema.String,
  nodes: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      kind: Schema.String,
      filePath: Schema.String,
      startLine: Schema.Int,
    }),
  ),
  edges: Schema.Array(
    Schema.Struct({
      source: Schema.String,
      target: Schema.String,
      kind: Schema.String,
    }),
  ),
})
export type RawImpactGraph = (typeof RawImpactGraphSchema)["Type"]

export const RawUnlinkedRefSchema = Schema.Struct({
  fromNodeId: Schema.String,
  referenceName: Schema.String,
  referenceKind: Schema.String,
  filePath: Schema.String,
  line: Schema.Int,
})

export const RawUnlinkedGroupSchema = Schema.Struct({
  symbolName: Schema.String,
  total: Schema.Int,
  refs: Schema.Array(RawUnlinkedRefSchema),
})
export type RawUnlinkedGroup = (typeof RawUnlinkedGroupSchema)["Type"]

export const RawFileImporterSchema = Schema.Struct({
  filePath: Schema.String,
  importLine: Schema.NullOr(Schema.Int),
  importStatement: Schema.NullOr(Schema.String),
})
export type RawFileImporter = (typeof RawFileImporterSchema)["Type"]

export const RawFileImportersGroupSchema = Schema.Struct({
  filePath: Schema.String,
  importers: Schema.Array(RawFileImporterSchema),
})
export type RawFileImportersGroup = (typeof RawFileImportersGroupSchema)["Type"]

export type FileLineReader = (relPath: string) => ReadonlyArray<string> | null
export interface PackageImportsEntry {
  readonly packageDirRel: string
  readonly imports: ReadonlyMap<string, ReadonlyArray<string>>
}

export type PackageImportsReader = (relFilePath: string) => PackageImportsEntry | null

const PackageJsonImportsSchema = Schema.Struct({
  imports: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
})
const decodePackageJsonImports = Schema.decodeUnknownOption(
  Schema.fromJsonString(PackageJsonImportsSchema),
)

const collectImportTargets = (value: unknown, out: Array<string>): void => {
  if (Predicate.isString(value)) {
    out.push(value)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectImportTargets(item, out)
    }
    return
  }
  if (Predicate.isObject(value)) {
    for (const child of Object.values(value)) {
      collectImportTargets(child, out)
    }
  }
}

export const stripScriptExtension = (filePath: string): string =>
  filePath.replace(/\.(?:[cm]?tsx?|[cm]?jsx?)$/, "")

export const dirnamePosix = (filePath: string): string => {
  const idx = filePath.lastIndexOf("/")
  return idx === -1 ? "" : filePath.slice(0, idx)
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

const tokenizeIdentifier = (input: string): ReadonlySet<string> => {
  const parts = input
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 3)
  return new Set(parts)
}

export const createFileLineReader = (targetDir: string): FileLineReader => {
  const cache = new Map<string, ReadonlyArray<string> | null>()
  return (relPath: string) => {
    const cached = cache.get(relPath)
    if (cached !== undefined) {
      return cached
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

export const createPackageImportsReader = (targetDir: string): PackageImportsReader => {
  const resolvedRoot = path.resolve(targetDir)
  const dirCache = new Map<string, PackageImportsEntry | null>()

  const readForDir = (dirRel: string): PackageImportsEntry | null => {
    const cached = dirCache.get(dirRel)
    if (cached !== undefined) {
      return cached
    }
    const absDir = dirRel.length > 0 ? path.join(resolvedRoot, dirRel) : resolvedRoot
    const pkgJsonPath = path.join(absDir, "package.json")
    try {
      if (fs.existsSync(pkgJsonPath)) {
        const raw = fs.readFileSync(pkgJsonPath, "utf8")
        const decoded = decodePackageJsonImports(raw)
        if (Option.isSome(decoded) && decoded.value.imports !== undefined) {
          const parsedImports = new Map<string, ReadonlyArray<string>>()
          for (const [key, value] of Object.entries(decoded.value.imports)) {
            const targets: Array<string> = []
            collectImportTargets(value, targets)
            if (targets.length > 0) {
              parsedImports.set(key, targets)
            }
          }
          const entry: PackageImportsEntry = {
            packageDirRel: dirRel,
            imports: parsedImports,
          }
          dirCache.set(dirRel, entry)
          return entry
        }
      }
    } catch {
      // Ignore unreadable package.json and continue walking up.
    }

    if (dirRel.length === 0) {
      dirCache.set(dirRel, null)
      return null
    }
    const parentRel = dirnamePosix(dirRel)
    const parentResult = readForDir(parentRel)
    dirCache.set(dirRel, parentResult)
    return parentResult
  }

  return (relFilePath: string) => readForDir(dirnamePosix(relFilePath))
}

export const isSchemaOrTypeNode = (node: RawGraphNode, readFileLines?: FileLineReader): boolean => {
  if (node.kind === "interface" || node.kind === "type_alias") {
    return true
  }
  const sig = node.signature ?? ""
  if (node.kind === "class") {
    if (sig.includes("Schema.")) {
      return true
    }
    if (readFileLines !== undefined) {
      const lines = readFileLines(node.filePath)
      const header = lines
        ?.slice(Math.max(0, node.startLine - 1), Math.min(lines.length, node.startLine + 3))
        .join(" ")
      if (
        header !== undefined &&
        /extends\s+(?:Schema\.(?:Class|TaggedError|Error)|TaggedError)/.test(header)
      ) {
        return true
      }
    }
    return false
  }
  if (node.kind !== "constant" && node.kind !== "variable") {
    return false
  }
  if (!/^[A-Z]/.test(node.name)) {
    return false
  }
  if (
    sig.includes("Schema.is(") ||
    sig.includes("Schema.decode") ||
    sig.includes("Schema.encode")
  ) {
    return false
  }
  if (sig.includes("Schema.")) {
    return true
  }
  return PASCAL_SCHEMA_NAME_PATTERN.test(node.name)
}

export const extractMemberNameFromLine = (lineText: string | undefined): string | null => {
  if (lineText === undefined) {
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
  if (candidate === undefined || MEMBER_NAME_IGNORE.has(candidate)) {
    return null
  }
  return candidate
}

const isNodeDeclaredExported = (
  node: RawGraphNode,
  fileLines: ReadonlyArray<string> | null,
): boolean => {
  if (node.isExported === true) {
    return true
  }
  const startLineText = fileLines !== null ? (fileLines[node.startLine - 1] ?? "") : ""
  return /^\s*export\b/.test(startLineText)
}

export const findEnclosingSymbol = (
  nodesInFile: ReadonlyArray<RawGraphNode>,
  line: number,
  fileLines: ReadonlyArray<string> | null,
): SymbolRef | null => {
  let best: RawGraphNode | null = null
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

  const enclosingNodes = nodesInFile.filter(
    (other) =>
      other.id !== best.id &&
      other.kind !== "file" &&
      other.kind !== "import" &&
      other.startLine <= best.startLine &&
      best.endLine <= other.endLine &&
      (other.startLine < best.startLine || other.endLine > best.endLine),
  )

  const enclosingFunction = enclosingNodes.some(
    (other) => other.kind === "function" || other.kind === "method",
  )

  // A method on an exported class or a function/method property inside an exported object literal
  // inherits exported visibility from its enclosing container unless it is nested inside a function body.
  const enclosingExportedContainer = enclosingNodes.some(
    (other) =>
      (other.kind === "class" || other.kind === "constant" || other.kind === "variable") &&
      isNodeDeclaredExported(other, fileLines),
  )

  const isExported =
    !enclosingFunction && (isNodeDeclaredExported(best, fileLines) || enclosingExportedContainer)

  let memberName: string | null = null
  if (PASSIVE_TYPE_KINDS.has(best.kind) && fileLines !== null) {
    const diagLineText = fileLines[line - 1]
    const extracted = extractMemberNameFromLine(diagLineText)
    if (extracted !== null && extracted !== best.name) {
      memberName = extracted
    }
  }

  return new SymbolRef({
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
  })
}

const normalizeRelativeJoin = (baseDir: string, relSpec: string): string => {
  const segments = (baseDir.length > 0 ? `${baseDir}/${relSpec}` : relSpec).split("/")
  const normalized: Array<string> = []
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
  return normalized.join("/")
}

const resolveSubpathAliasTargets = (
  spec: string,
  importsMap: ReadonlyMap<string, ReadonlyArray<string>>,
): ReadonlyArray<string> => {
  const exact = importsMap.get(spec)
  if (exact !== undefined) {
    return exact
  }

  let bestMatch: { readonly prefixLen: number; readonly targets: ReadonlyArray<string> } | null =
    null
  for (const [pattern, rawTargets] of importsMap) {
    const starIdx = pattern.indexOf("*")
    if (starIdx === -1) {
      continue
    }
    const prefix = pattern.slice(0, starIdx)
    const suffix = pattern.slice(starIdx + 1)
    if (
      spec.startsWith(prefix) &&
      spec.endsWith(suffix) &&
      spec.length >= prefix.length + suffix.length
    ) {
      const captured = spec.slice(prefix.length, spec.length - suffix.length)
      const expanded = rawTargets.map((t) => t.replaceAll("*", captured))
      if (bestMatch === null || prefix.length > bestMatch.prefixLen) {
        bestMatch = { prefixLen: prefix.length, targets: expanded }
      }
    }
  }

  return bestMatch?.targets ?? []
}

export const resolveImportedPaths = (
  filePath: string,
  importNodes: ReadonlyArray<RawGraphNode>,
  knownFileStems: ReadonlyMap<string, string>,
  readPackageImports?: PackageImportsReader,
): ReadonlySet<string> => {
  const imported = new Set<string>()
  const baseDir = dirnamePosix(filePath)
  const pkgInfo = readPackageImports !== undefined ? readPackageImports(filePath) : null

  const matchRelativeTarget = (fromDir: string, relSpec: string): void => {
    const joined = normalizeRelativeJoin(fromDir, relSpec)
    const stem = stripScriptExtension(joined)
    const match = knownFileStems.get(stem) ?? knownFileStems.get(`${stem}/index`)
    if (match !== undefined) {
      imported.add(match)
    }
  }

  for (const imp of importNodes) {
    if (imp.filePath !== filePath) {
      continue
    }
    const spec = imp.name
    if (spec.startsWith(".")) {
      matchRelativeTarget(baseDir, spec)
      continue
    }
    if (spec.startsWith("#") && pkgInfo !== null) {
      const targets = resolveSubpathAliasTargets(spec, pkgInfo.imports)
      // Prefer TypeScript source targets over dist JS targets when both are listed in conditions.
      const sortedTargets = [...targets].sort((a, b) => {
        const aTs = /\.[cm]?tsx?$/.test(a) ? 0 : 1
        const bTs = /\.[cm]?tsx?$/.test(b) ? 0 : 1
        return aTs - bTs
      })
      for (const target of sortedTargets) {
        if (target.startsWith(".")) {
          matchRelativeTarget(pkgInfo.packageDirRel, target)
        }
      }
    }
  }

  return imported
}

export const callerUsesMember = (
  callerNode: RawGraphNode,
  memberName: string,
  readFileLines: FileLineReader,
): boolean => {
  const lines = readFileLines(callerNode.filePath)
  if (lines === null) {
    return true
  }
  const start = Math.max(1, callerNode.startLine)
  const end = Math.min(lines.length, Math.max(start, callerNode.endLine))
  const escaped = escapeRegExp(memberName)
  // Match property access (`obj.member`, `obj?.member`, `obj["member"]`) or destructuring bindings
  // (`const { member } =`, `({ member }: Type)`), avoiding unrelated object literal keys (`{ member: val }`).
  const propertyAccess = new RegExp(`(?:\\?\\.|\\.)${escaped}\\b|\\[["']${escaped}["']\\]`)
  const destructureBinding = new RegExp(
    `(?:(?:const|let|var)\\s+\\{[^}]*\\b${escaped}\\b[^}]*\\}\\s*=|\\(\\s*\\{[^}]*\\b${escaped}\\b[^}]*\\})`,
  )
  for (let i = start; i <= end; i += 1) {
    const lineText = lines[i - 1] ?? ""
    if (propertyAccess.test(lineText) || destructureBinding.test(lineText)) {
      return true
    }
  }
  return false
}

export const readCallerSnippet = (
  relPath: string,
  targetLine: number,
  readFileLines: FileLineReader,
): string | null => {
  const lines = readFileLines(relPath)
  if (lines === null || targetLine < 1 || targetLine > lines.length) {
    return null
  }
  const from = Math.max(1, targetLine - 1)
  const to = Math.min(lines.length, targetLine + 2)
  const width = String(to).length
  const out: Array<string> = []
  for (let i = from; i <= to; i += 1) {
    const marker = i === targetLine ? ">" : " "
    out.push(`${marker} ${String(i).padStart(width, " ")} | ${lines[i - 1] ?? ""}`)
  }
  return out.join("\n")
}

export interface MappedCallersResult {
  readonly callers: ReadonlyArray<CallerEdge>
  readonly topProdCallerNodeIds: ReadonlyArray<string>
  readonly totalProdCallers: number
  readonly totalCrossFileCallers: number
  readonly totalSameFileCallers: number
  readonly totalTestCallers: number
}

interface InternalCallerRecord {
  readonly nodeId: string
  readonly symbolName: string
  readonly kind: string
  readonly filePath: string
  readonly startLine: number
  readonly callLines: ReadonlyArray<number>
  readonly relationships: ReadonlyArray<string>
  readonly confidence: EdgeConfidence
  snippet: string | null
}

const EXACT_RESOLVERS: ReadonlySet<string> = new Set(["import", "exact-match"])
const INFERRED_RESOLVERS: ReadonlySet<string> = new Set(["function-ref", "fuzzy"])
const HEURISTIC_CONFIDENCE_THRESHOLD = 0.7
const EXACT_CONFIDENCE_THRESHOLD = 0.9

export const classifyEdgeConfidence = (edges: ReadonlyArray<RawCallEdge>): EdgeConfidence => {
  if (
    edges.some(
      (e) =>
        e.provenance === "heuristic" ||
        (Predicate.isNumber(e.confidence) && e.confidence < HEURISTIC_CONFIDENCE_THRESHOLD),
    )
  ) {
    return "heuristic"
  }
  if (
    edges.some(
      (e) =>
        e.provenance === "scip" ||
        (Predicate.isString(e.resolvedBy) && EXACT_RESOLVERS.has(e.resolvedBy)),
    )
  ) {
    return "exact"
  }
  const hasInferredSignal = edges.some(
    (e) =>
      (Predicate.isString(e.resolvedBy) && INFERRED_RESOLVERS.has(e.resolvedBy)) ||
      (Predicate.isNumber(e.confidence) && e.confidence < EXACT_CONFIDENCE_THRESHOLD),
  )
  return hasInferredSignal ? "inferred" : "exact"
}

export const mapCallerRows = (params: {
  readonly rows: ReadonlyArray<RawCallSiteRow>
  readonly selfId: string
  readonly targetFilePath: string
  readonly memberName: string | null
  readonly wantSnippets: boolean
  readonly limit?: number | undefined
  readonly readFileLines: FileLineReader
}): MappedCallersResult => {
  const prodCrossFile: Array<InternalCallerRecord> = []
  const prodSameFile: Array<InternalCallerRecord> = []
  const tests: Array<InternalCallerRecord> = []

  for (const row of params.rows) {
    if (row.node.id === params.selfId) {
      continue
    }
    const rels = Array.from(new Set(row.edges.map((e) => e.kind)))
    const relationships = rels.length > 0 ? rels : ["calls"]
    if (row.node.kind === "file" && relationships.every((rel) => rel === "imports")) {
      continue
    }
    if (
      params.memberName !== null &&
      !callerUsesMember(row.node, params.memberName, params.readFileLines)
    ) {
      continue
    }

    const callLines = Array.from(
      new Set(
        row.edges
          .map((e) => e.line)
          .filter((line): line is number => line !== undefined && line !== null),
      ),
    ).sort((a, b) => a - b)

    const mapped: InternalCallerRecord = {
      nodeId: row.node.id,
      symbolName: row.node.name,
      kind: row.node.kind,
      filePath: row.node.filePath,
      startLine: row.node.startLine,
      callLines,
      relationships,
      confidence: classifyEdgeConfidence(row.edges),
      snippet: null,
    }
    if (isTestFilePath(row.node.filePath)) {
      tests.push(mapped)
    } else if (row.node.filePath !== params.targetFilePath) {
      prodCrossFile.push(mapped)
    } else {
      prodSameFile.push(mapped)
    }
  }

  const sortByLoc = (a: InternalCallerRecord, b: InternalCallerRecord): number =>
    a.filePath.localeCompare(b.filePath) ||
    a.startLine - b.startLine ||
    a.symbolName.localeCompare(b.symbolName)

  prodCrossFile.sort(sortByLoc)
  prodSameFile.sort(sortByLoc)
  tests.sort(sortByLoc)

  const allProd = [...prodCrossFile, ...prodSameFile]
  const hasLimit = params.limit !== undefined && params.limit > 0
  const limitedProd = hasLimit ? allProd.slice(0, params.limit) : allProd
  const limitedTests = hasLimit ? tests.slice(0, params.limit) : tests

  if (params.wantSnippets && limitedProd.length > 0) {
    const queuesByFile = new Map<string, Array<InternalCallerRecord>>()
    for (const caller of limitedProd) {
      const queue = queuesByFile.get(caller.filePath)
      if (queue !== undefined) {
        queue.push(caller)
      } else {
        queuesByFile.set(caller.filePath, [caller])
      }
    }
    const fileQueues = Array.from(queuesByFile.values())
    let assigned = 0
    let madeProgress = true
    while (assigned < MAX_CALLER_SNIPPETS && madeProgress) {
      madeProgress = false
      for (const queue of fileQueues) {
        if (assigned >= MAX_CALLER_SNIPPETS) {
          break
        }
        const nextCaller = queue.shift()
        if (nextCaller === undefined) {
          continue
        }
        const focusLine = nextCaller.callLines[0] ?? nextCaller.startLine
        nextCaller.snippet = readCallerSnippet(nextCaller.filePath, focusLine, params.readFileLines)
        assigned += 1
        madeProgress = true
      }
    }
  }

  const toCallerEdge = (record: InternalCallerRecord): CallerEdge =>
    new CallerEdge({
      symbolName: record.symbolName,
      kind: record.kind,
      filePath: record.filePath,
      startLine: record.startLine,
      callLines: [...record.callLines],
      relationships: [...record.relationships],
      snippet: record.snippet,
      confidence: record.confidence,
    })

  return {
    callers: [...limitedProd.map(toCallerEdge), ...limitedTests.map(toCallerEdge)],
    topProdCallerNodeIds: allProd.slice(0, MAX_CALLER_SNIPPETS).map((c) => c.nodeId),
    totalProdCallers: allProd.length,
    totalCrossFileCallers: prodCrossFile.length,
    totalSameFileCallers: prodSameFile.length,
    totalTestCallers: tests.length,
  }
}

const MAX_CALLEE_DOCSTRING_LENGTH = 240
const DEFAULT_FILE_IMPORTER_LIMIT = 10
const MAX_FILE_IMPORTER_SNIPPETS = 6

export const extractCalleeDocstring = (raw: string | null | undefined): string | null => {
  if (raw === undefined || raw === null) {
    return null
  }
  const cleanedLines = raw
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(/^\s*\/\*\*?|\*\/\s*$/g, "")
        .replace(/^\s*\*\s?/, "")
        .trim(),
    )
    .filter((line) => line.length > 0)
  if (cleanedLines.length === 0) {
    return null
  }
  const deprecatedLines: Array<string> = []
  let inDeprecatedTag = false
  for (const line of cleanedLines) {
    if (/@deprecated\b/i.test(line)) {
      inDeprecatedTag = true
      deprecatedLines.push(line)
    } else if (inDeprecatedTag) {
      if (/^@[A-Za-z]/.test(line)) {
        inDeprecatedTag = false
      } else {
        deprecatedLines.push(line)
      }
    }
  }
  const selected = deprecatedLines.length > 0 ? deprecatedLines : cleanedLines.slice(0, 2)
  const joined = selected.join(" ")
  return joined.length > MAX_CALLEE_DOCSTRING_LENGTH
    ? `${joined.slice(0, MAX_CALLEE_DOCSTRING_LENGTH - 1)}…`
    : joined
}

export const mapFileImporters = (params: {
  readonly importers: ReadonlyArray<RawFileImporter> | undefined
  readonly includeTests?: boolean | undefined
  readonly includeSnippets?: boolean | undefined
  readonly limit?: number | undefined
  readonly readFileLines: FileLineReader
}): {
  readonly fileImporters: ReadonlyArray<FileImporterEdge>
  readonly totalFileImporters: number
  readonly totalTestFileImporters: number
} => {
  const entries = params.importers ?? []
  if (entries.length === 0) {
    return { fileImporters: [], totalFileImporters: 0, totalTestFileImporters: 0 }
  }
  const prod: Array<RawFileImporter> = []
  const tests: Array<RawFileImporter> = []
  for (const entry of entries) {
    if (isTestFilePath(entry.filePath)) {
      tests.push(entry)
    } else {
      prod.push(entry)
    }
  }
  const sortEntries = (a: RawFileImporter, b: RawFileImporter): number =>
    a.filePath.localeCompare(b.filePath) || (a.importLine ?? 0) - (b.importLine ?? 0)
  prod.sort(sortEntries)
  tests.sort(sortEntries)

  const effectiveLimit =
    params.limit !== undefined && params.limit > 0 ? params.limit : DEFAULT_FILE_IMPORTER_LIMIT
  const combined = params.includeTests === true ? [...prod, ...tests] : prod
  const limited = combined.slice(0, effectiveLimit)

  const mapped = limited.map((entry, idx) => {
    const snippet =
      params.includeSnippets === true &&
      idx < MAX_FILE_IMPORTER_SNIPPETS &&
      entry.importLine !== null
        ? readCallerSnippet(entry.filePath, entry.importLine, params.readFileLines)
        : undefined
    return new FileImporterEdge({
      filePath: entry.filePath,
      importLine: entry.importLine,
      importStatement: entry.importStatement,
      ...(snippet !== undefined ? { snippet } : {}),
    })
  })

  return {
    fileImporters: mapped,
    totalFileImporters: prod.length,
    totalTestFileImporters: tests.length,
  }
}

const MAX_IMPORT_SPAN_SCAN = 30
const IMPORT_OR_EXPORT_START_RE = /^\s*(?:import|export)\b/
const IMPORT_FROM_CLAUSE_RE = /\bfrom\s*["']/
const IMPORT_SPECIFIER_CAPTURE_RE = /\bfrom\s*["']([^"']+)["']/
const SIDE_EFFECT_IMPORT_RE = /^\s*import\s*["']/
const STRING_LITERAL_RE = /(["'`])(?:\\.|(?!\1).)*\1/g
const IDENTIFIER_TOKEN_RE = /\b[A-Za-z_$][A-Za-z0-9_$]*\b/g
const TOP_LEVEL_KEYWORD_STOP_SET = new Set([
  "import",
  "export",
  "from",
  "as",
  "type",
  "default",
  "const",
  "let",
  "var",
  "function",
  "class",
  "interface",
  "enum",
  "return",
  "new",
  "typeof",
  "void",
  "await",
  "async",
])

const extractSpecifierSlice = (cleaned: string): string => {
  const openIdx = cleaned.indexOf("{")
  const closeIdx = cleaned.indexOf("}")
  if (openIdx !== -1) {
    return closeIdx > openIdx ? cleaned.slice(openIdx + 1, closeIdx) : cleaned.slice(openIdx + 1)
  }
  if (closeIdx !== -1) {
    return cleaned.slice(0, closeIdx)
  }
  if (IMPORT_OR_EXPORT_START_RE.test(cleaned) || /\bfrom\b/.test(cleaned)) {
    return ""
  }
  return cleaned
}

const extractIdentifierTokens = (text: string, isImportStatement = false): ReadonlySet<string> => {
  const cleaned = text
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\/\/.*$/gm, " ")
    .replace(STRING_LITERAL_RE, " ")
  const slice = isImportStatement ? extractSpecifierSlice(cleaned) : cleaned
  const withoutAliases = slice.replace(/\bas\s+[A-Za-z_$][A-Za-z0-9_$]*\b/g, " ")
  const tokens = withoutAliases.match(IDENTIFIER_TOKEN_RE) ?? []
  return new Set(tokens.filter((token) => !TOP_LEVEL_KEYWORD_STOP_SET.has(token)))
}

export const findImportStatementSpan = (
  lines: ReadonlyArray<string>,
  line: number,
): { readonly startLine: number; readonly endLine: number } => {
  if (line < 1 || line > lines.length) {
    return { startLine: line, endLine: line }
  }
  const targetIdx = line - 1
  const currentLine = lines[targetIdx] ?? ""

  if (
    IMPORT_OR_EXPORT_START_RE.test(currentLine) &&
    (IMPORT_FROM_CLAUSE_RE.test(currentLine) || SIDE_EFFECT_IMPORT_RE.test(currentLine))
  ) {
    return { startLine: line, endLine: line }
  }

  let startIdx = -1
  const minIdx = Math.max(0, targetIdx - MAX_IMPORT_SPAN_SCAN)
  for (let i = targetIdx; i >= minIdx; i -= 1) {
    const candidate = lines[i] ?? ""
    if (i < targetIdx) {
      const trimmed = candidate.trim()
      if (
        trimmed.length === 0 ||
        IMPORT_FROM_CLAUSE_RE.test(candidate) ||
        SIDE_EFFECT_IMPORT_RE.test(candidate) ||
        trimmed.endsWith(";")
      ) {
        break
      }
    }
    if (IMPORT_OR_EXPORT_START_RE.test(candidate)) {
      startIdx = i
      break
    }
  }

  if (startIdx === -1) {
    return { startLine: line, endLine: line }
  }

  let endIdx = -1
  const maxIdx = Math.min(lines.length - 1, startIdx + MAX_IMPORT_SPAN_SCAN)
  for (let j = startIdx; j <= maxIdx; j += 1) {
    const candidate = lines[j] ?? ""
    if (j > startIdx && IMPORT_OR_EXPORT_START_RE.test(candidate)) {
      break
    }
    if (
      IMPORT_FROM_CLAUSE_RE.test(candidate) ||
      SIDE_EFFECT_IMPORT_RE.test(candidate) ||
      candidate.trim().endsWith(";")
    ) {
      endIdx = j
      break
    }
  }

  if (endIdx < targetIdx) {
    return { startLine: line, endLine: line }
  }

  const combined = lines.slice(startIdx, endIdx + 1).join("\n")
  if (IMPORT_FROM_CLAUSE_RE.test(combined) || SIDE_EFFECT_IMPORT_RE.test(combined)) {
    return { startLine: startIdx + 1, endLine: endIdx + 1 }
  }

  return { startLine: line, endLine: line }
}

const MAX_REEXPORT_CHAIN_DEPTH = 4
const REEXPORT_CLAUSE_RE =
  /\bexport\s+(?:type\s+)?(\*(?:\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*))?|\{([^}]*)\})\s+from\s*["'](\.[^"']+)["']/g
const REEXPORT_SPECIFIER_RE =
  /^\s*(?:type\s+)?([A-Za-z_$][A-Za-z0-9_$]*)(?:\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*))?\s*$/
const REEXPORT_CANDIDATE_SUFFIXES = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  "/index.ts",
  "/index.tsx",
  "/index.js",
] as const

const readFileForStem = (
  stem: string,
  readFileLines: FileLineReader,
): { readonly filePath: string; readonly lines: ReadonlyArray<string> } | null => {
  for (const suffix of REEXPORT_CANDIDATE_SUFFIXES) {
    const candidate = `${stem}${suffix}`
    const lines = readFileLines(candidate)
    if (lines !== null) {
      return { filePath: candidate, lines }
    }
  }
  return null
}

const addAllowedBinding = (map: Map<string, Set<string>>, stem: string, binding: string): void => {
  for (const key of [stem, `${stem}/index`]) {
    let set = map.get(key)
    if (set === undefined) {
      set = new Set()
      map.set(key, set)
    }
    set.add(binding)
  }
}

const WILDCARD_ALL = "*"
const WILDCARD_NAMED_ONLY = "*-no-default"
const isWildcardBinding = (binding: string): boolean =>
  binding === WILDCARD_ALL || binding === WILDCARD_NAMED_ONLY

const LOCAL_NAMED_EXPORT_DECL_RE =
  /\bexport\s+(?:declare\s+)?(?:async\s+)?(?:function|class|const|let|var|enum|interface|type|namespace)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/g
const LOCAL_EXPORT_LIST_RE = /\bexport\s+(?:type\s+)?\{([^}]*)\}(?!\s*from\b)/g
const LOCAL_EXPORT_DEFAULT_IDENT_RE =
  /\bexport\s+default\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:;|$|\n)/g
const LOCAL_RELATIVE_IMPORT_RE = /\bimport\s+(?:type\s+)?([^;]*?)\s+from\s*["'](\.[^"']+)["']/g

const parseLocalRelativeImports = (
  cleanedSource: string,
  baseDir: string,
): ReadonlyMap<string, { readonly nextStem: string; readonly binding: string }> => {
  const localImports = new Map<string, { readonly nextStem: string; readonly binding: string }>()
  for (const match of cleanedSource.matchAll(LOCAL_RELATIVE_IMPORT_RE)) {
    const clause = match[1]?.trim()
    const nextSpec = match[2]
    if (clause === undefined || clause.length === 0 || nextSpec === undefined) {
      continue
    }
    const nextStem = stripScriptExtension(normalizeRelativeJoin(baseDir, nextSpec))
    const braceMatch = /\{([^}]*)\}/.exec(clause)
    if (braceMatch !== null) {
      const body = braceMatch[1] ?? ""
      for (const rawEntry of body.split(",")) {
        const specMatch = REEXPORT_SPECIFIER_RE.exec(rawEntry)
        const importedName = specMatch?.[1]
        if (importedName === undefined) {
          continue
        }
        const localName = specMatch?.[2] ?? importedName
        localImports.set(localName, { nextStem, binding: importedName })
      }
      const beforeBrace = clause.slice(0, braceMatch.index).replace(/,\s*$/, "").trim()
      if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(beforeBrace)) {
        localImports.set(beforeBrace, { nextStem, binding: "default" })
      }
      continue
    }
    const starMatch = /\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(clause)
    if (starMatch?.[1] !== undefined) {
      localImports.set(starMatch[1], { nextStem, binding: WILDCARD_ALL })
      const beforeStar = clause.slice(0, starMatch.index).replace(/,\s*$/, "").trim()
      if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(beforeStar)) {
        localImports.set(beforeStar, { nextStem, binding: "default" })
      }
      continue
    }
    if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(clause)) {
      localImports.set(clause, { nextStem, binding: "default" })
    }
  }
  return localImports
}

const resolveRelativeImportTargetBindings = (params: {
  readonly importerFilePath: string
  readonly specifier: string
  readonly requestedBindings: ReadonlySet<string>
  readonly readFileLines: FileLineReader
}): ReadonlyMap<string, ReadonlySet<string>> => {
  const initialStem = stripScriptExtension(
    normalizeRelativeJoin(dirnamePosix(params.importerFilePath), params.specifier),
  )
  const allowedBindingsByStem = new Map<string, Set<string>>()
  const visited = new Set<string>()
  const queue: Array<{ readonly stem: string; readonly binding: string; readonly depth: number }> =
    []

  const enqueue = (stem: string, binding: string, depth: number): void => {
    addAllowedBinding(allowedBindingsByStem, stem, binding)
    const visitKey = `${stem}\u0000${binding}`
    if (!visited.has(visitKey)) {
      visited.add(visitKey)
      queue.push({ stem, binding, depth })
    }
  }

  for (const binding of params.requestedBindings) {
    enqueue(initialStem, binding, 0)
  }

  while (queue.length > 0) {
    const current = queue.shift()
    if (current === undefined || current.depth >= MAX_REEXPORT_CHAIN_DEPTH) {
      continue
    }
    const resolved = readFileForStem(current.stem, params.readFileLines)
    if (resolved === null) {
      continue
    }
    const cleaned = resolved.lines
      .join("\n")
      .replace(/\/\*[\s\S]*?\*\//g, " ")
      .replace(/\/\/.*$/gm, " ")
    const baseDir = dirnamePosix(resolved.filePath)
    const localImports = parseLocalRelativeImports(cleaned, baseDir)

    const explicitExports = new Set<string>()
    for (const match of cleaned.matchAll(LOCAL_NAMED_EXPORT_DECL_RE)) {
      const name = match[1]
      if (name !== undefined) {
        explicitExports.add(name)
      }
    }
    for (const match of cleaned.matchAll(LOCAL_EXPORT_DEFAULT_IDENT_RE)) {
      const localName = match[1]
      if (
        localName !== undefined &&
        (current.binding === "default" || current.binding === WILDCARD_ALL)
      ) {
        const imported = localImports.get(localName)
        if (imported !== undefined) {
          enqueue(imported.nextStem, imported.binding, current.depth + 1)
        }
      }
    }
    for (const match of cleaned.matchAll(LOCAL_EXPORT_LIST_RE)) {
      const listBody = match[1]
      if (listBody === undefined) {
        continue
      }
      for (const rawEntry of listBody.split(",")) {
        const specMatch = REEXPORT_SPECIFIER_RE.exec(rawEntry)
        const originalName = specMatch?.[1]
        if (originalName !== undefined) {
          const exportedName = specMatch?.[2] ?? originalName
          explicitExports.add(exportedName)
          const matchesRequested =
            exportedName === current.binding ||
            current.binding === WILDCARD_ALL ||
            (current.binding === WILDCARD_NAMED_ONLY && exportedName !== "default")
          if (matchesRequested) {
            const imported = localImports.get(originalName)
            if (imported !== undefined) {
              enqueue(imported.nextStem, imported.binding, current.depth + 1)
            } else {
              addAllowedBinding(allowedBindingsByStem, current.stem, originalName)
            }
          }
        }
      }
    }

    const starReexportStems: Array<string> = []
    for (const match of cleaned.matchAll(REEXPORT_CLAUSE_RE)) {
      const clause = match[1]
      const starAlias = match[2]
      const namedBody = match[3]
      const nextSpec = match[4]
      if (clause === undefined || nextSpec === undefined) {
        continue
      }
      const nextStem = stripScriptExtension(normalizeRelativeJoin(baseDir, nextSpec))
      if (clause.startsWith("*")) {
        if (starAlias !== undefined) {
          explicitExports.add(starAlias)
          if (current.binding === starAlias || isWildcardBinding(current.binding)) {
            enqueue(nextStem, WILDCARD_ALL, current.depth + 1)
          }
        } else {
          starReexportStems.push(nextStem)
        }
        continue
      }
      if (namedBody === undefined) {
        continue
      }
      for (const rawEntry of namedBody.split(",")) {
        const specMatch = REEXPORT_SPECIFIER_RE.exec(rawEntry)
        const originalName = specMatch?.[1]
        if (originalName === undefined) {
          continue
        }
        const exportedName = specMatch?.[2] ?? originalName
        explicitExports.add(exportedName)
        const matchesRequested =
          exportedName === current.binding ||
          current.binding === WILDCARD_ALL ||
          (current.binding === WILDCARD_NAMED_ONLY && exportedName !== "default")
        if (matchesRequested) {
          enqueue(nextStem, originalName, current.depth + 1)
        }
      }
    }

    if (
      current.binding !== "default" &&
      (isWildcardBinding(current.binding) || !explicitExports.has(current.binding))
    ) {
      const forwardedBinding = isWildcardBinding(current.binding)
        ? WILDCARD_NAMED_ONLY
        : current.binding
      for (const nextStem of starReexportStems) {
        enqueue(nextStem, forwardedBinding, current.depth + 1)
      }
    }
  }

  return allowedBindingsByStem
}

const DEFAULT_OR_NAMESPACE_IMPORT_RE =
  /^\s*import\s+(?:type\s+)?(?:[A-Za-z_$][A-Za-z0-9_$]*|\*\s+as\s+[A-Za-z_$][A-Za-z0-9_$]*)\s*(?:,|\bfrom\b)|\bdefault\s+as\s+[A-Za-z_$][A-Za-z0-9_$]*/

const isDefaultExportedSymbol = (
  row: RawCallSiteRow,
  readFileLines: FileLineReader,
): boolean | null => {
  const lines = readFileLines(row.node.filePath)
  if (lines === null) {
    return null
  }
  const startLineText = lines[row.node.startLine - 1] ?? ""
  if (/\bexport\s+default\b/.test(startLineText)) {
    return true
  }
  const escapedName = row.node.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const defaultExportRefRe = new RegExp(`\\bexport\\s+default\\s+${escapedName}\\b`)
  if (lines.some((line) => defaultExportRefRe.test(line))) {
    return true
  }
  return false
}

const isNamedExportedSymbol = (row: RawCallSiteRow, readFileLines: FileLineReader): boolean => {
  const lines = readFileLines(row.node.filePath)
  if (lines === null) {
    return false
  }
  const startLineText = lines[row.node.startLine - 1] ?? ""
  if (/\bexport\s+(?!default\b)/.test(startLineText)) {
    return true
  }
  const cleaned = lines
    .join("\n")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\/\/.*$/gm, " ")
  for (const match of cleaned.matchAll(LOCAL_EXPORT_LIST_RE)) {
    const listBody = match[1]
    if (listBody === undefined) {
      continue
    }
    for (const rawEntry of listBody.split(",")) {
      const specMatch = REEXPORT_SPECIFIER_RE.exec(rawEntry)
      const originalName = specMatch?.[1]
      const exportedName = specMatch?.[2] ?? originalName
      if (originalName === row.node.name && exportedName !== "default") {
        return true
      }
    }
  }
  return false
}

const filterLinelessRowsForStatement = (params: {
  readonly rows: ReadonlyArray<RawCallSiteRow>
  readonly importerFilePath: string
  readonly spanText: string
  readonly identifiers: ReadonlySet<string>
  readonly readFileLines: FileLineReader
  readonly allowDefaultFallback: boolean
}): ReadonlyArray<RawCallSiteRow> => {
  if (params.rows.length === 0) {
    return []
  }

  const specifier = IMPORT_SPECIFIER_CAPTURE_RE.exec(params.spanText)?.[1] ?? null
  if (specifier?.startsWith(".")) {
    const requestedBindings = new Set<string>(params.identifiers)
    const wantsDefaultOrNamespace =
      params.allowDefaultFallback && DEFAULT_OR_NAMESPACE_IMPORT_RE.test(params.spanText)
    if (wantsDefaultOrNamespace) {
      if (/\*\s+as\s+[A-Za-z_$][A-Za-z0-9_$]*/.test(params.spanText)) {
        requestedBindings.add(WILDCARD_ALL)
      } else {
        requestedBindings.add("default")
      }
    }
    if (/^\s*export\s+(?:type\s+)?\*\s+from\b/.test(params.spanText)) {
      requestedBindings.add(WILDCARD_NAMED_ONLY)
    } else if (
      /^\s*export\s+(?:type\s+)?\*\s+as\s+[A-Za-z_$][A-Za-z0-9_$]*\s+from\b/.test(params.spanText)
    ) {
      requestedBindings.add(WILDCARD_ALL)
    }
    if (requestedBindings.size === 0) {
      return []
    }

    const allowedBindingsByStem = resolveRelativeImportTargetBindings({
      importerFilePath: params.importerFilePath,
      specifier,
      requestedBindings,
      readFileLines: params.readFileLines,
    })

    const namedMatches: Array<RawCallSiteRow> = []
    const defaultMatches: Array<RawCallSiteRow> = []
    const unknownDefaultMatches: Array<RawCallSiteRow> = []

    for (const row of params.rows) {
      const targetStem = stripScriptExtension(row.node.filePath.replaceAll("\\", "/"))
      const allowedNames = allowedBindingsByStem.get(targetStem)
      if (allowedNames === undefined) {
        continue
      }
      if (allowedNames.has(WILDCARD_ALL) || allowedNames.has(row.node.name)) {
        namedMatches.push(row)
        continue
      }
      if (
        allowedNames.has(WILDCARD_NAMED_ONLY) &&
        (isDefaultExportedSymbol(row, params.readFileLines) !== true ||
          isNamedExportedSymbol(row, params.readFileLines))
      ) {
        namedMatches.push(row)
        continue
      }
      if (allowedNames.has("default")) {
        const isDefault = isDefaultExportedSymbol(row, params.readFileLines)
        if (isDefault === true) {
          defaultMatches.push(row)
        } else if (isDefault === null) {
          unknownDefaultMatches.push(row)
        }
      }
    }

    if (defaultMatches.length > 0) {
      return [...namedMatches, ...defaultMatches]
    }
    return [...namedMatches, ...unknownDefaultMatches]
  }

  const byName = params.rows.filter((row) => params.identifiers.has(row.node.name))
  if (byName.length === 0) {
    return []
  }

  const filesByName = new Map<string, Set<string>>()
  for (const row of byName) {
    let files = filesByName.get(row.node.name)
    if (files === undefined) {
      files = new Set()
      filesByName.set(row.node.name, files)
    }
    files.add(row.node.filePath)
  }
  return byName.filter((row) => (filesByName.get(row.node.name)?.size ?? 0) === 1)
}

const filterTopLevelCalleeRows = (params: {
  readonly rows: ReadonlyArray<RawCallSiteRow>
  readonly filePath: string
  readonly line: number
  readonly readFileLines: (filePath: string) => ReadonlyArray<string> | null
}): ReadonlyArray<RawCallSiteRow> => {
  const sourceLines = params.readFileLines(params.filePath)
  if (sourceLines === null) {
    return params.rows.filter((row) =>
      row.edges.some(
        (edge) => edge.line !== undefined && edge.line !== null && edge.line === params.line,
      ),
    )
  }

  const span = findImportStatementSpan(sourceLines, params.line)
  const spanText = sourceLines.slice(span.startLine - 1, span.endLine).join("\n")
  const isImportStatement =
    IMPORT_FROM_CLAUSE_RE.test(spanText) || SIDE_EFFECT_IMPORT_RE.test(spanText)
  const lineText = sourceLines[params.line - 1] ?? ""
  const lineIdentifiers = extractIdentifierTokens(lineText, isImportStatement)
  const isMultiLineSpecifierLine =
    span.endLine > span.startLine &&
    !IMPORT_OR_EXPORT_START_RE.test(lineText) &&
    !IMPORT_FROM_CLAUSE_RE.test(lineText)

  const inSpanRows: Array<RawCallSiteRow> = []
  const linelessRows: Array<RawCallSiteRow> = []

  for (const row of params.rows) {
    const edgeLines = row.edges
      .map((edge) => edge.line)
      .filter((line): line is number => line !== undefined && line !== null)
    if (edgeLines.length === 0) {
      linelessRows.push(row)
    } else if (edgeLines.some((line) => line >= span.startLine && line <= span.endLine)) {
      inSpanRows.push(row)
    }
  }

  const inSpanNamed = inSpanRows.filter((row) => lineIdentifiers.has(row.node.name))
  const linelessNamed = filterLinelessRowsForStatement({
    rows: linelessRows,
    importerFilePath: params.filePath,
    spanText,
    identifiers: lineIdentifiers,
    readFileLines: params.readFileLines,
    allowDefaultFallback: !isMultiLineSpecifierLine,
  })

  if (inSpanRows.length > 0) {
    if (isMultiLineSpecifierLine && inSpanNamed.length > 0) {
      return [...inSpanNamed, ...linelessNamed]
    }
    const namedIds = new Set(inSpanNamed.map((row) => row.node.id))
    const remainingInSpan = inSpanRows.filter((row) => !namedIds.has(row.node.id))
    return [...inSpanNamed, ...remainingInSpan, ...linelessNamed]
  }

  if (linelessNamed.length > 0) {
    return linelessNamed
  }

  if (linelessRows.length > 0) {
    const spanIdentifiers = extractIdentifierTokens(spanText, isImportStatement)
    return filterLinelessRowsForStatement({
      rows: linelessRows,
      importerFilePath: params.filePath,
      spanText,
      identifiers: spanIdentifiers,
      readFileLines: params.readFileLines,
      allowDefaultFallback: true,
    })
  }

  return []
}

export const mapCalleeRows = (params: {
  readonly rows: ReadonlyArray<RawCallSiteRow>
  readonly selfId: string
  readonly limit?: number | undefined
  readonly includeSignatures?: boolean | undefined
  readonly includeDocstrings?: boolean | undefined
  readonly scopeToLine: number | null
}): ReadonlyArray<CalleeEdge> => {
  const out: Array<CalleeEdge> = []
  for (const row of params.rows) {
    if (row.node.id === params.selfId) {
      continue
    }
    const rels = Array.from(new Set(row.edges.map((e) => e.kind)))
    const relationships = rels.length > 0 ? rels : ["calls"]
    const callLines = Array.from(
      new Set(
        row.edges
          .map((e) => e.line)
          .filter((line): line is number => line !== undefined && line !== null),
      ),
    ).sort((a, b) => a - b)

    if (params.scopeToLine !== null) {
      const targetLine = params.scopeToLine
      const touchesLine = callLines.some((line) => Math.abs(line - targetLine) <= 1)
      if (!touchesLine) {
        continue
      }
    }

    const docstring =
      params.includeDocstrings === true ? extractCalleeDocstring(row.node.docstring) : undefined

    out.push(
      new CalleeEdge({
        symbolName: row.node.name,
        kind: row.node.kind,
        filePath: row.node.filePath,
        startLine: row.node.startLine,
        callLines,
        relationships,
        signature: params.includeSignatures === false ? null : (row.node.signature ?? null),
        ...(docstring !== undefined && docstring !== null ? { docstring } : {}),
      }),
    )
  }
  return params.limit !== undefined && params.limit > 0 ? out.slice(0, params.limit) : out
}

export const rankNearbySchemas = (params: {
  readonly filePath: string
  readonly enclosingSymbol: SymbolRef | null
  readonly importedFiles: ReadonlySet<string>
  readonly baseSchemaNodes: ReadonlyArray<RawGraphNode>
  readonly callerTypeNodes: ReadonlyArray<RawGraphNode>
  readonly callerTypeCounts: ReadonlyMap<string, number>
  readonly allowedScopes?: ReadonlyArray<SchemaProximity> | undefined
  readonly limit?: number | undefined
}): ReadonlyArray<SchemaCandidate> => {
  const fileDir = dirnamePosix(params.filePath)
  const scopeSet = new Set<SchemaProximity>(
    params.allowedScopes !== undefined && params.allowedScopes.length > 0
      ? params.allowedScopes
      : DEFAULT_NEARBY_TYPE_SCOPES,
  )
  const focalTokens = new Set<string>([
    ...tokenizeIdentifier(params.filePath),
    ...(params.enclosingSymbol !== null ? tokenizeIdentifier(params.enclosingSymbol.name) : []),
    ...(params.enclosingSymbol?.memberName !== undefined &&
    params.enclosingSymbol.memberName !== null
      ? tokenizeIdentifier(params.enclosingSymbol.memberName)
      : []),
  ])

  const ranked: Array<{
    readonly candidate: SchemaCandidate
    readonly callerRefCount: number
    readonly overlap: number
  }> = []
  const seenIds = new Set<string>()

  const considerNode = (node: RawGraphNode, allowCallerType: boolean): void => {
    if (params.enclosingSymbol !== null && node.id === params.enclosingSymbol.id) {
      return
    }
    if (seenIds.has(node.id)) {
      return
    }

    const callerRefCount = allowCallerType ? (params.callerTypeCounts.get(node.id) ?? 0) : 0
    const nodeDir = dirnamePosix(node.filePath)
    const nodeTokens = tokenizeIdentifier(node.name)
    let overlap = 0
    for (const tok of nodeTokens) {
      if (focalTokens.has(tok)) {
        overlap += 1
      }
    }

    let proximity: SchemaProximity | null = null
    if (callerRefCount > 0 && scopeSet.has("caller-type")) {
      proximity = "caller-type"
    } else if (node.filePath === params.filePath) {
      proximity = "same-file"
    } else if (params.importedFiles.has(node.filePath)) {
      proximity = "imported"
    } else if (nodeDir === fileDir && overlap > 0) {
      proximity = "sibling"
    } else if (overlap > 0) {
      proximity = "repo"
    }

    if (proximity === null || !scopeSet.has(proximity)) {
      return
    }

    seenIds.add(node.id)
    ranked.push({
      candidate: new SchemaCandidate({
        name: node.name,
        kind: node.kind,
        filePath: node.filePath,
        startLine: node.startLine,
        signature: node.signature ?? null,
        proximity,
      }),
      callerRefCount,
      overlap,
    })
  }

  for (const node of params.callerTypeNodes) {
    considerNode(node, true)
  }
  for (const node of params.baseSchemaNodes) {
    considerNode(node, true)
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

  return ranked.slice(0, params.limit ?? 6).map((item) => item.candidate)
}

const NON_CALLER_NODE_KINDS: ReadonlySet<string> = new Set(["file", "import", "property"])
const NON_CALLER_EDGE_KINDS: ReadonlySet<string> = new Set(["contains"])
const MAX_TRANSITIVE_CALLERS = 5

export const mapTransitiveCallers = (params: {
  readonly impact: RawImpactGraph | undefined
  readonly callerRows: ReadonlyArray<RawCallSiteRow>
  readonly selfId: string
  readonly targetFilePath: string
  readonly memberName?: string | null | undefined
  readonly readFileLines?: FileLineReader | undefined
}): {
  readonly transitiveCallers: ReadonlyArray<TransitiveCallerEdge>
  readonly totalTransitiveProdCallers: number
} => {
  if (params.impact === undefined) {
    return { transitiveCallers: [], totalTransitiveProdCallers: 0 }
  }
  const memberName = params.memberName ?? null
  const oneHop = new Map<string, RawGraphNode>()
  for (const row of params.callerRows) {
    if (
      row.node.id === params.selfId ||
      NON_CALLER_NODE_KINDS.has(row.node.kind) ||
      isTestFilePath(row.node.filePath)
    ) {
      continue
    }
    if (
      memberName !== null &&
      params.readFileLines !== undefined &&
      !callerUsesMember(row.node, memberName, params.readFileLines)
    ) {
      continue
    }
    oneHop.set(row.node.id, row.node)
  }
  const nodesById = new Map(params.impact.nodes.map((n) => [n.id, n] as const))
  const found = new Map<
    string,
    {
      readonly node: RawImpactGraph["nodes"][number]
      readonly via: string
      readonly rels: Set<string>
    }
  >()
  for (const edge of params.impact.edges) {
    const via = oneHop.get(edge.target)
    if (via === undefined || NON_CALLER_EDGE_KINDS.has(edge.kind)) {
      continue
    }
    const u = nodesById.get(edge.source)
    if (
      u === undefined ||
      u.id === params.selfId ||
      oneHop.has(u.id) ||
      NON_CALLER_NODE_KINDS.has(u.kind) ||
      isTestFilePath(u.filePath)
    ) {
      continue
    }
    const existing = found.get(u.id)
    if (existing !== undefined) {
      existing.rels.add(edge.kind)
    } else {
      found.set(u.id, { node: u, via: via.name, rels: new Set([edge.kind]) })
    }
  }
  const sorted = Array.from(found.values()).sort((a, b) => {
    const aCross = a.node.filePath !== params.targetFilePath ? 0 : 1
    const bCross = b.node.filePath !== params.targetFilePath ? 0 : 1
    return (
      aCross - bCross ||
      a.node.filePath.localeCompare(b.node.filePath) ||
      a.node.startLine - b.node.startLine
    )
  })
  return {
    transitiveCallers: sorted.slice(0, MAX_TRANSITIVE_CALLERS).map(
      (entry) =>
        new TransitiveCallerEdge({
          symbolName: entry.node.name,
          kind: entry.node.kind,
          filePath: entry.node.filePath,
          startLine: entry.node.startLine,
          viaSymbol: entry.via,
          relationships: Array.from(entry.rels),
        }),
    ),
    totalTransitiveProdCallers: sorted.length,
  }
}

const MAX_UNLINKED_TOTAL = 25
const MAX_UNLINKED_CALL_SITES = 5
const CALL_LIKE_REFERENCE_KINDS: ReadonlySet<string> = new Set([
  "calls",
  "instantiates",
  "function_ref",
])
const RUNTIME_NAMESPACE_PREFIXES: ReadonlyArray<string> = [
  "Object.",
  "Array.",
  "String.",
  "Number.",
  "Promise.",
  "Math.",
  "JSON.",
  "Map.",
  "Set.",
  "Date.",
  "RegExp.",
  "Error.",
  "Reflect.",
  "Console.",
  "console.",
  "process.",
  "Buffer.",
  "Schema.",
  "Effect.",
  "Option.",
  "Layer.",
  "Stream.",
  "Path.",
  "FileSystem.",
  "fs.",
  "path.",
]

export const resolveUnlinkedLookupName = (enclosing: SymbolRef | null): string | null => {
  if (enclosing === null) {
    return null
  }
  if (PASSIVE_TYPE_KINDS.has(enclosing.kind)) {
    return enclosing.memberName ?? null
  }
  return enclosing.name
}

export const mapUnlinkedCallSites = (params: {
  readonly group: RawUnlinkedGroup | undefined
  readonly selfId: string
}): {
  readonly unlinkedCallSites: ReadonlyArray<UnlinkedReference>
  readonly totalUnlinkedCallSites: number
} => {
  const group = params.group
  if (group === undefined || group.total > MAX_UNLINKED_TOTAL) {
    return { unlinkedCallSites: [], totalUnlinkedCallSites: 0 }
  }
  const byKey = new Map<string, (typeof group.refs)[number]>()
  for (const ref of group.refs) {
    if (
      ref.fromNodeId === params.selfId ||
      !CALL_LIKE_REFERENCE_KINDS.has(ref.referenceKind) ||
      isTestFilePath(ref.filePath) ||
      RUNTIME_NAMESPACE_PREFIXES.some((prefix) => ref.referenceName.startsWith(prefix))
    ) {
      continue
    }
    const key = `${ref.filePath}:${ref.line}:${ref.referenceName}`
    if (!byKey.has(key)) {
      byKey.set(key, ref)
    }
  }
  const sorted = Array.from(byKey.values()).sort(
    (a, b) => a.filePath.localeCompare(b.filePath) || a.line - b.line,
  )
  return {
    unlinkedCallSites: sorted.slice(0, MAX_UNLINKED_CALL_SITES).map(
      (ref) =>
        new UnlinkedReference({
          referenceName: ref.referenceName,
          referenceKind: ref.referenceKind,
          filePath: ref.filePath,
          line: ref.line,
        }),
    ),
    totalUnlinkedCallSites: sorted.length,
  }
}

const MAX_SYMBOL_HEADER_COMMENT_LINES = 15
const MAX_FILE_HEADER_LINES = 25
const MAX_RATIONALE_TEXT_LENGTH = 200
const MAX_RATIONALE_NOTES = 6
const RATIONALE_TAG_PATTERN = /\b(WHY|NOTE|IMPORTANT|RATIONALE|HACK|INVARIANT)\s*:\s*(.*)$/i
const DOC_REF_PATTERN = /\b(ADR|RFC)[- ]?(\d{1,5})\b/g

interface ScannedCommentLine {
  readonly kind: "shebang" | "blank" | "comment" | "code"
  readonly commentText: string
}

const REGEX_PRECEDING_KEYWORDS: ReadonlySet<string> = new Set([
  "return",
  "case",
  "default",
  "throw",
  "in",
  "of",
  "typeof",
  "void",
  "delete",
  "yield",
  "await",
  "else",
  "do",
  "new",
  "instanceof",
])
const CONTROL_FLOW_PAREN_KEYWORDS: ReadonlySet<string> = new Set(["if", "while", "for", "with"])

const isIdentStartCode = (code: number): boolean =>
  (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36
const isDigitCode = (code: number): boolean => code >= 48 && code <= 57
const isIdentPartCode = (code: number): boolean => isIdentStartCode(code) || isDigitCode(code)
const isJsxTagPartCode = (code: number): boolean =>
  isIdentPartCode(code) || code === 46 || code === 45 || code === 58
const isNumberPartCode = (code: number): boolean => isIdentPartCode(code) || code === 46
const isWhitespace = (ch: string): boolean => ch === " " || ch === "\t" || ch === "\r"

const JSX_FILE_PATTERN = /\.[cm]?[jt]sx$/i
const TSX_NON_TAG_KEYWORDS: ReadonlySet<string> = new Set(["const", "in", "out"])

type LexFrame =
  | { readonly kind: "code" }
  | { readonly kind: "block-comment"; readonly jsxComment: boolean }
  | { readonly kind: "string"; readonly quote: "'" | '"'; readonly isJsxAttr: boolean }
  | { readonly kind: "template" }
  | { readonly kind: "template-expr"; braceDepth: number }
  | { readonly kind: "jsx-tag"; angleDepth: number }
  | { readonly kind: "jsx-text" }
  | { readonly kind: "jsx-expr"; braceDepth: number }

const scannedCommentCacheCode = new WeakMap<
  ReadonlyArray<string>,
  ReadonlyArray<ScannedCommentLine>
>()
const scannedCommentCacheJsx = new WeakMap<
  ReadonlyArray<string>,
  ReadonlyArray<ScannedCommentLine>
>()

const tryAdvanceJsxOpen = (
  line: string,
  ltIndex: number,
  stack: Array<LexFrame>,
): number | null => {
  const len = line.length
  const next = line.charAt(ltIndex + 1)
  if (next === ">") {
    stack.push({ kind: "jsx-text" })
    return ltIndex + 2
  }
  if (!isIdentStartCode(line.charCodeAt(ltIndex + 1))) {
    return null
  }
  let j = ltIndex + 2
  while (j < len && isJsxTagPartCode(line.charCodeAt(j))) {
    j += 1
  }
  const tagName = line.slice(ltIndex + 1, j)
  if (TSX_NON_TAG_KEYWORDS.has(tagName)) {
    return null
  }
  const after = line.charAt(j)
  if (after === ",") {
    return null
  }
  if (after === ">") {
    stack.push({ kind: "jsx-text" })
    return j + 1
  }
  if (after === "/" && line.charAt(j + 1) === ">") {
    return j + 2
  }
  if (j < len && !isWhitespace(after) && after !== "<") {
    return null
  }
  let k = j
  while (k < len && isWhitespace(line.charAt(k))) {
    k += 1
  }
  const nextTokenChar = line.charAt(k)
  if (nextTokenChar === "=" || nextTokenChar === ",") {
    return null
  }
  if (line.startsWith("extends", k)) {
    const afterExtends = k + 7
    if (afterExtends === len || isWhitespace(line.charAt(afterExtends))) {
      return null
    }
  }
  stack.push({ kind: "jsx-tag", angleDepth: 0 })
  return j
}

export const scanCommentLines = (
  fileLines: ReadonlyArray<string>,
  options?: { readonly jsx?: boolean | undefined },
): ReadonlyArray<ScannedCommentLine> => {
  const allowJsx = options?.jsx === true
  const cache = allowJsx ? scannedCommentCacheJsx : scannedCommentCacheCode
  const cached = cache.get(fileLines)
  if (cached !== undefined) {
    return cached
  }

  const stack: Array<LexFrame> = [{ kind: "code" }]
  const parenControlFlowStack: Array<boolean> = []
  let canStartRegex = true
  let lastWord = ""
  let afterDot = false
  const result: Array<ScannedCommentLine> = []

  const topFrame = (): LexFrame => stack[stack.length - 1] ?? { kind: "code" }

  for (let lineIdx = 0; lineIdx < fileLines.length; lineIdx += 1) {
    const line = fileLines[lineIdx] ?? ""
    if (lineIdx === 0 && line.startsWith("#!")) {
      result.push({ kind: "shebang", commentText: "" })
      continue
    }

    let i = 0
    const len = line.length
    let hasCode = false
    let hasComment = false
    let lineEndedWithBackslash = false
    const commentChunks: Array<string> = []

    const initialKind = topFrame().kind
    if (initialKind === "template" || initialKind === "string") {
      hasCode = true
    } else if (initialKind === "block-comment") {
      hasComment = true
    }

    while (i < len) {
      const frame = topFrame()

      if (frame.kind === "string") {
        const ch = line.charAt(i)
        if (!frame.isJsxAttr && ch === "\\") {
          if (i + 1 >= len) {
            lineEndedWithBackslash = true
            i = len
            break
          }
          i += 2
          continue
        }
        if (ch === frame.quote) {
          stack.pop()
          canStartRegex = false
          i += 1
          continue
        }
        i += 1
        continue
      }

      if (frame.kind === "block-comment") {
        const closeIdx = line.indexOf("*/", i)
        if (closeIdx === -1) {
          const piece = line
            .slice(i)
            .trim()
            .replace(/^\*+\s*/, "")
            .trim()
          if (piece.length > 0) {
            commentChunks.push(piece)
          }
          i = len
          break
        }
        const piece = line
          .slice(i, closeIdx)
          .trim()
          .replace(/^\*+\s*/, "")
          .trim()
        if (piece.length > 0) {
          commentChunks.push(piece)
        }
        i = closeIdx + 2
        stack.pop()
        if (frame.jsxComment) {
          let j = i
          while (j < len && isWhitespace(line.charAt(j))) {
            j += 1
          }
          if (j < len && line.charAt(j) === "}") {
            i = j + 1
          }
        }
        continue
      }

      if (frame.kind === "template") {
        const ch = line.charAt(i)
        if (ch === "\\") {
          i += 2
          continue
        }
        if (ch === "`") {
          stack.pop()
          canStartRegex = false
          i += 1
          continue
        }
        if (ch === "$" && line.charAt(i + 1) === "{") {
          stack.push({ kind: "template-expr", braceDepth: 1 })
          canStartRegex = true
          i += 2
          continue
        }
        i += 1
        continue
      }

      if (frame.kind === "jsx-text") {
        const ch = line.charAt(i)
        if (isWhitespace(ch)) {
          i += 1
          continue
        }
        if (ch === "{") {
          if (!hasCode) {
            let j = i + 1
            while (j < len && isWhitespace(line.charAt(j))) {
              j += 1
            }
            if (line.charAt(j) === "/" && line.charAt(j + 1) === "*") {
              hasComment = true
              stack.push({ kind: "block-comment", jsxComment: true })
              i = j + 2
              continue
            }
          }
          hasCode = true
          stack.push({ kind: "jsx-expr", braceDepth: 1 })
          canStartRegex = true
          i += 1
          continue
        }
        if (ch === "<") {
          hasCode = true
          if (line.charAt(i + 1) === "/") {
            const closeIdx = line.indexOf(">", i + 2)
            i = closeIdx === -1 ? len : closeIdx + 1
            stack.pop()
            canStartRegex = false
            continue
          }
          const nextIndex = tryAdvanceJsxOpen(line, i, stack)
          if (nextIndex !== null) {
            i = nextIndex
            canStartRegex = false
            continue
          }
          i += 1
          continue
        }
        hasCode = true
        i += 1
        continue
      }

      if (frame.kind === "jsx-tag") {
        const ch = line.charAt(i)
        if (isWhitespace(ch)) {
          i += 1
          continue
        }
        if (ch === "/" && line.charAt(i + 1) === "/") {
          hasComment = true
          const piece = line
            .slice(i + 2)
            .replace(/^\/+\s*/, "")
            .trim()
          if (piece.length > 0) {
            commentChunks.push(piece)
          }
          i = len
          break
        }
        if (ch === "/" && line.charAt(i + 1) === "*") {
          hasComment = true
          stack.push({ kind: "block-comment", jsxComment: false })
          i += 2
          continue
        }
        hasCode = true
        if (ch === "'" || ch === '"') {
          stack.push({ kind: "string", quote: ch, isJsxAttr: true })
          i += 1
          continue
        }
        if (frame.angleDepth === 0 && ch === ",") {
          // Bare comma at top level of `<...>` indicates a TSX generic parameter list, not a JSX tag.
          stack.pop()
          canStartRegex = true
          lastWord = ""
          i += 1
          continue
        }
        if (ch === "{") {
          stack.push({ kind: "jsx-expr", braceDepth: 1 })
          canStartRegex = true
          lastWord = ""
          i += 1
          continue
        }
        if (ch === "<") {
          frame.angleDepth += 1
          i += 1
          continue
        }
        if (frame.angleDepth === 0 && ch === "/" && line.charAt(i + 1) === ">") {
          stack.pop()
          canStartRegex = false
          i += 2
          continue
        }
        if (ch === ">") {
          if (frame.angleDepth > 0) {
            frame.angleDepth -= 1
          } else {
            stack.pop()
            stack.push({ kind: "jsx-text" })
          }
          i += 1
          continue
        }
        i += 1
        continue
      }

      const ch = line.charAt(i)
      if (isWhitespace(ch)) {
        i += 1
        continue
      }

      if (ch === "/" && line.charAt(i + 1) === "/") {
        hasComment = true
        const piece = line
          .slice(i + 2)
          .replace(/^\/+\s*/, "")
          .trim()
        if (piece.length > 0) {
          commentChunks.push(piece)
        }
        i = len
        break
      }

      if (ch === "/" && line.charAt(i + 1) === "*") {
        hasComment = true
        stack.push({ kind: "block-comment", jsxComment: false })
        i += 2
        continue
      }

      if (ch === "{" && !hasCode) {
        let j = i + 1
        while (j < len && isWhitespace(line.charAt(j))) {
          j += 1
        }
        if (line.charAt(j) === "/" && line.charAt(j + 1) === "*") {
          hasComment = true
          stack.push({ kind: "block-comment", jsxComment: true })
          i = j + 2
          continue
        }
      }

      hasCode = true

      if (ch === "'" || ch === '"') {
        lastWord = ""
        afterDot = false
        stack.push({ kind: "string", quote: ch, isJsxAttr: false })
        i += 1
        continue
      }

      if (ch === "`") {
        lastWord = ""
        afterDot = false
        stack.push({ kind: "template" })
        i += 1
        continue
      }

      if (allowJsx && ch === "<" && canStartRegex) {
        const nextIndex = tryAdvanceJsxOpen(line, i, stack)
        if (nextIndex !== null) {
          lastWord = ""
          afterDot = false
          i = nextIndex
          canStartRegex = false
          continue
        }
      }

      if (ch === "/" && canStartRegex) {
        let j = i + 1
        let inCharClass = false
        let closed = false
        while (j < len) {
          const inner = line.charAt(j)
          if (inner === "\\") {
            j += 2
            continue
          }
          if (inner === "[") {
            inCharClass = true
            j += 1
            continue
          }
          if (inner === "]") {
            inCharClass = false
            j += 1
            continue
          }
          if (inner === "/" && !inCharClass) {
            j += 1
            closed = true
            break
          }
          j += 1
        }
        lastWord = ""
        afterDot = false
        if (closed) {
          i = j
          canStartRegex = false
          continue
        }
        i += 1
        canStartRegex = true
        continue
      }

      if (
        (ch === "+" && line.charAt(i + 1) === "+") ||
        (ch === "-" && line.charAt(i + 1) === "-")
      ) {
        lastWord = ""
        afterDot = false
        // Postfix ++/-- preserves !canStartRegex; prefix ++/-- preserves canStartRegex.
        i += 2
        continue
      }

      if (ch === "!" && line.charAt(i + 1) !== "=") {
        lastWord = ""
        afterDot = false
        // Postfix TS non-null assertion `x!` preserves !canStartRegex; prefix `!x` preserves canStartRegex.
        i += 1
        continue
      }

      if (ch === "#" && isIdentStartCode(line.charCodeAt(i + 1))) {
        lastWord = ""
        afterDot = false
        i += 2
        while (i < len && isIdentPartCode(line.charCodeAt(i))) {
          i += 1
        }
        canStartRegex = false
        continue
      }

      if (ch === "(") {
        parenControlFlowStack.push(CONTROL_FLOW_PAREN_KEYWORDS.has(lastWord))
        lastWord = ""
        afterDot = false
        canStartRegex = true
        i += 1
        continue
      }

      if (ch === ")") {
        lastWord = ""
        afterDot = false
        canStartRegex = parenControlFlowStack.pop() === true
        i += 1
        continue
      }

      if (ch === "{") {
        lastWord = ""
        afterDot = false
        if (frame.kind === "template-expr" || frame.kind === "jsx-expr") {
          frame.braceDepth += 1
        }
        canStartRegex = true
        i += 1
        continue
      }

      if (ch === "}") {
        lastWord = ""
        afterDot = false
        if (frame.kind === "template-expr" || frame.kind === "jsx-expr") {
          if (frame.braceDepth > 1) {
            frame.braceDepth -= 1
            canStartRegex = true
          } else {
            stack.pop()
            canStartRegex = false
          }
        } else {
          canStartRegex = true
        }
        i += 1
        continue
      }

      const code = line.charCodeAt(i)
      if (isIdentStartCode(code)) {
        const start = i
        i += 1
        while (i < len && isIdentPartCode(line.charCodeAt(i))) {
          i += 1
        }
        const word = line.slice(start, i)
        if (afterDot) {
          lastWord = ""
          canStartRegex = false
          afterDot = false
        } else {
          lastWord = word
          canStartRegex = REGEX_PRECEDING_KEYWORDS.has(word)
        }
        continue
      }

      if (isDigitCode(code)) {
        lastWord = ""
        afterDot = false
        i += 1
        while (i < len && isNumberPartCode(line.charCodeAt(i))) {
          i += 1
        }
        canStartRegex = false
        continue
      }

      if (ch === "." && line.charAt(i + 1) === "." && line.charAt(i + 2) === ".") {
        lastWord = ""
        afterDot = false
        canStartRegex = true
        i += 3
        continue
      }

      lastWord = ""
      afterDot = ch === "."
      canStartRegex = ch !== "]"
      i += 1
    }

    const endingFrame = topFrame()
    if (endingFrame.kind === "string" && !endingFrame.isJsxAttr && !lineEndedWithBackslash) {
      stack.pop()
    }

    if (hasCode) {
      result.push({ kind: "code", commentText: "" })
    } else if (hasComment) {
      result.push({ kind: "comment", commentText: commentChunks.join(" ").trim() })
    } else {
      result.push({ kind: "blank", commentText: "" })
    }
  }

  cache.set(fileLines, result)
  return result
}

const clipText = (text: string): string =>
  text.length > MAX_RATIONALE_TEXT_LENGTH
    ? `${text.slice(0, MAX_RATIONALE_TEXT_LENGTH - 1)}…`
    : text

const normalizeDocRef = (prefix: string, digits: string): string =>
  prefix.toUpperCase() === "ADR" ? `ADR-${digits.padStart(4, "0")}` : `RFC-${digits}`

export const extractRationaleNotes = (
  fileLines: ReadonlyArray<string> | null,
  enclosingSymbol: SymbolRef | null,
  filePath?: string | undefined,
): ReadonlyArray<RationaleNote> => {
  if (fileLines === null) {
    return []
  }
  const resolvedPath = filePath ?? enclosingSymbol?.filePath
  const scanned = scanCommentLines(fileLines, {
    jsx: resolvedPath !== undefined && JSX_FILE_PATTERN.test(resolvedPath),
  })
  const scannedAt = (lineNo: number): ScannedCommentLine | undefined => scanned[lineNo - 1]
  const scoped: Array<{
    readonly line: number
    readonly scope: "symbol" | "file"
    readonly text: string
  }> = []
  const seenLines = new Set<number>()
  const addLine = (line: number, scope: "symbol" | "file"): void => {
    const entry = scannedAt(line)
    if (!seenLines.has(line) && entry !== undefined && entry.kind === "comment") {
      seenLines.add(line)
      if (entry.commentText.length > 0) {
        scoped.push({ line, scope, text: entry.commentText })
      }
    }
  }

  if (enclosingSymbol !== null) {
    const headerStart = Math.max(1, enclosingSymbol.startLine - MAX_SYMBOL_HEADER_COMMENT_LINES)
    let first = enclosingSymbol.startLine
    while (first - 1 >= headerStart && scannedAt(first - 1)?.kind === "comment") {
      first -= 1
    }
    const last = Math.min(fileLines.length, enclosingSymbol.endLine)
    for (let line = first; line <= last; line += 1) {
      addLine(line, "symbol")
    }
  }
  for (let line = 1; line <= Math.min(fileLines.length, MAX_FILE_HEADER_LINES); line += 1) {
    const entry = scannedAt(line)
    if (entry === undefined || entry.kind === "code") {
      break
    }
    if (entry.kind === "comment") {
      addLine(line, "file")
    }
  }

  const notes: Array<RationaleNote> = []
  const seenNotes = new Set<string>()
  const pushNote = (note: RationaleNote, dedupeKey: string): void => {
    if (!seenNotes.has(dedupeKey)) {
      seenNotes.add(dedupeKey)
      notes.push(note)
    }
  }
  for (const { line, scope, text } of scoped) {
    const tagMatch = RATIONALE_TAG_PATTERN.exec(text)
    const tag = tagMatch?.[1]
    if (tag !== undefined) {
      const body = clipText((tagMatch?.[2] ?? "").trim() || text)
      const upperTag = tag.toUpperCase()
      pushNote(
        new RationaleNote({ kind: "rationale", tag: upperTag, text: body, line, scope }),
        `rationale:${upperTag}:${body}`,
      )
      continue
    }
    for (const match of text.matchAll(DOC_REF_PATTERN)) {
      const prefix = match[1]
      const digits = match[2]
      if (prefix === undefined || digits === undefined) {
        continue
      }
      const ref = normalizeDocRef(prefix, digits)
      pushNote(
        new RationaleNote({ kind: "doc-ref", tag: ref, text: clipText(text), line, scope }),
        `doc-ref:${ref}`,
      )
    }
  }

  return notes
    .sort((a, b) => (a.scope === b.scope ? a.line - b.line : a.scope === "symbol" ? -1 : 1))
    .slice(0, MAX_RATIONALE_NOTES)
}

export const extractImportCyclesForFile = (
  filePath: string,
  allCycles: ReadonlyArray<ReadonlyArray<string>>,
  limit = 3,
): ReadonlyArray<ImportCycle> => {
  const byKey = new Map<string, ReadonlyArray<string>>()
  for (const cycle of allCycles) {
    const idx = cycle.indexOf(filePath)
    if (idx === -1) {
      continue
    }
    const rotated = [...cycle.slice(idx), ...cycle.slice(0, idx)]
    byKey.set(rotated.join("\u0000"), rotated)
  }
  return Array.from(byKey.values())
    .sort((a, b) => a.length - b.length || a.join("/").localeCompare(b.join("/")))
    .slice(0, limit)
    .map((files) => new ImportCycle({ files: [...files] }))
}

const nonEmpty = <A>(items: ReadonlyArray<A> | undefined): Array<A> | undefined =>
  items !== undefined && items.length > 0 ? [...items] : undefined

export const hydrateLocationContext = (params: {
  readonly filePath: string
  readonly line: number
  readonly wantCallers: boolean
  readonly wantCallerSnippets: boolean
  readonly callerLimit?: number | undefined
  readonly wantCallees: boolean
  readonly wantCalleeSignatures: boolean
  readonly wantCalleeDocstrings?: boolean | undefined
  readonly calleeLimit?: number | undefined
  readonly wantNearbyTypes: boolean
  readonly nearbyTypeScopes?: ReadonlyArray<SchemaProximity> | undefined
  readonly nearbyTypeLimit?: number | undefined
  readonly wantTransitiveCallers?: boolean | undefined
  readonly wantImportCycles?: boolean | undefined
  readonly importCycleLimit?: number | undefined
  readonly wantFileImporters?: boolean | undefined
  readonly wantFileImporterTests?: boolean | undefined
  readonly wantFileImporterSnippets?: boolean | undefined
  readonly fileImporterLimit?: number | undefined
  readonly impactGraph?: RawImpactGraph | undefined
  readonly unlinkedGroup?: RawUnlinkedGroup | undefined
  readonly allImportCycles?: ReadonlyArray<ReadonlyArray<string>> | undefined
  readonly fileImporterRows?: ReadonlyArray<RawFileImporter> | undefined
  readonly fileNodes: ReadonlyArray<RawGraphNode>
  readonly callerRows: ReadonlyArray<RawCallSiteRow>
  readonly calleeRows: ReadonlyArray<RawCallSiteRow>
  readonly callerCalleesByNodeId: ReadonlyMap<string, ReadonlyArray<RawCallSiteRow>>
  readonly baseSchemaNodes: ReadonlyArray<RawGraphNode>
  readonly importedFiles: ReadonlySet<string>
  readonly readFileLines: FileLineReader
}): SymbolContext => {
  const fileLines = params.readFileLines(params.filePath)
  const enclosingSymbol = findEnclosingSymbol(params.fileNodes, params.line, fileLines)

  const scopes =
    params.nearbyTypeScopes !== undefined && params.nearbyTypeScopes.length > 0
      ? params.nearbyTypeScopes
      : DEFAULT_NEARBY_TYPE_SCOPES
  const wantsCallerTypes = params.wantNearbyTypes && scopes.includes("caller-type")

  let callers: ReadonlyArray<CallerEdge> = []
  let topProdCallerNodeIds: ReadonlyArray<string> = []
  let totalProdCallers = 0
  let totalCrossFileCallers = 0
  let totalSameFileCallers = 0
  let totalTestCallers = 0

  if ((params.wantCallers || wantsCallerTypes) && enclosingSymbol !== null) {
    const mapped = mapCallerRows({
      rows: params.callerRows,
      selfId: enclosingSymbol.id,
      targetFilePath: params.filePath,
      memberName: enclosingSymbol.memberName ?? null,
      wantSnippets: params.wantCallers && params.wantCallerSnippets,
      limit: params.wantCallers ? params.callerLimit : undefined,
      readFileLines: params.readFileLines,
    })
    topProdCallerNodeIds = mapped.topProdCallerNodeIds
    if (params.wantCallers) {
      callers = mapped.callers
      totalProdCallers = mapped.totalProdCallers
      totalCrossFileCallers = mapped.totalCrossFileCallers
      totalSameFileCallers = mapped.totalSameFileCallers
      totalTestCallers = mapped.totalTestCallers
    }
  }

  let callees: ReadonlyArray<CalleeEdge> = []
  if (params.wantCallees) {
    if (enclosingSymbol !== null) {
      const scopeToLine = PASSIVE_TYPE_KINDS.has(enclosingSymbol.kind) ? params.line : null
      callees = mapCalleeRows({
        rows: params.calleeRows,
        selfId: enclosingSymbol.id,
        limit: params.calleeLimit,
        includeSignatures: params.wantCalleeSignatures,
        includeDocstrings: params.wantCalleeDocstrings,
        scopeToLine,
      })
    } else if (params.calleeRows.length > 0) {
      const matchedRows = filterTopLevelCalleeRows({
        rows: params.calleeRows,
        filePath: params.filePath,
        line: params.line,
        readFileLines: params.readFileLines,
      })
      callees = mapCalleeRows({
        rows: matchedRows,
        selfId: "",
        limit: params.calleeLimit,
        includeSignatures: params.wantCalleeSignatures,
        includeDocstrings: params.wantCalleeDocstrings,
        scopeToLine: null,
      })
    }
  }

  let nearbyTypes: ReadonlyArray<SchemaCandidate> = []
  if (params.wantNearbyTypes) {
    const callerTypeCounts = new Map<string, number>()
    const callerTypeNodes: Array<RawGraphNode> = []
    const seenCallerTypeIds = new Set<string>()

    if (wantsCallerTypes) {
      for (const callerNodeId of topProdCallerNodeIds) {
        const rows = params.callerCalleesByNodeId.get(callerNodeId) ?? []
        const seenInCaller = new Set<string>()
        for (const row of rows) {
          const target = row.node
          if (seenInCaller.has(target.id) || !isSchemaOrTypeNode(target, params.readFileLines)) {
            continue
          }
          seenInCaller.add(target.id)
          callerTypeCounts.set(target.id, (callerTypeCounts.get(target.id) ?? 0) + 1)
          if (!seenCallerTypeIds.has(target.id)) {
            seenCallerTypeIds.add(target.id)
            callerTypeNodes.push(target)
          }
        }
      }
    }

    nearbyTypes = rankNearbySchemas({
      filePath: params.filePath,
      enclosingSymbol,
      importedFiles: params.importedFiles,
      baseSchemaNodes: params.baseSchemaNodes,
      callerTypeNodes,
      callerTypeCounts,
      allowedScopes: scopes,
      limit: params.nearbyTypeLimit,
    })
  }

  const transitive =
    params.wantCallers && params.wantTransitiveCallers !== false && enclosingSymbol !== null
      ? mapTransitiveCallers({
          impact: params.impactGraph,
          callerRows: params.callerRows,
          selfId: enclosingSymbol.id,
          targetFilePath: params.filePath,
          memberName: enclosingSymbol.memberName ?? null,
          readFileLines: params.readFileLines,
        })
      : undefined
  const unlinked =
    params.wantCallers && enclosingSymbol !== null
      ? mapUnlinkedCallSites({
          group: params.unlinkedGroup,
          selfId: enclosingSymbol.id,
        })
      : undefined
  const rationaleNotes = extractRationaleNotes(fileLines, enclosingSymbol, params.filePath)
  const importCycles = params.wantImportCycles
    ? extractImportCyclesForFile(
        params.filePath,
        params.allImportCycles ?? [],
        params.importCycleLimit,
      )
    : []
  const mappedFileImporters = params.wantFileImporters
    ? mapFileImporters({
        importers: params.fileImporterRows,
        includeTests: params.wantFileImporterTests,
        includeSnippets: params.wantFileImporterSnippets,
        limit: params.fileImporterLimit,
        readFileLines: params.readFileLines,
      })
    : undefined

  return new SymbolContext({
    enclosingSymbol,
    callers: [...callers],
    totalProdCallers,
    totalCrossFileCallers,
    totalSameFileCallers,
    totalTestCallers,
    callees: [...callees],
    nearbyTypes: [...nearbyTypes],
    transitiveCallers: nonEmpty(transitive?.transitiveCallers),
    totalTransitiveProdCallers: transitive?.totalTransitiveProdCallers,
    unlinkedCallSites: nonEmpty(unlinked?.unlinkedCallSites),
    totalUnlinkedCallSites: unlinked?.totalUnlinkedCallSites,
    rationaleNotes: nonEmpty(rationaleNotes),
    importCycles: nonEmpty(importCycles),
    ...(mappedFileImporters !== undefined &&
    (mappedFileImporters.fileImporters.length > 0 ||
      mappedFileImporters.totalFileImporters > 0 ||
      mappedFileImporters.totalTestFileImporters > 0)
      ? {
          fileImporters: [...mappedFileImporters.fileImporters],
          totalFileImporters: mappedFileImporters.totalFileImporters,
          totalTestFileImporters: mappedFileImporters.totalTestFileImporters,
        }
      : {}),
  })
}
