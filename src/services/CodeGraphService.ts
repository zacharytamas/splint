import { Context, Effect, FileSystem, Layer, Path, Schema } from "effect"
import { ChildProcessSpawner } from "effect/process"
import {
  CalleeEdge,
  CallerEdge,
  CodeGraphError,
  type DiagnosticLocation,
  IndexSummary,
  locationKey,
  SchemaCandidate,
  type SchemaProximity,
  SymbolContext,
  SymbolRef,
} from "../domain.js"
import { resolveLocalBinary, runCommandOutput } from "./ProcessRunner.js"

const CodeGraphStatusSchema = Schema.Struct({
  initialized: Schema.Boolean,
  fileCount: Schema.optional(Schema.Int),
  nodeCount: Schema.optional(Schema.Int),
  edgeCount: Schema.optional(Schema.Int),
  pendingChanges: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        added: Schema.Int,
        modified: Schema.Int,
        removed: Schema.Int,
      }),
    ),
  ),
  index: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        state: Schema.NullOr(Schema.String),
      }),
    ),
  ),
})

const CodeGraphNodeSchema = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  name: Schema.String,
  qualifiedName: Schema.String,
  filePath: Schema.String,
  startLine: Schema.Int,
  endLine: Schema.Int,
  signature: Schema.optional(Schema.NullOr(Schema.String)),
  isExported: Schema.optional(Schema.NullOr(Schema.Boolean)),
})

type RawCodeGraphNode = (typeof CodeGraphNodeSchema)["Type"]

const CodeGraphQueryResultSchema = Schema.Array(
  Schema.Struct({
    node: CodeGraphNodeSchema,
  }),
)

const CodeGraphEdgeTargetSchema = Schema.Struct({
  name: Schema.String,
  kind: Schema.String,
  filePath: Schema.String,
  startLine: Schema.Int,
  relationships: Schema.optional(Schema.Array(Schema.String)),
  lines: Schema.optional(Schema.Array(Schema.Int)),
})

const CodeGraphCallersResponseSchema = Schema.Struct({
  definitions: Schema.optional(
    Schema.Array(
      Schema.Struct({
        definition: Schema.Struct({
          filePath: Schema.String,
          startLine: Schema.Int,
          name: Schema.String,
        }),
        callers: Schema.Array(CodeGraphEdgeTargetSchema),
      }),
    ),
  ),
  callers: Schema.optional(Schema.Array(CodeGraphEdgeTargetSchema)),
})

const CodeGraphCalleesResponseSchema = Schema.Struct({
  definitions: Schema.optional(
    Schema.Array(
      Schema.Struct({
        definition: Schema.Struct({
          filePath: Schema.String,
          startLine: Schema.Int,
          name: Schema.String,
        }),
        callees: Schema.Array(CodeGraphEdgeTargetSchema),
      }),
    ),
  ),
  callees: Schema.optional(Schema.Array(CodeGraphEdgeTargetSchema)),
})

const decodeStatusJson = Schema.decodeUnknownEffect(Schema.fromJsonString(CodeGraphStatusSchema))
const decodeQueryJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(CodeGraphQueryResultSchema),
)
const decodeCallersJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(CodeGraphCallersResponseSchema),
)
const decodeCalleesJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(CodeGraphCalleesResponseSchema),
)

const ENCLOSING_KINDS = ["function", "method", "class", "constant", "variable"] as const
const SCHEMA_KINDS = ["interface", "type_alias", "constant", "variable", "class"] as const
const SCHEMA_NAME_PATTERN = /(Schema|Codec|Decoder|Contract|Model|Dto|Entity)$/i

const stripExtension = (filePath: string): string =>
  filePath.replace(/\.(?:[cm]?tsx?|[cm]?jsx?)$/, "")

const tokenizeIdentifier = (input: string): ReadonlySet<string> => {
  const parts = input
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 3)
  return new Set(parts)
}

