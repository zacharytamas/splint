import { createRequire } from "node:module"
import { Context, Effect, FileSystem, Layer, Path, Schema } from "effect"
import { ChildProcessSpawner } from "effect/process"
import {
  CalleeEdge,
  CodeGraphError,
  IndexSummary,
  type SchemaProximity,
  SharedEvidence,
  SymbolContext,
} from "../domain.js"
import {
  createFileLineReader,
  createPackageImportsReader,
  findEnclosingSymbol,
  hydrateLocationContext,
  isSchemaOrTypeNode,
  RawCallSiteRowSchema,
  RawFileImportersGroupSchema,
  type RawGraphNode,
  RawGraphNodeSchema,
  RawImpactGraphSchema,
  RawUnlinkedGroupSchema,
  resolveImportedPaths,
  resolveUnlinkedLookupName,
  stripScriptExtension,
} from "../hydrationLogic.js"
import {
  codeGraphWorkerScriptPath,
  formatCommandFailureMessage,
  runCommandOutput,
} from "./ProcessRunner.js"

const WorkerResponseSchema = Schema.Struct({
  indexSummary: IndexSummary,
  trackedFiles: Schema.Array(Schema.String),
  diagnosticFileNodes: Schema.Array(
    Schema.Struct({
      filePath: Schema.String,
      nodes: Schema.Array(RawGraphNodeSchema),
    }),
  ),
  candidateSchemaNodes: Schema.Array(RawGraphNodeSchema),
  callersBySymbolId: Schema.Array(
    Schema.Struct({
      symbolId: Schema.String,
      rows: Schema.Array(RawCallSiteRowSchema),
    }),
  ),
  calleesBySymbolId: Schema.Array(
    Schema.Struct({
      symbolId: Schema.String,
      rows: Schema.Array(RawCallSiteRowSchema),
    }),
  ),
  impactBySymbolId: Schema.Array(RawImpactGraphSchema),
  unlinkedBySymbolName: Schema.Array(RawUnlinkedGroupSchema),
  circularDependencies: Schema.Array(Schema.Array(Schema.String)),
  fileImportersByFile: Schema.optional(Schema.Array(RawFileImportersGroupSchema)),
  sharedEvidence: SharedEvidence,
})

const InspectResponseSchema = Schema.Struct({
  initialized: Schema.Boolean,
  indexState: Schema.NullOr(Schema.String),
  staleFileCount: Schema.Int,
  indexSummary: IndexSummary,
})

export type CodeGraphInspectResult = (typeof InspectResponseSchema)["Type"]

const decodeWorkerResponse = Schema.decodeUnknownEffect(Schema.fromJsonString(WorkerResponseSchema))
const decodeInspectResponse = Schema.decodeUnknownEffect(
  Schema.fromJsonString(InspectResponseSchema),
)

export interface LocationHydrationPlan {
  readonly key: string
  readonly filePath: string
  readonly line: number
  readonly wantCallers: boolean
  readonly wantCallerSnippets?: boolean | undefined
  readonly callerLimit?: number | undefined
  readonly wantCallees: boolean
  readonly wantCalleeSignatures?: boolean | undefined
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
}

export interface SymbolRefRequest {
  readonly refKey: string
  readonly filePath: string
  readonly symbolName: string
}

export interface ModuleExportsRefRequest {
  readonly refKey: string
  readonly filePath: string
}

export interface ExampleImportersRefRequest {
  readonly refKey: string
  readonly specifier: string
  readonly limit?: number | undefined
}

export interface BatchHydrationRequest {
  readonly locationPlans: ReadonlyArray<LocationHydrationPlan>
  readonly symbolRefs: ReadonlyArray<SymbolRefRequest>
  readonly moduleExportRefs: ReadonlyArray<ModuleExportsRefRequest>
  readonly exampleImporterRefs: ReadonlyArray<ExampleImportersRefRequest>
}

export interface BatchHydrationResult {
  readonly indexSummary: IndexSummary
  readonly contexts: ReadonlyMap<string, SymbolContext>
  readonly sharedEvidence: SharedEvidence
}

interface ResolvedCodeGraphRuntime {
  readonly nodeBin: string
  readonly nodeArgs: ReadonlyArray<string>
  readonly sdkEntry: string
}

