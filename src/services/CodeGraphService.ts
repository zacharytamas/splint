import { createRequire } from "node:module"
import { Context, Effect, FileSystem, Layer, Path, Schema } from "effect"
import { ChildProcessSpawner } from "effect/process"
import {
  CodeGraphError,
  type DiagnosticLocation,
  IndexSummary,
  locationKey,
  SymbolContext,
} from "../domain.js"
import { codeGraphWorkerScriptPath, runCommandOutput } from "./ProcessRunner.js"

const WorkerResponseSchema = Schema.Struct({
  indexSummary: IndexSummary,
  contexts: Schema.Array(
    Schema.Struct({
      key: Schema.String,
      context: SymbolContext,
    }),
  ),
})

const decodeWorkerResponse = Schema.decodeUnknownEffect(Schema.fromJsonString(WorkerResponseSchema))

export interface HydrateWithIndexResult {
  readonly indexSummary: IndexSummary
  readonly contexts: ReadonlyMap<string, SymbolContext>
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
    readonly ensureIndexed: (targetDir: string) => Effect.Effect<IndexSummary, CodeGraphError>
    readonly hydrateLocations: (
      targetDir: string,
      locations: ReadonlyArray<DiagnosticLocation>,
    ) => Effect.Effect<ReadonlyMap<string, SymbolContext>, CodeGraphError>
    readonly ensureIndexedAndHydrate: (
      targetDir: string,
      locations: ReadonlyArray<DiagnosticLocation>,
    ) => Effect.Effect<HydrateWithIndexResult, CodeGraphError>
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

      const invokeWorker = Effect.fn("CodeGraphService.invokeWorker")(function* (
        targetDir: string,
        mode: "ensureIndexed" | "hydrate" | "ensureAndHydrate",
        locations: ReadonlyArray<DiagnosticLocation>,
      ): Effect.fn.Return<HydrateWithIndexResult, CodeGraphError> {
        const resolvedDir = path.resolve(targetDir)
        const runtime = yield* resolveCodeGraphRuntime(path)
        const workerPath = codeGraphWorkerScriptPath()

        const out = yield* Effect.scoped(
          Effect.gen(function* () {
            const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "slop-graph-cg-" }).pipe(
              Effect.mapError(
                (err) =>
                  new CodeGraphError({
                    message: `Failed to create temp directory for CodeGraph worker: ${err.message}`,
                    command: "makeTempDirectoryScoped",
                    stderr: "",
                  }),
              ),
            )
            const requestPath = path.join(tempDir, "request.json")
            const payload = JSON.stringify({
              targetDir: resolvedDir,
              mode,
              locations: locations.map((loc) => ({
                filePath: loc.filePath,
                line: loc.line,
              })),
            })
            yield* fs.writeFileString(requestPath, payload).pipe(
              Effect.mapError(
                (err) =>
                  new CodeGraphError({
                    message: `Failed to write CodeGraph worker request: ${err.message}`,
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
          return yield* new CodeGraphError({
            message: `CodeGraph worker (${mode}) failed with exit code ${out.exitCode}`,
            command: `codegraph-worker ${mode} ${resolvedDir}`,
            stderr: out.stderr.trim() || out.stdout.trim(),
          })
        }

        const decoded = yield* decodeWorkerResponse(out.stdout.trim()).pipe(
          Effect.mapError(
            (err) =>
              new CodeGraphError({
                message: `Failed to decode CodeGraph worker response: ${err.message}`,
                command: `codegraph-worker ${mode} ${resolvedDir}`,
                stderr: out.stderr.trim(),
              }),
          ),
        )

        const contexts = new Map<string, SymbolContext>()
        for (const entry of decoded.contexts) {
          contexts.set(entry.key, entry.context)
        }

        return {
          indexSummary: decoded.indexSummary,
          contexts,
        }
      })

      const ensureIndexed = Effect.fn("CodeGraphService.ensureIndexed")(function* (
        targetDir: string,
      ): Effect.fn.Return<IndexSummary, CodeGraphError> {
        const result = yield* invokeWorker(targetDir, "ensureIndexed", [])
        return result.indexSummary
      })

      const hydrateLocations = Effect.fn("CodeGraphService.hydrateLocations")(function* (
        targetDir: string,
        locations: ReadonlyArray<DiagnosticLocation>,
      ): Effect.fn.Return<ReadonlyMap<string, SymbolContext>, CodeGraphError> {
        if (locations.length === 0) {
          return new Map()
        }
        const result = yield* invokeWorker(targetDir, "hydrate", locations)
        return result.contexts
      })

      const ensureIndexedAndHydrate = Effect.fn("CodeGraphService.ensureIndexedAndHydrate")(
        function* (
          targetDir: string,
          locations: ReadonlyArray<DiagnosticLocation>,
        ): Effect.fn.Return<HydrateWithIndexResult, CodeGraphError> {
          return yield* invokeWorker(targetDir, "ensureAndHydrate", locations)
        },
      )

      return CodeGraphService.of({
        ensureIndexed,
        hydrateLocations,
        ensureIndexedAndHydrate,
      })
    }),
  )
}

export interface MockCodeGraphFixture {
  readonly indexSummary?: IndexSummary | undefined
  readonly contextsByLocation: ReadonlyMap<string, SymbolContext>
}

export const MockCodeGraphLayer = (
  fixture: MockCodeGraphFixture,
): Layer.Layer<CodeGraphService> => {
  const buildIndexSummary = () =>
    fixture.indexSummary ??
    new IndexSummary({
      action: "mock",
      fileCount: fixture.contextsByLocation.size,
      nodeCount: fixture.contextsByLocation.size * 3,
      edgeCount: fixture.contextsByLocation.size * 2,
    })

  const buildContexts = (locations: ReadonlyArray<DiagnosticLocation>) => {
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
  }

  return Layer.succeed(
    CodeGraphService,
    CodeGraphService.of({
      ensureIndexed: () => Effect.succeed(buildIndexSummary()),
      hydrateLocations: (_targetDir, locations) => Effect.sync(() => buildContexts(locations)),
      ensureIndexedAndHydrate: (_targetDir, locations) =>
        Effect.sync(() => ({
          indexSummary: buildIndexSummary(),
          contexts: buildContexts(locations),
        })),
    }),
  )
}