const isSchemaOrTypeNode = (node: RawCodeGraphNode): boolean => {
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

const findEnclosingSymbol = (
  nodesInFile: ReadonlyArray<RawCodeGraphNode>,
  line: number,
): SymbolRef | null => {
  let best: RawCodeGraphNode | null = null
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

  return new SymbolRef({
    id: best.id,
    name: best.name,
    qualifiedName: best.qualifiedName,
    kind: best.kind,
    filePath: best.filePath,
    startLine: best.startLine,
    endLine: best.endLine,
    signature: best.signature ?? null,
  })
}

const resolveImportedPaths = (
  filePath: string,
  importNodes: ReadonlyArray<RawCodeGraphNode>,
  knownFileStems: ReadonlyMap<string, string>,
): ReadonlySet<string> => {
  const imported = new Set<string>()
  const baseDir = filePath.includes("/") ? filePath.slice(0, filePath.lastIndexOf("/")) : ""

  for (const imp of importNodes) {
    if (imp.filePath !== filePath) {
      continue
    }
    const spec = imp.name
    if (!spec.startsWith(".")) {
      continue
    }
    const segments = (baseDir.length > 0 ? `${baseDir}/${spec}` : spec).split("/")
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
    const stem = stripExtension(normalized.join("/"))
    const match = knownFileStems.get(stem) ?? knownFileStems.get(`${stem}/index`)
    if (match !== undefined) {
      imported.add(match)
    }
  }

  return imported
}

const PROXIMITY_ORDER: ReadonlyMap<SchemaProximity, number> = new Map([
  ["same-file", 0],
  ["imported", 1],
  ["sibling", 2],
  ["repo", 3],
])

const rankNearbySchemas = (
  filePath: string,
  enclosingSymbol: SymbolRef | null,
  importedFiles: ReadonlySet<string>,
  schemaNodes: ReadonlyArray<RawCodeGraphNode>,
): ReadonlyArray<SchemaCandidate> => {
  const fileDir = filePath.includes("/") ? filePath.slice(0, filePath.lastIndexOf("/")) : ""
  const focalTokens = new Set<string>([
    ...tokenizeIdentifier(filePath),
    ...(enclosingSymbol !== null ? tokenizeIdentifier(enclosingSymbol.name) : []),
  ])

  const ranked: Array<{ readonly candidate: SchemaCandidate; readonly overlap: number }> = []

  for (const node of schemaNodes) {
    if (enclosingSymbol !== null && node.id === enclosingSymbol.id) {
      continue
    }

    const nodeDir = node.filePath.includes("/")
      ? node.filePath.slice(0, node.filePath.lastIndexOf("/"))
      : ""
    const nodeTokens = tokenizeIdentifier(node.name)
    let overlap = 0
    for (const tok of nodeTokens) {
      if (focalTokens.has(tok)) {
        overlap += 1
      }
    }

    let proximity: SchemaProximity | null = null
    if (node.filePath === filePath) {
      proximity = "same-file"
    } else if (importedFiles.has(node.filePath)) {
      proximity = "imported"
    } else if (nodeDir === fileDir) {
      proximity = "sibling"
    } else if (overlap > 0) {
      proximity = "repo"
    }

    if (proximity === null) {
      continue
    }

    ranked.push({
      candidate: new SchemaCandidate({
        name: node.name,
        kind: node.kind,
        filePath: node.filePath,
        startLine: node.startLine,
        signature: node.signature ?? null,
        proximity,
      }),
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

export class CodeGraphService extends Context.Service<
  CodeGraphService,
  {
    readonly ensureIndexed: (targetDir: string) => Effect.Effect<IndexSummary, CodeGraphError>
    readonly hydrateLocations: (
      targetDir: string,
      locations: ReadonlyArray<DiagnosticLocation>,
    ) => Effect.Effect<ReadonlyMap<string, SymbolContext>, CodeGraphError>
  }
>()("slop-graph/services/CodeGraphService") {
  static readonly layer: Layer.Layer<
    CodeGraphService,
    never,
    ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
  > = Layer.effect(
    CodeGraphService,
    Effect.gen(function* () {
      const path = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const fs = yield* FileSystem.FileSystem

      const runCodeGraph = Effect.fn("CodeGraphService.runCodeGraph")(function* (
        args: ReadonlyArray<string>,
      ) {
        const bin = yield* resolveLocalBinary("codegraph").pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
        )
        return yield* runCommandOutput(bin, args).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.mapError(
            (err) =>
              new CodeGraphError({
                message: err.message,
                command: err.command,
                stderr: "",
              }),
          ),
        )
      })

      const readStatus = Effect.fn("CodeGraphService.readStatus")(function* (resolvedDir: string) {
        const out = yield* runCodeGraph(["status", "--json", resolvedDir])
        if (out.exitCode !== 0 || out.stdout.trim().length === 0) {
          return null
        }
        return yield* decodeStatusJson(out.stdout.trim()).pipe(Effect.orElseSucceed(() => null))
      })

      const ensureIndexed = Effect.fn("CodeGraphService.ensureIndexed")(function* (
        targetDir: string,
      ): Effect.fn.Return<IndexSummary, CodeGraphError> {
        const resolvedDir = path.resolve(targetDir)
        const initialStatus = yield* readStatus(resolvedDir)

        let action: IndexSummary["action"] = "already-fresh"

        if (initialStatus === null || !initialStatus.initialized) {
          const initOut = yield* runCodeGraph(["init", "--yes", "--local-only", resolvedDir])
          if (initOut.exitCode !== 0) {
            return yield* new CodeGraphError({
              message: `codegraph init failed with exit code ${initOut.exitCode}`,
              command: `codegraph init --yes --local-only ${resolvedDir}`,
              stderr: initOut.stderr.trim() || initOut.stdout.trim(),
            })
          }
          action = "initialized"
        } else {
          const indexState = initialStatus.index?.state ?? "complete"
          const pending = initialStatus.pendingChanges
          const hasPending =
            pending !== undefined &&
            pending !== null &&
            pending.added + pending.modified + pending.removed > 0

          if (indexState !== "complete") {
            const indexOut = yield* runCodeGraph(["index", "--quiet", resolvedDir])
            if (indexOut.exitCode !== 0) {
              return yield* new CodeGraphError({
                message: `codegraph index failed with exit code ${indexOut.exitCode}`,
                command: `codegraph index --quiet ${resolvedDir}`,
                stderr: indexOut.stderr.trim() || indexOut.stdout.trim(),
              })
            }
            action = "reindexed"
          } else if (hasPending) {
            const syncOut = yield* runCodeGraph(["sync", resolvedDir])
            if (syncOut.exitCode !== 0) {
              return yield* new CodeGraphError({
                message: `codegraph sync failed with exit code ${syncOut.exitCode}`,
                command: `codegraph sync ${resolvedDir}`,
                stderr: syncOut.stderr.trim() || syncOut.stdout.trim(),
              })
            }
            action = "synced"
          }
        }

        const finalStatus = yield* readStatus(resolvedDir)
        return new IndexSummary({
          action,
          fileCount: finalStatus?.fileCount ?? 0,
          nodeCount: finalStatus?.nodeCount ?? 0,
          edgeCount: finalStatus?.edgeCount ?? 0,
        })
      })

      const queryNodesByKind = Effect.fn("CodeGraphService.queryNodesByKind")(function* (
        resolvedDir: string,
        kind: string,
      ): Effect.fn.Return<ReadonlyArray<RawCodeGraphNode>, CodeGraphError> {
        const out = yield* runCodeGraph([
          "query",
          "-p",
          resolvedDir,
          "--limit",
          "500",
          "--kind",
          kind,
          "--json",
          "",
        ])
        if (out.exitCode !== 0) {
          return yield* new CodeGraphError({
            message: `codegraph query (${kind}) failed with exit code ${out.exitCode}`,
            command: `codegraph query -p ${resolvedDir} --kind ${kind} --json ""`,
            stderr: out.stderr.trim(),
          })
        }
        const trimmed = out.stdout.trim()
        if (trimmed.length === 0) {
          return []
        }
        const rows = yield* decodeQueryJson(trimmed).pipe(
          Effect.mapError(
            (err) =>
              new CodeGraphError({
                message: `Failed to decode codegraph query (${kind}) JSON: ${err.message}`,
                command: `codegraph query -p ${resolvedDir} --kind ${kind} --json ""`,
                stderr: out.stderr.trim(),
              }),
          ),
        )
        return rows.map((row) => row.node)
      })

      const fetchCallers = Effect.fn("CodeGraphService.fetchCallers")(function* (
        resolvedDir: string,
        symbol: SymbolRef,
      ): Effect.fn.Return<ReadonlyArray<CallerEdge>, CodeGraphError> {
        const out = yield* runCodeGraph([
          "callers",
          "-p",
          resolvedDir,
          "-f",
          symbol.filePath,
          "--limit",
          "50",
          "--json",
          symbol.name,
        ])
        if (out.exitCode !== 0 || out.stdout.trim().length === 0) {
          return []
        }
        const decoded = yield* decodeCallersJson(out.stdout.trim()).pipe(
          Effect.mapError(
            (err) =>
              new CodeGraphError({
                message: `Failed to decode codegraph callers JSON for ${symbol.name}: ${err.message}`,
                command: `codegraph callers -p ${resolvedDir} -f ${symbol.filePath} --json ${symbol.name}`,
                stderr: out.stderr.trim(),
              }),
          ),
        )

        const exactDef = decoded.definitions?.find(
          (entry) =>
            entry.definition.filePath === symbol.filePath &&
            entry.definition.startLine === symbol.startLine,
        )
        const fileDef = decoded.definitions?.find(
          (entry) => entry.definition.filePath === symbol.filePath,
        )
        const rawCallers = exactDef?.callers ?? fileDef?.callers ?? decoded.callers ?? []

        return rawCallers
          .filter((caller) => {
            const rels = caller.relationships ?? ["calls"]
            const isImportOnlyFileNode =
              caller.kind === "file" && rels.every((rel) => rel === "imports")
            return !isImportOnlyFileNode
          })
          .map(
            (caller) =>
              new CallerEdge({
                symbolName: caller.name,
                kind: caller.kind,
                filePath: caller.filePath,
                startLine: caller.startLine,
                callLines: [...(caller.lines ?? [])],
                relationships: [...(caller.relationships ?? ["calls"])],
              }),
          )
      })

      const fetchCallees = Effect.fn("CodeGraphService.fetchCallees")(function* (
        resolvedDir: string,
        symbol: SymbolRef,
      ): Effect.fn.Return<ReadonlyArray<CalleeEdge>, CodeGraphError> {
        const out = yield* runCodeGraph([
          "callees",
          "-p",
          resolvedDir,
          "-f",
          symbol.filePath,
          "--limit",
          "50",
          "--json",
          symbol.name,
        ])
        if (out.exitCode !== 0 || out.stdout.trim().length === 0) {
          return []
        }
        const decoded = yield* decodeCalleesJson(out.stdout.trim()).pipe(
          Effect.mapError(
            (err) =>
              new CodeGraphError({
                message: `Failed to decode codegraph callees JSON for ${symbol.name}: ${err.message}`,
                command: `codegraph callees -p ${resolvedDir} -f ${symbol.filePath} --json ${symbol.name}`,
                stderr: out.stderr.trim(),
              }),
          ),
        )

        const exactDef = decoded.definitions?.find(
          (entry) =>
            entry.definition.filePath === symbol.filePath &&
            entry.definition.startLine === symbol.startLine,
        )
        const fileDef = decoded.definitions?.find(
          (entry) => entry.definition.filePath === symbol.filePath,
        )
        const rawCallees = exactDef?.callees ?? fileDef?.callees ?? decoded.callees ?? []

        return rawCallees.map(
          (callee) =>
            new CalleeEdge({
              symbolName: callee.name,
              kind: callee.kind,
              filePath: callee.filePath,
              startLine: callee.startLine,
              callLines: [...(callee.lines ?? [])],
              relationships: [...(callee.relationships ?? ["calls"])],
            }),
        )
      })

      const hydrateLocations = Effect.fn("CodeGraphService.hydrateLocations")(function* (
        targetDir: string,
        locations: ReadonlyArray<DiagnosticLocation>,
      ): Effect.fn.Return<ReadonlyMap<string, SymbolContext>, CodeGraphError> {
        const resolvedDir = path.resolve(targetDir)
        if (locations.length === 0) {
          return new Map()
        }

        const kindsToFetch = Array.from(
          new Set<string>([...ENCLOSING_KINDS, ...SCHEMA_KINDS, "import"]),
        )
        const nodeBuckets = yield* Effect.forEach(
          kindsToFetch,
          (kind) => queryNodesByKind(resolvedDir, kind),
          { concurrency: 4 },
        )

        const allNodes: Array<RawCodeGraphNode> = []
        const seenIds = new Set<string>()
        for (const bucket of nodeBuckets) {
          for (const node of bucket) {
            if (!seenIds.has(node.id)) {
              seenIds.add(node.id)
              allNodes.push(node)
            }
          }
        }

        const nodesByFile = new Map<string, Array<RawCodeGraphNode>>()
        const knownFileStems = new Map<string, string>()
        const importNodes: Array<RawCodeGraphNode> = []
        const schemaNodes: Array<RawCodeGraphNode> = []

        for (const node of allNodes) {
          const existing = nodesByFile.get(node.filePath)
          if (existing !== undefined) {
            existing.push(node)
          } else {
            nodesByFile.set(node.filePath, [node])
          }
          knownFileStems.set(stripExtension(node.filePath), node.filePath)

          if (node.kind === "import") {
            importNodes.push(node)
          }
          if (isSchemaOrTypeNode(node)) {
            schemaNodes.push(node)
          }
        }

        const uniqueLocations = new Map<string, DiagnosticLocation>()
        for (const loc of locations) {
          uniqueLocations.set(locationKey(loc.filePath, loc.line), loc)
        }

        const resolvedSymbolsByLoc = new Map<string, SymbolRef | null>()
        const uniqueSymbols = new Map<string, SymbolRef>()

        for (const [key, loc] of uniqueLocations) {
          const fileNodes = nodesByFile.get(loc.filePath) ?? []
          const symbol = findEnclosingSymbol(fileNodes, loc.line)
          resolvedSymbolsByLoc.set(key, symbol)
          if (symbol !== null) {
            uniqueSymbols.set(symbol.id, symbol)
          }
        }

        const symbolEdges = yield* Effect.forEach(
          Array.from(uniqueSymbols.values()),
          (symbol) =>
            Effect.all([fetchCallers(resolvedDir, symbol), fetchCallees(resolvedDir, symbol)], {
              concurrency: 2,
            }).pipe(
              Effect.map(([callers, callees]) => ({
                symbolId: symbol.id,
                callers,
                callees,
              })),
            ),
          { concurrency: 4 },
        )

        const edgesBySymbolId = new Map(
          symbolEdges.map((entry) => [entry.symbolId, entry] as const),
        )

        const result = new Map<string, SymbolContext>()
        for (const [key, loc] of uniqueLocations) {
          const enclosingSymbol = resolvedSymbolsByLoc.get(key) ?? null
          const edges =
            enclosingSymbol !== null ? edgesBySymbolId.get(enclosingSymbol.id) : undefined
          const importedFiles = resolveImportedPaths(loc.filePath, importNodes, knownFileStems)
          const nearbySchemas = rankNearbySchemas(
            loc.filePath,
            enclosingSymbol,
            importedFiles,
            schemaNodes,
          )

          result.set(
            key,
            new SymbolContext({
              enclosingSymbol,
              callers: [...(edges?.callers ?? [])],
              callees: [...(edges?.callees ?? [])],
              nearbySchemas: [...nearbySchemas],
            }),
          )
        }

        return result
      })

      return CodeGraphService.of({
        ensureIndexed,
        hydrateLocations,
      })
    }),
  )
}

export interface MockCodeGraphFixture {
  readonly indexSummary?: IndexSummary | undefined
  readonly contextsByLocation: ReadonlyMap<string, SymbolContext>
}

export const MockCodeGraphLayer = (fixture: MockCodeGraphFixture): Layer.Layer<CodeGraphService> =>
  Layer.succeed(
    CodeGraphService,
    CodeGraphService.of({
      ensureIndexed: () =>
        Effect.succeed(
          fixture.indexSummary ??
            new IndexSummary({
              action: "mock",
              fileCount: fixture.contextsByLocation.size,
              nodeCount: fixture.contextsByLocation.size * 3,
              edgeCount: fixture.contextsByLocation.size * 2,
            }),
        ),
      hydrateLocations: (_targetDir, locations) =>
        Effect.sync(() => {
          const result = new Map<string, SymbolContext>()
          for (const loc of locations) {
            const key = locationKey(loc.filePath, loc.line)
            const matched = fixture.contextsByLocation.get(key)
            if (matched !== undefined) {
              result.set(key, matched)
            } else {
              result.set(
                key,
                new SymbolContext({
                  enclosingSymbol: null,
                  callers: [],
                  callees: [],
                  nearbySchemas: [],
                }),
              )
            }
          }
          return result
        }),
    }),
  )