const resolveCodeGraphRuntime = (
  path: Path.Path,
): Effect.Effect<ResolvedCodeGraphRuntime, CodeGraphError> =>
  Effect.try({
    try: () => {
      const rootRequire = createRequire(import.meta.url)
      const pkgJsonPath = rootRequire.resolve("@colbymchenry/codegraph/package.json")
      const cgRequire = createRequire(pkgJsonPath)
      const platformPkg = `@colbymchenry/codegraph-${process.platform}-${process.arch}`
      const platformPkgJson = cgRequire.resolve(`${platformPkg}/package.json`)
      const bundleDir = path.dirname(platformPkgJson)
      const nodeBin = path.join(bundleDir, process.platform === "win32" ? "node.exe" : "node")
      const sdkEntry = path.join(bundleDir, "lib", "dist", "index.js")
      return {
        nodeBin,
        nodeArgs: [
          "--liftoff-only",
          "--disable-warning=ExperimentalWarning",
          "--max-semi-space-size=16",
        ],
        sdkEntry,
      }
    },
    catch: (cause) =>
      new CodeGraphError({
        message: `Failed to locate @colbymchenry/codegraph platform bundle for ${process.platform}-${process.arch}: ${cause instanceof Error ? cause.message : String(cause)}`,
        command: "resolve(@colbymchenry/codegraph)",
        stderr: "",
      }),
  })

export class CodeGraphService extends Context.Service<
  CodeGraphService,
  {
    readonly ensureIndexedAndHydrate: (
      targetDir: string,
      request: BatchHydrationRequest,
    ) => Effect.Effect<BatchHydrationResult, CodeGraphError>
    readonly inspectIndex: (
      targetDir: string,
    ) => Effect.Effect<CodeGraphInspectResult, CodeGraphError>
  }
>()("splint/services/CodeGraphService") {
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

      const runWorker = <A>(
        resolvedDir: string,
        payloadJson: string,
        decode: (raw: string) => Effect.Effect<A, Schema.SchemaError>,
        label: string,
      ): Effect.Effect<A, CodeGraphError> =>
        Effect.gen(function* () {
          const runtime = yield* resolveCodeGraphRuntime(path)
          const workerPath = codeGraphWorkerScriptPath()

          const out = yield* Effect.scoped(
            Effect.gen(function* () {
              const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "splint-cg-" }).pipe(
                Effect.mapError(
                  (err) =>
                    new CodeGraphError({
                      message: `Failed to create temp directory for ${label}: ${err.message}`,
                      command: "makeTempDirectoryScoped",
                      stderr: "",
                    }),
                ),
              )
              const requestPath = path.join(tempDir, "request.json")
              yield* fs.writeFileString(requestPath, payloadJson).pipe(
                Effect.mapError(
                  (err) =>
                    new CodeGraphError({
                      message: `Failed to write ${label} request: ${err.message}`,
                      command: "writeFileString",
                      stderr: "",
                    }),
                ),
              )

              return yield* runCommandOutput(runtime.nodeBin, [
                ...runtime.nodeArgs,
                workerPath,
                runtime.sdkEntry,
                requestPath,
              ]).pipe(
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
            }),
          )

          if (out.exitCode !== 0 || out.stdout.trim().length === 0) {
            const stderr = out.stderr.trim()
            const summary =
              out.exitCode === 0
                ? `${label} exited cleanly (code 0) but produced no JSON output.`
                : `${label} failed with exit code ${out.exitCode}.`
            return yield* new CodeGraphError({
              message: formatCommandFailureMessage(summary, stderr),
              command: `${label} ${resolvedDir}`,
              stderr,
            })
          }

          return yield* decode(out.stdout.trim()).pipe(
            Effect.mapError(
              (err) =>
                new CodeGraphError({
                  message: formatCommandFailureMessage(
                    `Failed to decode ${label} response: ${err.message}`,
                    out.stderr.trim(),
                  ),
                  command: `${label} ${resolvedDir}`,
                  stderr: out.stderr.trim(),
                }),
            ),
          )
        })

      const ensureIndexedAndHydrate = Effect.fn("CodeGraphService.ensureIndexedAndHydrate")(
        function* (
          targetDir: string,
          request: BatchHydrationRequest,
        ): Effect.fn.Return<BatchHydrationResult, CodeGraphError> {
          const resolvedDir = path.resolve(targetDir)
          const payload = JSON.stringify({
            targetDir: resolvedDir,
            mode: "ensureAndHydrate",
            locationPlans: request.locationPlans,
            symbolRefs: request.symbolRefs,
            moduleExportRefs: request.moduleExportRefs,
            exampleImporterRefs: request.exampleImporterRefs,
          })
          const decoded = yield* runWorker(
            resolvedDir,
            payload,
            decodeWorkerResponse,
            "codegraph-worker",
          )

          const readFileLines = createFileLineReader(resolvedDir)
          const readPackageImports = createPackageImportsReader(resolvedDir)

          const nodesByFile = new Map<string, ReadonlyArray<RawGraphNode>>()
          const importNodes: Array<RawGraphNode> = []
          for (const entry of decoded.diagnosticFileNodes) {
            nodesByFile.set(entry.filePath, entry.nodes)
            for (const node of entry.nodes) {
              if (node.kind === "import") {
                importNodes.push(node)
              }
            }
          }

          const callersBySym = new Map(
            decoded.callersBySymbolId.map((entry) => [entry.symbolId, entry.rows] as const),
          )
          const calleesBySym = new Map(
            decoded.calleesBySymbolId.map((entry) => [entry.symbolId, entry.rows] as const),
          )
          const impactBySym = new Map(
            decoded.impactBySymbolId.map((entry) => [entry.symbolId, entry] as const),
          )
          const unlinkedByName = new Map(
            decoded.unlinkedBySymbolName.map((entry) => [entry.symbolName, entry] as const),
          )
          const fileImportersByFile = new Map(
            (decoded.fileImportersByFile ?? []).map(
              (entry) => [entry.filePath, entry.importers] as const,
            ),
          )

          const knownFileStems = new Map<string, string>()
          for (const trackedPath of decoded.trackedFiles) {
            knownFileStems.set(stripScriptExtension(trackedPath), trackedPath)
          }

          const baseSchemaNodes = decoded.candidateSchemaNodes.filter((node) =>
            isSchemaOrTypeNode(node, readFileLines),
          )

          const importedByFile = new Map<string, ReadonlySet<string>>()
          for (const filePath of nodesByFile.keys()) {
            importedByFile.set(
              filePath,
              resolveImportedPaths(filePath, importNodes, knownFileStems, readPackageImports),
            )
          }

          const contexts = new Map<string, SymbolContext>()
          for (const plan of request.locationPlans) {
            const fileNodes = nodesByFile.get(plan.filePath) ?? []
            const enclosing = findEnclosingSymbol(
              fileNodes,
              plan.line,
              readFileLines(plan.filePath),
            )
            const symId = enclosing?.id ?? null
            const fileNodeId =
              symId === null ? (fileNodes.find((n) => n.kind === "file")?.id ?? null) : null
            const unlinkedLookupName = resolveUnlinkedLookupName(enclosing)
            const context = hydrateLocationContext({
              filePath: plan.filePath,
              line: plan.line,
              wantCallers: plan.wantCallers,
              wantCallerSnippets: plan.wantCallerSnippets !== false,
              callerLimit: plan.callerLimit,
              wantCallees: plan.wantCallees,
              wantCalleeSignatures: plan.wantCalleeSignatures !== false,
              wantCalleeDocstrings: plan.wantCalleeDocstrings === true,
              calleeLimit: plan.calleeLimit,
              wantNearbyTypes: plan.wantNearbyTypes,
              nearbyTypeScopes: plan.nearbyTypeScopes,
              nearbyTypeLimit: plan.nearbyTypeLimit,
              wantTransitiveCallers: plan.wantTransitiveCallers,
              wantImportCycles: plan.wantImportCycles,
              importCycleLimit: plan.importCycleLimit,
              wantFileImporters: plan.wantFileImporters,
              wantFileImporterTests: plan.wantFileImporterTests,
              wantFileImporterSnippets: plan.wantFileImporterSnippets,
              fileImporterLimit: plan.fileImporterLimit,
              impactGraph: symId !== null ? impactBySym.get(symId) : undefined,
              unlinkedGroup:
                unlinkedLookupName !== null ? unlinkedByName.get(unlinkedLookupName) : undefined,
              allImportCycles: decoded.circularDependencies,
              fileImporterRows: fileImportersByFile.get(plan.filePath),
              fileNodes,
              callerRows: symId !== null ? (callersBySym.get(symId) ?? []) : [],
              calleeRows:
                symId !== null
                  ? (calleesBySym.get(symId) ?? [])
                  : fileNodeId !== null
                    ? (calleesBySym.get(fileNodeId) ?? [])
                    : [],
              callerCalleesByNodeId: calleesBySym,
              baseSchemaNodes,
              importedFiles: importedByFile.get(plan.filePath) ?? new Set<string>(),
              readFileLines,
            })
            contexts.set(plan.key, context)
          }

          return {
            indexSummary: decoded.indexSummary,
            contexts,
            sharedEvidence: decoded.sharedEvidence,
          }
        },
      )

      const inspectIndex = Effect.fn("CodeGraphService.inspectIndex")(function* (
        targetDir: string,
      ): Effect.fn.Return<CodeGraphInspectResult, CodeGraphError> {
        const resolvedDir = path.resolve(targetDir)
        const payload = JSON.stringify({
          targetDir: resolvedDir,
          mode: "inspect",
        })
        return yield* runWorker(resolvedDir, payload, decodeInspectResponse, "codegraph-inspect")
      })

      return CodeGraphService.of({ ensureIndexedAndHydrate, inspectIndex })
    }),
  )
}

export interface MockCodeGraphFixture {
  readonly indexSummary?: IndexSummary | undefined
  readonly contextsByLocation: ReadonlyMap<string, SymbolContext>
  readonly sharedEvidence?: SharedEvidence | undefined
  readonly inspectResult?: CodeGraphInspectResult | undefined
}

const emptySharedEvidence = new SharedEvidence({
  symbols: [],
  moduleExports: [],
  exampleImporters: [],
  unresolvedReferences: [],
})

export const MockCodeGraphLayer = (fixture: MockCodeGraphFixture): Layer.Layer<CodeGraphService> =>
  Layer.succeed(
    CodeGraphService,
    CodeGraphService.of({
      ensureIndexedAndHydrate: (_targetDir, request) =>
        Effect.sync(() => {
          const contexts = new Map<string, SymbolContext>()
          for (const plan of request.locationPlans) {
            const matched = fixture.contextsByLocation.get(plan.key)
            if (matched !== undefined) {
              const allCallers = plan.wantCallers ? [...matched.callers] : []
              const cappedCallers =
                plan.callerLimit !== undefined && plan.callerLimit > 0
                  ? allCallers.slice(0, plan.callerLimit)
                  : allCallers
              const allCallees = plan.wantCallees ? [...matched.callees] : []
              const mappedCallees = allCallees.map(
                (c) =>
                  new CalleeEdge({
                    ...c,
                    signature: plan.wantCalleeSignatures === false ? null : c.signature,
                    docstring: plan.wantCalleeDocstrings === true ? c.docstring : undefined,
                  }),
              )
              const cappedCallees =
                plan.calleeLimit !== undefined && plan.calleeLimit > 0
                  ? mappedCallees.slice(0, plan.calleeLimit)
                  : mappedCallees
              const allFileImporters =
                plan.wantFileImporters === true ? [...(matched.fileImporters ?? [])] : []
              const cappedFileImporters =
                plan.fileImporterLimit !== undefined && plan.fileImporterLimit > 0
                  ? allFileImporters.slice(0, plan.fileImporterLimit)
                  : allFileImporters
              contexts.set(
                plan.key,
                new SymbolContext({
                  enclosingSymbol: matched.enclosingSymbol,
                  callers: cappedCallers,
                  totalProdCallers: matched.totalProdCallers,
                  totalTestCallers: matched.totalTestCallers,
                  callees: cappedCallees,
                  nearbyTypes: plan.wantNearbyTypes ? [...matched.nearbyTypes] : [],
                  ...(plan.wantCallers && plan.wantTransitiveCallers !== false
                    ? {
                        transitiveCallers: matched.transitiveCallers,
                        totalTransitiveProdCallers: matched.totalTransitiveProdCallers,
                      }
                    : {}),
                  ...(plan.wantCallers
                    ? {
                        unlinkedCallSites: matched.unlinkedCallSites,
                        totalUnlinkedCallSites: matched.totalUnlinkedCallSites,
                      }
                    : {}),
                  rationaleNotes: matched.rationaleNotes,
                  importCycles: plan.wantImportCycles === true ? matched.importCycles : undefined,
                  ...(plan.wantFileImporters === true &&
                  (cappedFileImporters.length > 0 ||
                    (matched.totalFileImporters ?? 0) > 0 ||
                    (matched.totalTestFileImporters ?? 0) > 0)
                    ? {
                        fileImporters: cappedFileImporters,
                        totalFileImporters:
                          matched.totalFileImporters ?? cappedFileImporters.length,
                        totalTestFileImporters: matched.totalTestFileImporters ?? 0,
                      }
                    : {}),
                }),
              )
            } else {
              contexts.set(
                plan.key,
                new SymbolContext({
                  enclosingSymbol: null,
                  callers: [],
                  callees: [],
                  nearbyTypes: [],
                }),
              )
            }
          }
          return {
            indexSummary:
              fixture.indexSummary ??
              new IndexSummary({
                action: "mock",
                fileCount: fixture.contextsByLocation.size,
                nodeCount: fixture.contextsByLocation.size * 3,
                edgeCount: fixture.contextsByLocation.size * 2,
              }),
            contexts,
            sharedEvidence: fixture.sharedEvidence ?? emptySharedEvidence,
          }
        }),
      inspectIndex: () =>
        Effect.succeed(
          fixture.inspectResult ?? {
            initialized: true,
            indexState: "complete",
            staleFileCount: 0,
            indexSummary:
              fixture.indexSummary ??
              new IndexSummary({
                action: "mock",
                fileCount: fixture.contextsByLocation.size,
                nodeCount: fixture.contextsByLocation.size * 3,
                edgeCount: fixture.contextsByLocation.size * 2,
              }),
          },
        ),
    }),
  )
