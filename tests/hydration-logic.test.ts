import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem, Path } from "effect"
import { SymbolRef } from "../src/domain.js"
import {
  callerUsesMember,
  classifyEdgeConfidence,
  createPackageImportsReader,
  extractCalleeDocstring,
  extractImportCyclesForFile,
  extractRationaleNotes,
  findEnclosingSymbol,
  hydrateLocationContext,
  isSchemaOrTypeNode,
  mapCalleeRows,
  mapCallerRows,
  mapFileImporters,
  mapTransitiveCallers,
  mapUnlinkedCallSites,
  type RawCallSiteRow,
  type RawFileImporter,
  type RawGraphNode,
  type RawImpactGraph,
  resolveImportedPaths,
  resolveUnlinkedLookupName,
  scanCommentLines,
} from "../src/hydrationLogic.js"

const node = (
  overrides: Partial<RawGraphNode> & Pick<RawGraphNode, "id" | "name" | "kind" | "filePath">,
): RawGraphNode => ({
  qualifiedName: overrides.qualifiedName ?? overrides.name,
  startLine: overrides.startLine ?? 1,
  endLine: overrides.endLine ?? 5,
  signature: overrides.signature ?? null,
  isExported: overrides.isExported ?? false,
  ...overrides,
})

describe("hydrationLogic unit tests", () => {
  it.effect(
    "detects exported class/object methods as exported and nested inner closures as private",
    () =>
      Effect.sync(() => {
        const classLines = [
          "export class Loader {",
          "  load(): unknown {",
          "    function innerWalk(): unknown {",
          "      return 1",
          "    }",
          "    return innerWalk()",
          "  }",
          "}",
        ]
        const classNodes: ReadonlyArray<RawGraphNode> = [
          node({
            id: "cls:Loader",
            name: "Loader",
            kind: "class",
            filePath: "src/loader.ts",
            startLine: 1,
            endLine: 8,
            isExported: true,
          }),
          node({
            id: "m:load",
            name: "load",
            kind: "method",
            filePath: "src/loader.ts",
            startLine: 2,
            endLine: 7,
            isExported: false,
          }),
          node({
            id: "fn:innerWalk",
            name: "innerWalk",
            kind: "function",
            filePath: "src/loader.ts",
            startLine: 3,
            endLine: 5,
            isExported: true,
          }),
        ]

        const methodSym = findEnclosingSymbol(classNodes, 6, classLines)
        assert.strictEqual(methodSym?.name, "load")
        assert.strictEqual(methodSym?.isExported, true)

        const innerSym = findEnclosingSymbol(classNodes, 4, classLines)
        assert.strictEqual(innerSym?.name, "innerWalk")
        assert.strictEqual(innerSym?.isExported, false)

        const objLines = [
          "export const registry = {",
          "  build: (): unknown => {",
          "    return {}",
          "  },",
          "}",
          "function topPrivate(): unknown { return 1 }",
        ]
        const objNodes: ReadonlyArray<RawGraphNode> = [
          node({
            id: "c:registry",
            name: "registry",
            kind: "constant",
            filePath: "src/registry.ts",
            startLine: 1,
            endLine: 5,
            isExported: true,
          }),
          node({
            id: "fn:build",
            name: "build",
            kind: "function",
            filePath: "src/registry.ts",
            startLine: 2,
            endLine: 4,
            isExported: false,
          }),
          node({
            id: "fn:topPrivate",
            name: "topPrivate",
            kind: "function",
            filePath: "src/registry.ts",
            startLine: 6,
            endLine: 6,
            isExported: false,
          }),
        ]

        const objMethod = findEnclosingSymbol(objNodes, 3, objLines)
        assert.strictEqual(objMethod?.name, "build")
        assert.strictEqual(objMethod?.isExported, true)

        const privateFn = findEnclosingSymbol(objNodes, 6, objLines)
        assert.strictEqual(privateFn?.name, "topPrivate")
        assert.strictEqual(privateFn?.isExported, false)
      }),
  )

  it.effect(
    "recognizes Schema.Class, Schema.TaggedError, and transform schemas while excluding predicates",
    () =>
      Effect.sync(() => {
        const fakeLines = (rel: string) =>
          rel === "src/domain.ts"
            ? [
                "export class Invoice extends Schema.Class<Invoice>('Invoice')({ id: Schema.String }) {}",
              ]
            : null

        assert.isTrue(
          isSchemaOrTypeNode(
            node({
              id: "cls:Invoice",
              name: "Invoice",
              kind: "class",
              filePath: "src/domain.ts",
              startLine: 1,
              endLine: 1,
            }),
            fakeLines,
          ),
        )
        assert.isTrue(
          isSchemaOrTypeNode(
            node({
              id: "c:Filtered",
              name: "NonEmptyEmail",
              kind: "constant",
              filePath: "src/schemas.ts",
              signature: "Schema.String.pipe(Schema.filter((s) => s.includes('@')))",
            }),
          ),
        )
        assert.isFalse(
          isSchemaOrTypeNode(
            node({
              id: "c:isNewFile",
              name: "isNewFile",
              kind: "constant",
              filePath: "src/files.ts",
              signature: "Schema.is(NewFileSchema)",
            }),
          ),
        )
        assert.isFalse(
          isSchemaOrTypeNode(
            node({
              id: "c:callModel",
              name: "callModel",
              kind: "constant",
              filePath: "src/model.ts",
              signature: "(req: Req) => Promise<Res>",
            }),
          ),
        )
        assert.isFalse(
          isSchemaOrTypeNode(
            node({
              id: "p:model",
              name: "model",
              kind: "property",
              filePath: "src/model.ts",
            }),
          ),
        )
      }),
  )

  it.effect(
    "resolves #alias imports strictly via package.json imports map and supports /index",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "splint-pkg-imports-" })
          const pkgDir = path.join(root, "packages", "runtime")
          yield* fs.makeDirectory(path.join(pkgDir, "src", "execution"), { recursive: true })
          yield* fs.writeFileString(
            path.join(pkgDir, "package.json"),
            JSON.stringify({
              name: "runtime",
              imports: {
                "#platform": {
                  "spindle-source": { default: "./src/platform/node.ts" },
                  default: "./dist/platform/node.js",
                },
                "#runtime/*.ts": {
                  "spindle-source": "./src/*.ts",
                  default: "./dist/*.js",
                },
              },
            }),
          )

          const knownFileStems = new Map<string, string>([
            ["packages/runtime/src/types", "packages/runtime/src/types.ts"],
            ["packages/other/src/types", "packages/other/src/types.ts"],
            ["packages/runtime/src/platform/node", "packages/runtime/src/platform/node.ts"],
            ["packages/runtime/src/helpers/index", "packages/runtime/src/helpers/index.ts"],
          ])

          const importNodes: ReadonlyArray<RawGraphNode> = [
            node({
              id: "i1",
              name: "#runtime/types.ts",
              kind: "import",
              filePath: "packages/runtime/src/execution/turn.ts",
            }),
            node({
              id: "i2",
              name: "#platform",
              kind: "import",
              filePath: "packages/runtime/src/execution/turn.ts",
            }),
            node({
              id: "i3",
              name: "../helpers",
              kind: "import",
              filePath: "packages/runtime/src/execution/turn.ts",
            }),
          ]

          const resolved = resolveImportedPaths(
            "packages/runtime/src/execution/turn.ts",
            importNodes,
            knownFileStems,
            createPackageImportsReader(root),
          )

          assert.isTrue(resolved.has("packages/runtime/src/types.ts"))
          assert.isTrue(resolved.has("packages/runtime/src/platform/node.ts"))
          assert.isTrue(resolved.has("packages/runtime/src/helpers/index.ts"))
          assert.isFalse(resolved.has("packages/other/src/types.ts"))
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect(
    "filters member callers across long functions without matching unrelated object literals",
    () =>
      Effect.sync(() => {
        const longFileLines = [
          "export function longConsumer(order: Order) {",
          ...Array.from({ length: 150 }, () => "  const pad = 1"),
          "  return order.meta",
          "}",
          "export function unrelatedObj(order: Order) {",
          "  const x = { meta: 123 }",
          "  return order.id",
          "}",
          "export function destructuredConsumer(order: Order) {",
          "  const { meta } = order",
          "  return meta",
          "}",
        ]
        const reader = () => longFileLines

        assert.isTrue(
          callerUsesMember(
            node({
              id: "fn:long",
              name: "longConsumer",
              kind: "function",
              filePath: "src/a.ts",
              startLine: 1,
              endLine: 153,
            }),
            "meta",
            reader,
          ),
        )
        assert.isFalse(
          callerUsesMember(
            node({
              id: "fn:unrelated",
              name: "unrelatedObj",
              kind: "function",
              filePath: "src/a.ts",
              startLine: 154,
              endLine: 157,
            }),
            "meta",
            reader,
          ),
        )
        assert.isTrue(
          callerUsesMember(
            node({
              id: "fn:destr",
              name: "destructuredConsumer",
              kind: "function",
              filePath: "src/a.ts",
              startLine: 158,
              endLine: 161,
            }),
            "meta",
            reader,
          ),
        )
      }),
  )

  it.effect(
    "filters self-calls, round-robins snippets across files, and isolates caller-type state",
    () =>
      Effect.sync(() => {
        const files = new Map<string, ReadonlyArray<string>>([
          ["src/a.ts", ["line1", "callTarget()", "line3", "callTarget()"]],
          ["src/b.ts", ["line1", "callTarget()"]],
          ["src/c.ts", ["line1", "callTarget()"]],
          ["src/d.ts", ["line1", "callTarget()"]],
          ["src/e.ts", ["line1", "callTarget()"]],
          ["src/f.ts", ["line1", "callTarget()"]],
        ])
        const reader = (rel: string) => files.get(rel) ?? null

        const selfNode = node({
          id: "fn:self",
          name: "target",
          kind: "function",
          filePath: "src/target.ts",
        })
        const rows: ReadonlyArray<RawCallSiteRow> = [
          { node: selfNode, edges: [{ kind: "calls", line: 3 }] },
          {
            node: node({
              id: "a1",
              name: "a1",
              kind: "function",
              filePath: "src/a.ts",
              startLine: 1,
            }),
            edges: [{ kind: "calls", line: 2 }],
          },
          {
            node: node({
              id: "a2",
              name: "a2",
              kind: "function",
              filePath: "src/a.ts",
              startLine: 3,
            }),
            edges: [{ kind: "calls", line: 4 }],
          },
          {
            node: node({
              id: "b1",
              name: "b1",
              kind: "function",
              filePath: "src/b.ts",
              startLine: 1,
            }),
            edges: [{ kind: "calls", line: 2 }],
          },
          {
            node: node({
              id: "c1",
              name: "c1",
              kind: "function",
              filePath: "src/c.ts",
              startLine: 1,
            }),
            edges: [{ kind: "calls", line: 2 }],
          },
          {
            node: node({
              id: "d1",
              name: "d1",
              kind: "function",
              filePath: "src/d.ts",
              startLine: 1,
            }),
            edges: [{ kind: "calls", line: 2 }],
          },
          {
            node: node({
              id: "e1",
              name: "e1",
              kind: "function",
              filePath: "src/e.ts",
              startLine: 1,
            }),
            edges: [{ kind: "calls", line: 2 }],
          },
          {
            node: node({
              id: "f1",
              name: "f1",
              kind: "function",
              filePath: "src/f.ts",
              startLine: 1,
            }),
            edges: [{ kind: "calls", line: 2 }],
          },
        ]

        const mapped = mapCallerRows({
          rows,
          selfId: "fn:self",
          targetFilePath: "src/target.ts",
          memberName: null,
          wantSnippets: true,
          readFileLines: reader,
        })

        // Self-call filtered out -> 7 callers total
        assert.strictEqual(mapped.totalProdCallers, 7)
        // Round-robin assigns 1 snippet per distinct file (a, b, c, d, e, f) so f.ts is NOT starved!
        const snippetFiles = mapped.callers
          .filter((c) => c.snippet !== null && c.snippet !== undefined)
          .map((c) => c.filePath)
          .sort()
        assert.deepStrictEqual(snippetFiles, [
          "src/a.ts",
          "src/b.ts",
          "src/c.ts",
          "src/d.ts",
          "src/e.ts",
          "src/f.ts",
        ])

        const callees = mapCalleeRows({
          rows: [
            { node: selfNode, edges: [{ kind: "calls", line: 5 }] },
            {
              node: node({ id: "t1", name: "Related", kind: "interface", filePath: "src/t.ts" }),
              edges: [{ kind: "references", line: 5 }],
            },
            {
              node: node({
                id: "t2",
                name: "UnrelatedArm",
                kind: "interface",
                filePath: "src/t.ts",
              }),
              edges: [{ kind: "references", line: 20 }],
            },
          ],
          selfId: "fn:self",
          scopeToLine: 5,
        })
        assert.deepStrictEqual(
          callees.map((c) => c.symbolName),
          ["Related"],
        )

        // Verify caller-type works even when wantCallers=false AND does not mutate baseSchemaNodes
        const baseSchemaNodes: Array<RawGraphNode> = []
        const callerTypeTarget = node({
          id: "ty:CallerType",
          name: "CallerOnlyType",
          kind: "interface",
          filePath: "src/other.ts",
        })
        const callerRowA1 = rows[1]
        assert.isDefined(callerRowA1)
        const ctx1 = hydrateLocationContext({
          filePath: "src/target.ts",
          line: 2,
          wantCallers: false,
          wantCallerSnippets: false,
          wantCallees: false,
          wantCalleeSignatures: false,
          wantNearbyTypes: true,
          nearbyTypeScopes: ["caller-type", "same-file"],
          fileNodes: [selfNode],
          callerRows: [callerRowA1],
          calleeRows: [],
          callerCalleesByNodeId: new Map([
            ["a1", [{ node: callerTypeTarget, edges: [{ kind: "references", line: 2 }] }]],
          ]),
          baseSchemaNodes,
          importedFiles: new Set(),
          readFileLines: reader,
        })
        assert.strictEqual(ctx1.callers.length, 0)
        assert.deepStrictEqual(
          ctx1.nearbyTypes.map((t) => [t.name, t.proximity]),
          [["CallerOnlyType", "caller-type"]],
        )
        // Shared baseSchemaNodes array was NOT mutated!
        assert.strictEqual(baseSchemaNodes.length, 0)
      }),
  )
})

describe("graph intelligence: confidence, 2-hop callers, unlinked refs, rationale, cycles", () => {
  it.effect("classifies caller edge confidence from provenance, resolver, and score", () =>
    Effect.sync(() => {
      assert.strictEqual(classifyEdgeConfidence([{ kind: "calls" }]), "exact")
      assert.strictEqual(
        classifyEdgeConfidence([{ kind: "calls", resolvedBy: "import", confidence: 0.9 }]),
        "exact",
      )
      assert.strictEqual(classifyEdgeConfidence([{ kind: "calls", provenance: "scip" }]), "exact")
      assert.strictEqual(
        classifyEdgeConfidence([{ kind: "calls", resolvedBy: "instance-method", confidence: 0.9 }]),
        "exact",
      )
      assert.strictEqual(
        classifyEdgeConfidence([{ kind: "calls", resolvedBy: "function-ref", confidence: 0.95 }]),
        "inferred",
      )
      assert.strictEqual(
        classifyEdgeConfidence([{ kind: "calls", resolvedBy: "instance-method", confidence: 0.7 }]),
        "inferred",
      )
      assert.strictEqual(
        classifyEdgeConfidence([
          { kind: "calls", resolvedBy: "import", confidence: 0.9 },
          { kind: "calls", provenance: "heuristic" },
        ]),
        "heuristic",
      )
      assert.strictEqual(
        classifyEdgeConfidence([{ kind: "calls", resolvedBy: "fuzzy", confidence: 0.5 }]),
        "heuristic",
      )

      const mapped = mapCallerRows({
        rows: [
          {
            node: node({ id: "c1", name: "viaAny", kind: "function", filePath: "src/a.ts" }),
            edges: [{ kind: "calls", line: 2, resolvedBy: "instance-method", confidence: 0.7 }],
          },
        ],
        selfId: "self",
        targetFilePath: "src/self.ts",
        memberName: null,
        wantSnippets: false,
        readFileLines: () => null,
      })
      assert.strictEqual(mapped.callers[0]?.confidence, "inferred")
    }),
  )

  it.effect(
    "maps 2-hop production callers through 1-hop callers, excluding self, tests, files, and 1-hop nodes",
    () =>
      Effect.sync(() => {
        const impactNode = (id: string, name: string, filePath: string, kind = "function") => ({
          id,
          name,
          kind,
          filePath,
          startLine: 1,
        })
        const impact: RawImpactGraph = {
          symbolId: "self",
          nodes: [
            impactNode("self", "parse", "src/parser.ts"),
            impactNode("v1", "handle", "src/route.ts"),
            impactNode("v2", "localUse", "src/parser.ts"),
            impactNode("u1", "sync", "src/route.ts"),
            impactNode("u2", "cron", "src/jobs/cron.ts"),
            impactNode("u3", "sameFileWrapper", "src/parser.ts"),
            impactNode("t1", "testCase", "tests/route.test.ts"),
            impactNode("f1", "route.ts", "src/route.ts", "file"),
            impactNode("k1", "Container", "src/route.ts", "class"),
          ],
          edges: [
            { source: "v1", target: "self", kind: "calls" },
            { source: "v2", target: "self", kind: "calls" },
            { source: "u1", target: "v1", kind: "calls" },
            { source: "u2", target: "v1", kind: "calls" },
            { source: "u2", target: "v2", kind: "references" },
            { source: "u3", target: "v2", kind: "calls" },
            { source: "t1", target: "v1", kind: "calls" },
            { source: "f1", target: "v1", kind: "imports" },
            { source: "k1", target: "v1", kind: "contains" },
            { source: "v2", target: "v1", kind: "calls" },
            { source: "self", target: "v1", kind: "calls" },
          ],
        }
        const callerRows: ReadonlyArray<RawCallSiteRow> = [
          {
            node: node({ id: "v1", name: "handle", kind: "function", filePath: "src/route.ts" }),
            edges: [{ kind: "calls", line: 3 }],
          },
          {
            node: node({ id: "v2", name: "localUse", kind: "function", filePath: "src/parser.ts" }),
            edges: [{ kind: "calls", line: 9 }],
          },
        ]

        const result = mapTransitiveCallers({
          impact,
          callerRows,
          selfId: "self",
          targetFilePath: "src/parser.ts",
        })
        assert.strictEqual(result.totalTransitiveProdCallers, 3)
        assert.deepStrictEqual(
          result.transitiveCallers.map((c) => [c.symbolName, c.viaSymbol, c.relationships]),
          [
            ["cron", "handle", ["calls", "references"]],
            ["sync", "handle", ["calls"]],
            ["sameFileWrapper", "localUse", ["calls"]],
          ],
        )

        const many: RawImpactGraph = {
          symbolId: "self",
          nodes: [
            impactNode("v1", "handle", "src/route.ts"),
            ...Array.from({ length: 7 }, (_, i) => impactNode(`u${i}`, `up${i}`, `src/up${i}.ts`)),
          ],
          edges: Array.from({ length: 7 }, (_, i) => ({
            source: `u${i}`,
            target: "v1",
            kind: "calls",
          })),
        }
        const capped = mapTransitiveCallers({
          impact: many,
          callerRows,
          selfId: "self",
          targetFilePath: "src/parser.ts",
        })
        assert.strictEqual(capped.totalTransitiveProdCallers, 7)
        assert.strictEqual(capped.transitiveCallers.length, 5)
        assert.strictEqual(
          mapTransitiveCallers({
            impact: undefined,
            callerRows,
            selfId: "self",
            targetFilePath: "src/parser.ts",
          }).totalTransitiveProdCallers,
          0,
        )
      }),
  )

  it.effect(
    "excludes test callers and non-matching interface-member callers from 1-hop bridges",
    () =>
      Effect.sync(() => {
        const files = new Map<string, ReadonlyArray<string>>([
          ["src/order.ts", ["export interface Order {", "  id: string", "  meta: any", "}"]],
          [
            "src/idConsumer.ts",
            ["export function readId(order: Order) {", "  return order.id", "}"],
          ],
          [
            "src/metaConsumer.ts",
            ["export function readMeta(order: Order) {", "  return order.meta", "}"],
          ],
          [
            "tests/order.test.ts",
            ["export function makeOrder(order: Order) {", "  return order.meta", "}"],
          ],
        ])
        const reader = (filePath: string) => files.get(filePath) ?? null

        const orderNode = node({
          id: "iface:Order",
          name: "Order",
          kind: "interface",
          filePath: "src/order.ts",
          startLine: 1,
          endLine: 4,
        })
        const readIdNode = node({
          id: "fn:readId",
          name: "readId",
          kind: "function",
          filePath: "src/idConsumer.ts",
          startLine: 1,
          endLine: 3,
        })
        const readMetaNode = node({
          id: "fn:readMeta",
          name: "readMeta",
          kind: "function",
          filePath: "src/metaConsumer.ts",
          startLine: 1,
          endLine: 3,
        })
        const testHelperNode = node({
          id: "fn:makeOrder",
          name: "makeOrder",
          kind: "function",
          filePath: "tests/order.test.ts",
          startLine: 1,
          endLine: 3,
        })

        const impactGraph: RawImpactGraph = {
          symbolId: "iface:Order",
          nodes: [
            {
              id: "iface:Order",
              name: "Order",
              kind: "interface",
              filePath: "src/order.ts",
              startLine: 1,
            },
            {
              id: "fn:readId",
              name: "readId",
              kind: "function",
              filePath: "src/idConsumer.ts",
              startLine: 1,
            },
            {
              id: "fn:readMeta",
              name: "readMeta",
              kind: "function",
              filePath: "src/metaConsumer.ts",
              startLine: 1,
            },
            {
              id: "fn:makeOrder",
              name: "makeOrder",
              kind: "function",
              filePath: "tests/order.test.ts",
              startLine: 1,
            },
            {
              id: "fn:idRoute",
              name: "idRoute",
              kind: "function",
              filePath: "src/routes/id.ts",
              startLine: 1,
            },
            {
              id: "fn:metaRoute",
              name: "metaRoute",
              kind: "function",
              filePath: "src/routes/meta.ts",
              startLine: 1,
            },
            {
              id: "fn:harness",
              name: "harness",
              kind: "function",
              filePath: "src/dev/harness.ts",
              startLine: 1,
            },
          ],
          edges: [
            { source: "fn:readId", target: "iface:Order", kind: "references" },
            { source: "fn:readMeta", target: "iface:Order", kind: "references" },
            { source: "fn:makeOrder", target: "iface:Order", kind: "references" },
            { source: "fn:idRoute", target: "fn:readId", kind: "calls" },
            { source: "fn:metaRoute", target: "fn:readMeta", kind: "calls" },
            { source: "fn:harness", target: "fn:makeOrder", kind: "calls" },
          ],
        }

        const ctx = hydrateLocationContext({
          filePath: "src/order.ts",
          line: 3,
          wantCallers: true,
          wantCallerSnippets: false,
          wantCallees: false,
          wantCalleeSignatures: false,
          wantNearbyTypes: false,
          wantTransitiveCallers: true,
          impactGraph,
          fileNodes: [orderNode],
          callerRows: [
            { node: readIdNode, edges: [{ kind: "references", line: 1 }] },
            { node: readMetaNode, edges: [{ kind: "references", line: 1 }] },
            { node: testHelperNode, edges: [{ kind: "references", line: 1 }] },
          ],
          calleeRows: [],
          callerCalleesByNodeId: new Map(),
          baseSchemaNodes: [],
          importedFiles: new Set(),
          readFileLines: reader,
        })

        assert.strictEqual(ctx.enclosingSymbol?.memberName, "meta")
        assert.strictEqual(ctx.totalProdCallers, 1)
        assert.strictEqual(ctx.totalTransitiveProdCallers, 1)
        assert.deepStrictEqual(
          (ctx.transitiveCallers ?? []).map((c) => [c.symbolName, c.viaSymbol]),
          [["metaRoute", "readMeta"]],
        )
      }),
  )

  it.effect("filters unlinked call sites by rarity, self, tests, and runtime namespaces", () =>
    Effect.sync(() => {
      const ref = (fromNodeId: string, referenceName: string, filePath: string, line: number) => ({
        fromNodeId,
        referenceName,
        referenceKind: "calls",
        filePath,
        line,
      })
      const result = mapUnlinkedCallSites({
        group: {
          symbolName: "persistInvoice",
          total: 10,
          refs: [
            // First 8 refs are filtered out (tests, self, runtime namespace, non-call),
            // while production call sites sit at indices 9-10 within the 25-ref rarity window.
            ref("t1", "mock.persistInvoice", "tests/a.test.ts", 1),
            ref("t2", "mock.persistInvoice", "tests/b.test.ts", 2),
            ref("t3", "mock.persistInvoice", "tests/c.test.ts", 3),
            ref("t4", "mock.persistInvoice", "tests/d.test.ts", 4),
            ref("self", "this.persistInvoice", "src/self.ts", 3),
            ref("n4", "Effect.persistInvoice", "src/b.ts", 2),
            { ...ref("n6", "PersistInvoice", "src/types.ts", 1), referenceKind: "type_of" },
            ref("n2", "store.persistInvoice", "src/a.ts", 9),
            ref("n2", "store.persistInvoice", "src/a.ts", 9),
            ref("n1", "target.persistInvoice", "src/z.ts", 4),
            ref("n5", "registry.persistInvoice", "src/a.ts", 2),
          ],
        },
        selfId: "self",
      })
      assert.deepStrictEqual(
        result.unlinkedCallSites.map((r) => `${r.filePath}:${r.line}:${r.referenceName}`),
        [
          "src/a.ts:2:registry.persistInvoice",
          "src/a.ts:9:store.persistInvoice",
          "src/z.ts:4:target.persistInvoice",
        ],
      )
      assert.strictEqual(result.totalUnlinkedCallSites, 3)

      const generic = mapUnlinkedCallSites({
        group: { symbolName: "render", total: 26, refs: [ref("n1", "x.render", "src/a.ts", 1)] },
        selfId: "self",
      })
      assert.strictEqual(generic.unlinkedCallSites.length, 0)
      assert.strictEqual(generic.totalUnlinkedCallSites, 0)

      const allFiltered = mapUnlinkedCallSites({
        group: { symbolName: "x", total: 1, refs: [ref("self", "this.x", "src/self.ts", 1)] },
        selfId: "self",
      })
      assert.strictEqual(allFiltered.totalUnlinkedCallSites, 0)
    }),
  )

  it.effect("resolves unlinked lookup names by memberName on passive types", () =>
    Effect.sync(() => {
      const orderLines = ["export interface Order {", "  persistInvoice(raw: any): void", "}"]
      const orderNode = node({
        id: "iface:Order",
        name: "Order",
        kind: "interface",
        filePath: "src/order.ts",
        startLine: 1,
        endLine: 3,
      })
      const memberSym = findEnclosingSymbol([orderNode], 2, orderLines)
      assert.strictEqual(resolveUnlinkedLookupName(memberSym), "persistInvoice")

      const bareSym = findEnclosingSymbol([orderNode], 1, orderLines)
      assert.strictEqual(resolveUnlinkedLookupName(bareSym), null)

      const fnNode = node({
        id: "fn:persistInvoice",
        name: "persistInvoice",
        kind: "function",
        filePath: "src/invoice.ts",
        startLine: 1,
        endLine: 3,
      })
      const fnSym = findEnclosingSymbol([fnNode], 2, ["export function persistInvoice() {}"])
      assert.strictEqual(resolveUnlinkedLookupName(fnSym), "persistInvoice")
      assert.strictEqual(resolveUnlinkedLookupName(null), null)
    }),
  )

  it.effect("extracts rationale tags and doc references only from comments", () =>
    Effect.sync(() => {
      const lines = [
        "// Billing parser module. See RFC 9110 for header semantics.",
        "// NOTE: shared by every route handler",
        "",
        'import { x } from "./x.js"',
        "// HACK: not a header comment once code has started",
        "",
        "/**",
        " * Parse an invoice payload.",
        " * WHY: upstream sends amounts as strings; ADR-14 records the decision.",
        " */",
        "export function parse(raw: string): unknown {",
        '  const why = "WHY: string literal, not a comment"',
        "  // INVARIANT: amountCents is never negative",
        "  // see ADR 0014 and ADR-0014 again",
        "  return why // RATIONALE: trailing code comment is ignored",
        "}",
      ]
      const symbol = new SymbolRef({
        id: "fn:parse",
        name: "parse",
        qualifiedName: "parse",
        kind: "function",
        filePath: "src/parse.ts",
        startLine: 11,
        endLine: 16,
        signature: null,
      })
      const notes = extractRationaleNotes(lines, symbol)
      assert.deepStrictEqual(
        notes.map((n) => [n.kind, n.tag, n.line, n.scope]),
        [
          ["rationale", "WHY", 9, "symbol"],
          ["rationale", "INVARIANT", 13, "symbol"],
          ["doc-ref", "ADR-0014", 14, "symbol"],
          ["doc-ref", "RFC-9110", 1, "file"],
          ["rationale", "NOTE", 2, "file"],
        ],
      )
      assert.strictEqual(
        notes[0]?.text,
        "upstream sends amounts as strings; ADR-14 records the decision.",
      )

      const fileOnly = extractRationaleNotes(lines, null)
      assert.deepStrictEqual(
        fileOnly.map((n) => n.tag),
        ["RFC-9110", "NOTE"],
      )
      assert.deepStrictEqual(extractRationaleNotes(null, symbol), [])

      const long = extractRationaleNotes([`// WHY: ${"x".repeat(300)}`], null)
      assert.strictEqual(long[0]?.text.length, 200)

      const crowded = extractRationaleNotes(
        Array.from({ length: 10 }, (_, i) => `// NOTE: reason ${i}`),
        null,
      )
      assert.strictEqual(crowded.length, 6)
    }),
  )

  it.effect(
    "handles shebangs, unstarred block comments, JSX comments, regexes, and ignores template literal bodies",
    () =>
      Effect.sync(() => {
        const lines = [
          "#!/usr/bin/env node",
          "/*",
          "  Module header without leading stars.",
          "",
          "  WHY: CLI entrypoint runs before config bootstrap.",
          "  See ADR-42 for exit code semantics.",
          "*/",
          'import { render } from "./ui.js"',
          "",
          "/*",
          "  Unstarred symbol header block.",
          "  IMPORTANT: preserve key order for snapshot stability.",
          "*/",
          "export function Panel(props: { readonly title: string }) {",
          "  const pattern = /\\/\\*|`/g",
          "  const markdown = `",
          "// WHY: fake line comment inside template literal",
          "* NOTE: fake markdown bullet inside template literal",
          "/* HACK: fake block comment inside template literal */",
          `${"$"}{JSON.stringify({ title: props.title })}`,
          "// INVARIANT: still inside template after interpolation",
          "`",
          "  const mult = 1",
          "    * 2",
          "  // RATIONALE: real comment after template and regex",
          "  {/* WHY: single-line JSX comment */}",
          "  {/*",
          "    NOTE: multi-line unstarred JSX comment",
          "  */}",
          "  return render(pattern, markdown, mult)",
          "}",
        ]
        const symbol = new SymbolRef({
          id: "fn:Panel",
          name: "Panel",
          qualifiedName: "Panel",
          kind: "function",
          filePath: "src/panel.tsx",
          startLine: 14,
          endLine: 31,
          signature: null,
        })
        const notes = extractRationaleNotes(lines, symbol)
        assert.deepStrictEqual(
          notes.map((n) => [n.kind, n.tag, n.line, n.scope, n.text]),
          [
            ["rationale", "IMPORTANT", 12, "symbol", "preserve key order for snapshot stability."],
            ["rationale", "RATIONALE", 25, "symbol", "real comment after template and regex"],
            ["rationale", "WHY", 26, "symbol", "single-line JSX comment"],
            ["rationale", "NOTE", 28, "symbol", "multi-line unstarred JSX comment"],
            ["rationale", "WHY", 5, "file", "CLI entrypoint runs before config bootstrap."],
            ["doc-ref", "ADR-0042", 6, "file", "See ADR-42 for exit code semantics."],
          ],
        )
        assert.strictEqual(scanCommentLines(lines), scanCommentLines(lines))
      }),
  )

  it.effect(
    "ignores JSX text looking like comments while extracting real JSX comments and expression comments",
    () =>
      Effect.sync(() => {
        const lines = [
          "export const CodePreview = <T extends string>({ items }: { readonly items: ReadonlyArray<T> }) => {",
          "  return (",
          '    <div className="preview">',
          "      <pre>",
          "        // WHY: rendered code example inside pre, not a JS comment",
          "        /* NOTE: rendered block text, not a JS comment */",
          "      </pre>",
          "      {/* WHY: real single-line JSX comment inside element */}",
          "      {items.map((item) => {",
          "        // IMPORTANT: keep stable key inside JSX expression",
          "        return <span key={item}>{item}</span>",
          "      })}",
          "    </div>",
          "  )",
          "}",
        ]
        const symbol = new SymbolRef({
          id: "fn:CodePreview",
          name: "CodePreview",
          qualifiedName: "CodePreview",
          kind: "constant",
          filePath: "src/CodePreview.tsx",
          startLine: 1,
          endLine: 15,
          signature: null,
        })
        const notes = extractRationaleNotes(lines, symbol)
        assert.deepStrictEqual(
          notes.map((n) => [n.tag, n.line, n.text]),
          [
            ["WHY", 8, "real single-line JSX comment inside element"],
            ["IMPORTANT", 10, "keep stable key inside JSX expression"],
          ],
        )
        assert.strictEqual(
          scanCommentLines(lines, { jsx: true }),
          scanCommentLines(lines, { jsx: true }),
        )
      }),
  )

  it.effect(
    "preserves multiline quoted strings/JSX attributes and recognizes regexes after control-flow parens",
    () =>
      Effect.sync(() => {
        const lines = [
          "export function check(flag: boolean, checkFn: (x: string) => boolean) {",
          '  const continued = "first line \\',
          "// WHY: inside backslash-continued string, not a comment",
          '  end"',
          '  if (checkFn("x") && flag) /[`]/.test("x")',
          "  // WHY: real comment after control-flow regex",
          "  return (",
          '    <div title="line one',
          "// NOTE: inside multiline JSX attribute, not a comment",
          '    line two">',
          "      {/* RATIONALE: real JSX comment after multiline attribute */}",
          "    </div>",
          "  )",
          "}",
        ]
        const symbol = new SymbolRef({
          id: "fn:check",
          name: "check",
          qualifiedName: "check",
          kind: "function",
          filePath: "src/check.tsx",
          startLine: 1,
          endLine: 14,
          signature: null,
        })
        const notes = extractRationaleNotes(lines, symbol)
        assert.deepStrictEqual(
          notes.map((n) => [n.tag, n.line, n.text]),
          [
            ["WHY", 6, "real comment after control-flow regex"],
            ["RATIONALE", 11, "real JSX comment after multiline attribute"],
          ],
        )

        const postfixLines = [
          "export function math(n: number, obj: { readonly return: number; readonly if: (v: number) => number }) {",
          "  const half = n++ / 2; const text = `",
          "// WHY: inside template after postfix ++ division",
          "`",
          "  const other = n-- / 2 / obj.return / obj.if(1)",
          "  // WHY: real comment after postfix division and template",
          "  return half + other + text.length",
          "}",
        ]
        const mathSym = new SymbolRef({
          id: "fn:math",
          name: "math",
          qualifiedName: "math",
          kind: "function",
          filePath: "src/math.ts",
          startLine: 1,
          endLine: 8,
          signature: null,
        })
        assert.deepStrictEqual(
          extractRationaleNotes(postfixLines, mathSym).map((n) => [n.tag, n.line, n.text]),
          [["WHY", 6, "real comment after postfix division and template"]],
        )

        const tsxEdgeLines = [
          "export const identity = <const T,>(value: T) => (",
          "  // WHY: keep literal types intact",
          "  value",
          ")",
          "export function WindowsPath() {",
          "  return (",
          '    <div title="C:\\">',
          "      {/* WHY: literal backslash closes JSX attribute before this comment */}",
          "    </div>",
          "  )",
          "}",
        ]
        const idSym = new SymbolRef({
          id: "fn:identity",
          name: "identity",
          qualifiedName: "identity",
          kind: "constant",
          filePath: "src/edges.tsx",
          startLine: 1,
          endLine: 4,
          signature: null,
        })
        assert.deepStrictEqual(
          extractRationaleNotes(tsxEdgeLines, idSym).map((n) => [n.tag, n.line, n.text]),
          [["WHY", 2, "keep literal types intact"]],
        )
        const winSym = new SymbolRef({
          id: "fn:WindowsPath",
          name: "WindowsPath",
          qualifiedName: "WindowsPath",
          kind: "function",
          filePath: "src/edges.tsx",
          startLine: 5,
          endLine: 11,
          signature: null,
        })
        assert.deepStrictEqual(
          extractRationaleNotes(tsxEdgeLines, winSym).map((n) => [n.tag, n.line, n.text]),
          [["WHY", 8, "literal backslash closes JSX attribute before this comment"]],
        )
      }),
  )

  it.effect("rotates, deduplicates, and orders import cycles for a file", () =>
    Effect.sync(() => {
      const cycles = extractImportCyclesForFile("src/a.ts", [
        ["src/b.ts", "src/c.ts", "src/a.ts"],
        ["src/x.ts", "src/y.ts"],
        ["src/b.ts", "src/a.ts"],
        ["src/a.ts", "src/b.ts"],
        ["src/a.ts", "src/d.ts"],
      ])
      assert.deepStrictEqual(
        cycles.map((c) => c.files),
        [
          ["src/a.ts", "src/b.ts"],
          ["src/a.ts", "src/d.ts"],
          ["src/a.ts", "src/b.ts", "src/c.ts"],
        ],
      )
      assert.strictEqual(
        extractImportCyclesForFile("src/a.ts", [["src/a.ts", "src/b.ts"]], 0).length,
        0,
      )
    }),
  )

  it.effect(
    "wires transitive, unlinked, rationale, and cycle evidence into hydrateLocationContext",
    () =>
      Effect.sync(() => {
        const fileLines = ["// WHY: keep parser lenient", "export function parse() {", "}"]
        const selfNode = node({
          id: "self",
          name: "parse",
          kind: "function",
          filePath: "src/parse.ts",
          startLine: 2,
          endLine: 3,
          isExported: true,
        })
        const callerRows: ReadonlyArray<RawCallSiteRow> = [
          {
            node: node({ id: "v1", name: "handle", kind: "function", filePath: "src/route.ts" }),
            edges: [{ kind: "calls", line: 2, resolvedBy: "import", confidence: 0.9 }],
          },
        ]
        const base = {
          filePath: "src/parse.ts",
          line: 2,
          wantCallers: true,
          wantCallerSnippets: false,
          wantCallees: false,
          wantCalleeSignatures: false,
          wantNearbyTypes: false,
          fileNodes: [selfNode],
          callerRows,
          calleeRows: [],
          callerCalleesByNodeId: new Map(),
          baseSchemaNodes: [],
          importedFiles: new Set<string>(),
          readFileLines: () => fileLines,
          impactGraph: {
            symbolId: "self",
            nodes: [
              {
                id: "v1",
                name: "handle",
                kind: "function",
                filePath: "src/route.ts",
                startLine: 1,
              },
              { id: "u1", name: "sync", kind: "function", filePath: "src/route.ts", startLine: 8 },
            ],
            edges: [{ source: "u1", target: "v1", kind: "calls" }],
          },
          unlinkedGroup: {
            symbolName: "parse",
            total: 1,
            refs: [
              {
                fromNodeId: "n9",
                referenceName: "p.parse",
                referenceKind: "calls",
                filePath: "src/dyn.ts",
                line: 4,
              },
            ],
          },
          allImportCycles: [["src/route.ts", "src/parse.ts"]],
        }

        const full = hydrateLocationContext({ ...base, wantImportCycles: true })
        assert.strictEqual(full.callers[0]?.confidence, "exact")
        assert.deepStrictEqual(
          full.transitiveCallers?.map((c) => c.symbolName),
          ["sync"],
        )
        assert.strictEqual(full.totalTransitiveProdCallers, 1)
        assert.deepStrictEqual(
          full.unlinkedCallSites?.map((r) => r.referenceName),
          ["p.parse"],
        )
        assert.deepStrictEqual(
          full.rationaleNotes?.map((n) => [n.tag, n.scope]),
          [["WHY", "symbol"]],
        )
        assert.deepStrictEqual(full.importCycles?.[0]?.files, ["src/parse.ts", "src/route.ts"])

        const optedOut = hydrateLocationContext({ ...base, wantTransitiveCallers: false })
        assert.strictEqual(optedOut.transitiveCallers, undefined)
        assert.strictEqual(optedOut.importCycles, undefined)
        assert.strictEqual(optedOut.unlinkedCallSites?.length, 1)

        const noCallers = hydrateLocationContext({ ...base, wantCallers: false })
        assert.strictEqual(noCallers.transitiveCallers, undefined)
        assert.strictEqual(noCallers.unlinkedCallSites, undefined)
        assert.strictEqual(noCallers.rationaleNotes?.length, 1)
      }),
  )

  it.effect(
    "extractCalleeDocstring prioritizes @deprecated tags and trims JSDoc syntax cleanly",
    () =>
      Effect.sync(() => {
        assert.isNull(extractCalleeDocstring(null))
        assert.isNull(extractCalleeDocstring("   "))
        assert.strictEqual(
          extractCalleeDocstring(
            "/**\n * Long summary paragraph explaining legacy behavior.\n * Second line of prose.\n * @deprecated Use parseInvoiceV2 instead.\n */",
          ),
          "@deprecated Use parseInvoiceV2 instead.",
        )
        assert.strictEqual(
          extractCalleeDocstring(
            "/**\n * Legacy invoice formatter.\n * @deprecated\n * Use formatInvoiceV2 instead.\n * Pass options as a second arg.\n * @param id Invoice ID\n */",
          ),
          "@deprecated Use formatInvoiceV2 instead. Pass options as a second arg.",
        )
        assert.strictEqual(
          extractCalleeDocstring("/**\n * Formats a currency amount.\n * Returns USD text.\n */"),
          "Formats a currency amount. Returns USD text.",
        )
      }),
  )

  it.effect(
    "mapFileImporters separates production and test importers and respects limit/includeSnippets",
    () =>
      Effect.sync(() => {
        const importers: ReadonlyArray<RawFileImporter> = [
          {
            filePath: "src/b.ts",
            importLine: 1,
            importStatement: 'import { foo } from "./index.js"',
          },
          {
            filePath: "tests/a.test.ts",
            importLine: 1,
            importStatement: 'import { foo } from "../src/index.js"',
          },
          {
            filePath: "src/a.ts",
            importLine: 2,
            importStatement: 'import { bar } from "./index.js"',
          },
        ]
        const reader = (filePath: string) =>
          filePath === "src/a.ts"
            ? ["// header", 'import { bar } from "./index.js"', "export const x = bar()"]
            : null

        const prodOnly = mapFileImporters({
          importers,
          limit: 1,
          includeSnippets: true,
          readFileLines: reader,
        })
        assert.strictEqual(prodOnly.totalFileImporters, 2)
        assert.strictEqual(prodOnly.totalTestFileImporters, 1)
        assert.strictEqual(prodOnly.fileImporters.length, 1)
        assert.strictEqual(prodOnly.fileImporters[0]?.filePath, "src/a.ts")
        assert.isTrue(
          (prodOnly.fileImporters[0]?.snippet ?? "").includes('import { bar } from "./index.js"'),
        )

        const withTests = mapFileImporters({
          importers,
          includeTests: true,
          limit: 5,
          readFileLines: reader,
        })
        assert.deepStrictEqual(
          withTests.fileImporters.map((imp) => imp.filePath),
          ["src/a.ts", "src/b.ts", "tests/a.test.ts"],
        )
      }),
  )

  it.effect(
    "hydrates fileImporters and line-scoped import callees with docstrings when enclosingSymbol is null",
    () =>
      Effect.sync(() => {
        const legacyFn = node({
          id: "fn:legacy",
          name: "formatInvoice",
          kind: "function",
          filePath: "src/legacy.ts",
          startLine: 5,
          endLine: 8,
          signature: "(id: string): string",
          docstring: "Formats an invoice.\n@deprecated Use formatInvoiceV2 instead.",
        })
        const otherFn = node({
          id: "fn:other",
          name: "otherHelper",
          kind: "function",
          filePath: "src/other.ts",
          startLine: 1,
          endLine: 3,
          signature: "(): void",
        })
        const ctx = hydrateLocationContext({
          filePath: "src/consumer.ts",
          line: 1,
          wantCallers: false,
          wantCallerSnippets: false,
          wantCallees: true,
          wantCalleeSignatures: true,
          wantCalleeDocstrings: true,
          wantNearbyTypes: false,
          wantFileImporters: true,
          fileImporterRows: [
            {
              filePath: "src/app.ts",
              importLine: 3,
              importStatement: 'import { run } from "./consumer.js"',
            },
          ],
          fileNodes: [
            node({
              id: "file:src/consumer.ts",
              name: "consumer.ts",
              kind: "file",
              filePath: "src/consumer.ts",
              startLine: 1,
              endLine: 10,
            }),
          ],
          callerRows: [],
          calleeRows: [
            { node: legacyFn, edges: [{ kind: "imports", line: 1 }] },
            { node: otherFn, edges: [{ kind: "imports", line: 4 }] },
          ],
          callerCalleesByNodeId: new Map(),
          baseSchemaNodes: [],
          importedFiles: new Set(),
          readFileLines: () => ['import { formatInvoice } from "./legacy.js"'],
        })

        assert.isNull(ctx.enclosingSymbol)
        assert.strictEqual(ctx.callees.length, 1)
        assert.strictEqual(ctx.callees[0]?.symbolName, "formatInvoice")
        assert.strictEqual(ctx.callees[0]?.docstring, "@deprecated Use formatInvoiceV2 instead.")
        assert.strictEqual(ctx.fileImporters?.length, 1)
        assert.strictEqual(ctx.fileImporters?.[0]?.filePath, "src/app.ts")
        assert.strictEqual(ctx.totalFileImporters, 1)
      }),
  )

  it.effect(
    "matches top-level import callees by statement span and identifier without leaking adjacent lines",
    () =>
      Effect.sync(() => {
        const alphaFn = node({
          id: "fn:alpha",
          name: "alpha",
          kind: "function",
          filePath: "src/a.ts",
          startLine: 1,
          endLine: 3,
          docstring: "@deprecated alpha old",
        })
        const legacyFn = node({
          id: "fn:legacy",
          name: "legacyFn",
          kind: "function",
          filePath: "src/b.ts",
          startLine: 1,
          endLine: 3,
          docstring: "@deprecated Use modernFn instead.",
        })
        const betaFn = node({
          id: "fn:beta",
          name: "beta",
          kind: "function",
          filePath: "src/c.ts",
          startLine: 1,
          endLine: 3,
          docstring: "@deprecated beta old",
        })
        const linelessFn = node({
          id: "fn:lineless",
          name: "linelessFn",
          kind: "function",
          filePath: "src/d.ts",
          startLine: 1,
          endLine: 3,
          docstring: "@deprecated Use linelessV2 instead.",
        })

        // 1. Adjacent single-line imports: line 2 must NOT pick up line 1 or line 3
        const adjacentSource = [
          'import { alpha } from "./a.js"',
          'import { legacyFn } from "./b.js"',
          'import { beta } from "./c.js"',
        ]
        const adjacentCtx = hydrateLocationContext({
          filePath: "src/adjacent.ts",
          line: 2,
          wantCallers: false,
          wantCallerSnippets: false,
          wantCallees: true,
          wantCalleeSignatures: true,
          wantCalleeDocstrings: true,
          wantNearbyTypes: false,
          fileNodes: [],
          callerRows: [],
          calleeRows: [
            { node: alphaFn, edges: [{ kind: "imports", line: 1 }] },
            { node: legacyFn, edges: [{ kind: "imports", line: 2 }] },
            { node: betaFn, edges: [{ kind: "imports", line: 3 }] },
          ],
          callerCalleesByNodeId: new Map(),
          baseSchemaNodes: [],
          importedFiles: new Set(),
          readFileLines: () => adjacentSource,
        })
        assert.deepStrictEqual(
          adjacentCtx.callees.map((c) => c.symbolName),
          ["legacyFn"],
        )

        // 2. Multi-line import: edge indexed on line 1, diagnostic on line 4 (>1 line away)
        const multiLineSource = [
          "import {",
          "  alpha,",
          "  beta,",
          "  legacyFn,",
          '} from "./mod.js"',
        ]
        const multiLineCtx = hydrateLocationContext({
          filePath: "src/multiline.ts",
          line: 4,
          wantCallers: false,
          wantCallerSnippets: false,
          wantCallees: true,
          wantCalleeSignatures: true,
          wantCalleeDocstrings: true,
          wantNearbyTypes: false,
          fileNodes: [],
          callerRows: [],
          calleeRows: [
            { node: alphaFn, edges: [{ kind: "imports", line: 1 }] },
            { node: betaFn, edges: [{ kind: "imports", line: 1 }] },
            { node: legacyFn, edges: [{ kind: "imports", line: 1 }] },
          ],
          callerCalleesByNodeId: new Map(),
          baseSchemaNodes: [],
          importedFiles: new Set(),
          readFileLines: () => multiLineSource,
        })
        assert.deepStrictEqual(
          multiLineCtx.callees.map((c) => c.symbolName),
          ["legacyFn"],
        )
        assert.strictEqual(multiLineCtx.callees[0]?.docstring, "@deprecated Use modernFn instead.")

        // 3. Edge with no line number matches when the identifier appears on the diagnostic line
        const linelessCtx = hydrateLocationContext({
          filePath: "src/lineless.ts",
          line: 2,
          wantCallers: false,
          wantCallerSnippets: false,
          wantCallees: true,
          wantCalleeSignatures: true,
          wantCalleeDocstrings: true,
          wantNearbyTypes: false,
          fileNodes: [],
          callerRows: [],
          calleeRows: [
            { node: linelessFn, edges: [{ kind: "imports" }] },
            { node: alphaFn, edges: [{ kind: "imports" }] },
          ],
          callerCalleesByNodeId: new Map(),
          baseSchemaNodes: [],
          importedFiles: new Set(),
          readFileLines: () => [
            'import { alpha } from "./a.js"',
            'import { linelessFn } from "./d.js"',
          ],
        })
        assert.deepStrictEqual(
          linelessCtx.callees.map((c) => c.symbolName),
          ["linelessFn"],
        )

        // 4. Single-line default + named import keeps aliased/default symbol alongside sibling,
        // and a lineless symbol named like a keyword (`from`) never shadows in-span symbols.
        const defaultExportFn = node({
          id: "fn:legacyDefault",
          name: "legacyDefault",
          kind: "function",
          filePath: "src/mod.ts",
          startLine: 1,
          endLine: 3,
          docstring: "@deprecated Use newDefault instead.",
        })
        const keywordNamedFn = node({
          id: "fn:from",
          name: "from",
          kind: "function",
          filePath: "src/other.ts",
          startLine: 1,
          endLine: 3,
        })
        const defaultAndNamedCtx = hydrateLocationContext({
          filePath: "src/default-and-named.ts",
          line: 1,
          wantCallers: false,
          wantCallerSnippets: false,
          wantCallees: true,
          wantCalleeSignatures: true,
          wantCalleeDocstrings: true,
          wantNearbyTypes: false,
          fileNodes: [],
          callerRows: [],
          calleeRows: [
            { node: defaultExportFn, edges: [{ kind: "imports", line: 1 }] },
            { node: legacyFn, edges: [{ kind: "imports", line: 1 }] },
            { node: keywordNamedFn, edges: [{ kind: "imports" }] },
          ],
          callerCalleesByNodeId: new Map(),
          baseSchemaNodes: [],
          importedFiles: new Set(),
          readFileLines: () => ['import myAlias, { legacyFn } from "./mod.js"'],
        })
        assert.deepStrictEqual(
          defaultAndNamedCtx.callees.map((c) => c.symbolName),
          ["legacyFn", "legacyDefault"],
        )

        // 5. Lineless edges with the same symbol name are disambiguated by relative import
        // source, and ambiguous non-relative lineless edges are omitted.
        const parseA = node({
          id: "fn:parseA",
          name: "parse",
          kind: "function",
          filePath: "src/a.ts",
          startLine: 1,
          endLine: 3,
          docstring: "@deprecated Use parseA2.",
        })
        const parseB = node({
          id: "fn:parseB",
          name: "parse",
          kind: "function",
          filePath: "src/b.ts",
          startLine: 1,
          endLine: 3,
          docstring: "@deprecated Use parseB2.",
        })
        const disambiguatedCtx = hydrateLocationContext({
          filePath: "src/consumer.ts",
          line: 1,
          wantCallers: false,
          wantCallerSnippets: false,
          wantCallees: true,
          wantCalleeSignatures: true,
          wantCalleeDocstrings: true,
          wantNearbyTypes: false,
          fileNodes: [],
          callerRows: [],
          calleeRows: [
            { node: parseA, edges: [{ kind: "imports" }] },
            { node: parseB, edges: [{ kind: "imports" }] },
          ],
          callerCalleesByNodeId: new Map(),
          baseSchemaNodes: [],
          importedFiles: new Set(),
          readFileLines: () => [
            'import { parse as parseA } from "./a.js"',
            'import { parse as parseB } from "./b.js"',
          ],
        })
        assert.deepStrictEqual(
          disambiguatedCtx.callees.map((c) => c.filePath),
          ["src/a.ts"],
        )
        assert.strictEqual(disambiguatedCtx.callees[0]?.docstring, "@deprecated Use parseA2.")

        const ambiguousPkgCtx = hydrateLocationContext({
          filePath: "src/consumer.ts",
          line: 1,
          wantCallers: false,
          wantCallerSnippets: false,
          wantCallees: true,
          wantCalleeSignatures: true,
          wantCalleeDocstrings: true,
          wantNearbyTypes: false,
          fileNodes: [],
          callerRows: [],
          calleeRows: [
            { node: parseA, edges: [{ kind: "imports" }] },
            { node: parseB, edges: [{ kind: "imports" }] },
          ],
          callerCalleesByNodeId: new Map(),
          baseSchemaNodes: [],
          importedFiles: new Set(),
          readFileLines: () => ['import { parse } from "@acme/a"'],
        })
        assert.deepStrictEqual(ambiguousPkgCtx.callees, [])

        // 6. Lineless default import with a different local name resolves the target module's
        // default-exported symbol without attaching unrelated named exports from the same file.
        const linelessDefaultTarget = node({
          id: "fn:legacyDefault2",
          name: "legacyDefault",
          kind: "function",
          filePath: "src/legacy-default.ts",
          startLine: 1,
          endLine: 3,
          signature: "(id: string): string",
          docstring: "@deprecated Use modernDefault instead.",
        })
        const unrelatedNamedInSameFile = node({
          id: "fn:otherNamed",
          name: "otherNamed",
          kind: "function",
          filePath: "src/legacy-default.ts",
          startLine: 5,
          endLine: 7,
        })
        const linelessDefaultFiles = new Map<string, ReadonlyArray<string>>([
          ["src/default-consumer.ts", ['import formatInvoice from "./legacy-default.js"']],
          [
            "src/legacy-default.ts",
            [
              "export default function legacyDefault(id: string): string {",
              "  return id",
              "}",
              "",
              "export function otherNamed(): void {}",
            ],
          ],
        ])
        const linelessDefaultCtx = hydrateLocationContext({
          filePath: "src/default-consumer.ts",
          line: 1,
          wantCallers: false,
          wantCallerSnippets: false,
          wantCallees: true,
          wantCalleeSignatures: true,
          wantCalleeDocstrings: true,
          wantNearbyTypes: false,
          fileNodes: [],
          callerRows: [],
          calleeRows: [
            { node: linelessDefaultTarget, edges: [{ kind: "imports" }] },
            { node: unrelatedNamedInSameFile, edges: [{ kind: "imports" }] },
          ],
          callerCalleesByNodeId: new Map(),
          baseSchemaNodes: [],
          importedFiles: new Set(),
          readFileLines: (fp) => linelessDefaultFiles.get(fp) ?? null,
        })
        assert.deepStrictEqual(
          linelessDefaultCtx.callees.map((c) => c.symbolName),
          ["legacyDefault"],
        )
        assert.strictEqual(
          linelessDefaultCtx.callees[0]?.docstring,
          "@deprecated Use modernDefault instead.",
        )

        // 7. Local aliases (`import { parse as parseA } from "./a.js"`) do not match another
        // export in the same module whose real name equals the local alias (`parseA`).
        const sameModuleAliasCollision = node({
          id: "fn:parseAExport",
          name: "parseA",
          kind: "function",
          filePath: "src/a.ts",
          startLine: 5,
          endLine: 7,
          docstring: "@deprecated Unrelated export named parseA.",
        })
        const aliasDisambigCtx = hydrateLocationContext({
          filePath: "src/consumer.ts",
          line: 1,
          wantCallers: false,
          wantCallerSnippets: false,
          wantCallees: true,
          wantCalleeSignatures: true,
          wantCalleeDocstrings: true,
          wantNearbyTypes: false,
          fileNodes: [],
          callerRows: [],
          calleeRows: [
            { node: parseA, edges: [{ kind: "imports" }] },
            { node: sameModuleAliasCollision, edges: [{ kind: "imports" }] },
          ],
          callerCalleesByNodeId: new Map(),
          baseSchemaNodes: [],
          importedFiles: new Set(),
          readFileLines: () => [
            'import { parse as parseA } from "./a.js"',
            'import { parseA as other } from "./a.js"',
          ],
        })
        assert.deepStrictEqual(
          aliasDisambigCtx.callees.map((c) => c.symbolName),
          ["parse"],
        )

        // 8. Lineless import through a re-export barrel follows the re-export chain to the
        // original declaration file without matching unrelated modules.
        const barrelOriginLegacy = node({
          id: "fn:barrelLegacy",
          name: "legacy",
          kind: "function",
          filePath: "src/legacy.ts",
          startLine: 1,
          endLine: 3,
          docstring: "@deprecated Use modern instead.",
        })
        const unrelatedLegacy = node({
          id: "fn:unrelatedLegacy",
          name: "legacy",
          kind: "function",
          filePath: "src/unrelated.ts",
          startLine: 1,
          endLine: 3,
          docstring: "@deprecated Wrong module.",
        })
        const barrelFiles = new Map<string, ReadonlyArray<string>>([
          [
            "src/consumer.ts",
            [
              'import { legacy } from "./index.js"',
              'import { legacy as otherLegacy } from "./unrelated.js"',
            ],
          ],
          [
            "src/index.ts",
            ['export { legacy } from "./legacy.js"', 'export { other } from "./unrelated.js"'],
          ],
        ])
        const barrelReexportCtx = hydrateLocationContext({
          filePath: "src/consumer.ts",
          line: 1,
          wantCallers: false,
          wantCallerSnippets: false,
          wantCallees: true,
          wantCalleeSignatures: true,
          wantCalleeDocstrings: true,
          wantNearbyTypes: false,
          fileNodes: [],
          callerRows: [],
          calleeRows: [
            { node: barrelOriginLegacy, edges: [{ kind: "imports" }] },
            { node: unrelatedLegacy, edges: [{ kind: "imports" }] },
          ],
          callerCalleesByNodeId: new Map(),
          baseSchemaNodes: [],
          importedFiles: new Set(),
          readFileLines: (fp) => barrelFiles.get(fp) ?? null,
        })
        assert.deepStrictEqual(
          barrelReexportCtx.callees.map((c) => c.filePath),
          ["src/legacy.ts"],
        )
        assert.strictEqual(
          barrelReexportCtx.callees[0]?.docstring,
          "@deprecated Use modern instead.",
        )

        // 9. Aliased re-export (`export { legacyImpl as legacy } from "./legacy.js"`) carries
        // the binding name through the barrel to the original declaration symbol.
        const barrelAliasedOrigin = node({
          id: "fn:legacyImpl",
          name: "legacyImpl",
          kind: "function",
          filePath: "src/legacy.ts",
          startLine: 1,
          endLine: 3,
          docstring: "@deprecated Use modernImpl instead.",
        })
        const aliasedBarrelFiles = new Map<string, ReadonlyArray<string>>([
          ["src/consumer.ts", ['import { legacy } from "./index.js"']],
          ["src/index.ts", ['export { legacyImpl as legacy } from "./legacy.js"']],
        ])
        const aliasedBarrelCtx = hydrateLocationContext({
          filePath: "src/consumer.ts",
          line: 1,
          wantCallers: false,
          wantCallerSnippets: false,
          wantCallees: true,
          wantCalleeSignatures: true,
          wantCalleeDocstrings: true,
          wantNearbyTypes: false,
          fileNodes: [],
          callerRows: [],
          calleeRows: [{ node: barrelAliasedOrigin, edges: [{ kind: "imports" }] }],
          callerCalleesByNodeId: new Map(),
          baseSchemaNodes: [],
          importedFiles: new Set(),
          readFileLines: (fp) => aliasedBarrelFiles.get(fp) ?? null,
        })
        assert.deepStrictEqual(
          aliasedBarrelCtx.callees.map((c) => c.symbolName),
          ["legacyImpl"],
        )

        // 10. Namespace import (`import * as legacy from "./legacy.js"`) matches named exports
        // from the target module without requiring them to be default exports.
        const nsNamedExport = node({
          id: "fn:oldApi",
          name: "oldApi",
          kind: "function",
          filePath: "src/legacy-ns.ts",
          startLine: 1,
          endLine: 3,
          docstring: "@deprecated Use newApi instead.",
        })
        const nsFiles = new Map<string, ReadonlyArray<string>>([
          ["src/ns-consumer.ts", ['import * as legacy from "./legacy-ns.js"']],
          ["src/legacy-ns.ts", ["export function oldApi(): void {}"]],
        ])
        const nsCtx = hydrateLocationContext({
          filePath: "src/ns-consumer.ts",
          line: 1,
          wantCallers: false,
          wantCallerSnippets: false,
          wantCallees: true,
          wantCalleeSignatures: true,
          wantCalleeDocstrings: true,
          wantNearbyTypes: false,
          fileNodes: [],
          callerRows: [],
          calleeRows: [
            { node: nsNamedExport, edges: [{ kind: "imports" }] },
            { node: unrelatedLegacy, edges: [{ kind: "imports" }] },
          ],
          callerCalleesByNodeId: new Map(),
          baseSchemaNodes: [],
          importedFiles: new Set(),
          readFileLines: (fp) => nsFiles.get(fp) ?? null,
        })
        assert.deepStrictEqual(
          nsCtx.callees.map((c) => c.symbolName),
          ["oldApi"],
        )

        // 11. Explicit named re-export in a barrel takes precedence over `export *` re-exports.
        const starOldLegacy = node({
          id: "fn:oldLegacy",
          name: "legacy",
          kind: "function",
          filePath: "src/old.ts",
          startLine: 1,
          endLine: 3,
          docstring: "@deprecated Old module.",
        })
        const explicitNewLegacy = node({
          id: "fn:newLegacy",
          name: "legacy",
          kind: "function",
          filePath: "src/new.ts",
          startLine: 1,
          endLine: 3,
          docstring: "@deprecated Use v2 from new.ts.",
        })
        const precedenceFiles = new Map<string, ReadonlyArray<string>>([
          [
            "src/consumer.ts",
            [
              'import { legacy } from "./index.js"',
              'import { legacy as oldLegacy } from "./old.js"',
            ],
          ],
          ["src/index.ts", ['export * from "./old.js"', 'export { legacy } from "./new.js"']],
        ])
        const precedenceCtx = hydrateLocationContext({
          filePath: "src/consumer.ts",
          line: 1,
          wantCallers: false,
          wantCallerSnippets: false,
          wantCallees: true,
          wantCalleeSignatures: true,
          wantCalleeDocstrings: true,
          wantNearbyTypes: false,
          fileNodes: [],
          callerRows: [],
          calleeRows: [
            { node: starOldLegacy, edges: [{ kind: "imports" }] },
            { node: explicitNewLegacy, edges: [{ kind: "imports" }] },
          ],
          callerCalleesByNodeId: new Map(),
          baseSchemaNodes: [],
          importedFiles: new Set(),
          readFileLines: (fp) => precedenceFiles.get(fp) ?? null,
        })
        assert.deepStrictEqual(
          precedenceCtx.callees.map((c) => c.filePath),
          ["src/new.ts"],
        )
        assert.strictEqual(precedenceCtx.callees[0]?.docstring, "@deprecated Use v2 from new.ts.")

        // 12. Local export alias (`export { legacyImpl as legacy }`) maps the imported name back
        // to the original declaration name in the same module.
        const localAliasImpl = node({
          id: "fn:localLegacyImpl",
          name: "legacyImpl",
          kind: "function",
          filePath: "src/local-alias.ts",
          startLine: 1,
          endLine: 3,
          docstring: "@deprecated Use modernImpl.",
        })
        const localAliasFiles = new Map<string, ReadonlyArray<string>>([
          ["src/consumer.ts", ['import { legacy } from "./local-alias.js"']],
          [
            "src/local-alias.ts",
            ["function legacyImpl(): void {}", "export { legacyImpl as legacy }"],
          ],
        ])
        const localAliasCtx = hydrateLocationContext({
          filePath: "src/consumer.ts",
          line: 1,
          wantCallers: false,
          wantCallerSnippets: false,
          wantCallees: true,
          wantCalleeSignatures: true,
          wantCalleeDocstrings: true,
          wantNearbyTypes: false,
          fileNodes: [],
          callerRows: [],
          calleeRows: [{ node: localAliasImpl, edges: [{ kind: "imports" }] }],
          callerCalleesByNodeId: new Map(),
          baseSchemaNodes: [],
          importedFiles: new Set(),
          readFileLines: (fp) => localAliasFiles.get(fp) ?? null,
        })
        assert.deepStrictEqual(
          localAliasCtx.callees.map((c) => c.symbolName),
          ["legacyImpl"],
        )
        assert.strictEqual(localAliasCtx.callees[0]?.docstring, "@deprecated Use modernImpl.")

        // 13. Import-then-export barrel (`import { original as local } from "./a.js"; export { local as legacy }`)
        // follows the imported binding to its original module declaration.
        const importThenExportOrigin = node({
          id: "fn:originalTarget",
          name: "original",
          kind: "function",
          filePath: "src/origin.ts",
          startLine: 1,
          endLine: 3,
          docstring: "@deprecated Use v3.",
        })
        const importThenExportFiles = new Map<string, ReadonlyArray<string>>([
          ["src/consumer.ts", ['import { legacy } from "./barrel.js"']],
          [
            "src/barrel.ts",
            ['import { original as local } from "./origin.js"', "export { local as legacy }"],
          ],
        ])
        const importThenExportCtx = hydrateLocationContext({
          filePath: "src/consumer.ts",
          line: 1,
          wantCallers: false,
          wantCallerSnippets: false,
          wantCallees: true,
          wantCalleeSignatures: true,
          wantCalleeDocstrings: true,
          wantNearbyTypes: false,
          fileNodes: [],
          callerRows: [],
          calleeRows: [{ node: importThenExportOrigin, edges: [{ kind: "imports" }] }],
          callerCalleesByNodeId: new Map(),
          baseSchemaNodes: [],
          importedFiles: new Set(),
          readFileLines: (fp) => importThenExportFiles.get(fp) ?? null,
        })
        assert.deepStrictEqual(
          importThenExportCtx.callees.map((c) => c.symbolName),
          ["original"],
        )

        // 14. Namespace import through a star re-export barrel excludes default exports from
        // the re-exported module per ESM semantics.
        const starTargetDefault = node({
          id: "fn:starDefault",
          name: "starDefault",
          kind: "function",
          filePath: "src/star-mod.ts",
          startLine: 1,
          endLine: 3,
          docstring: "@deprecated Default not re-exported by export *.",
        })
        const starTargetNamed = node({
          id: "fn:starNamed",
          name: "starNamed",
          kind: "function",
          filePath: "src/star-mod.ts",
          startLine: 4,
          endLine: 6,
          docstring: "@deprecated Use starNamedV2.",
        })
        const starNsFiles = new Map<string, ReadonlyArray<string>>([
          [
            "src/consumer.ts",
            ['import * as ns from "./star-barrel.js"', 'import def from "./star-mod.js"'],
          ],
          ["src/star-barrel.ts", ['export * from "./star-mod.js"']],
          [
            "src/star-mod.ts",
            [
              "export default function starDefault(): void {}",
              "",
              "",
              "export function starNamed(): void {}",
            ],
          ],
        ])
        const starNsCtx = hydrateLocationContext({
          filePath: "src/consumer.ts",
          line: 1,
          wantCallers: false,
          wantCallerSnippets: false,
          wantCallees: true,
          wantCalleeSignatures: true,
          wantCalleeDocstrings: true,
          wantNearbyTypes: false,
          fileNodes: [],
          callerRows: [],
          calleeRows: [
            { node: starTargetDefault, edges: [{ kind: "imports" }] },
            { node: starTargetNamed, edges: [{ kind: "imports" }] },
          ],
          callerCalleesByNodeId: new Map(),
          baseSchemaNodes: [],
          importedFiles: new Set(),
          readFileLines: (fp) => starNsFiles.get(fp) ?? null,
        })
        assert.deepStrictEqual(
          starNsCtx.callees.map((c) => c.symbolName),
          ["starNamed"],
        )

        // 15. A symbol that is BOTH a named export and re-exported as default (`export function both(); export default both`)
        // remains exposed through `export *` barrels for namespace imports.
        const dualExportFn = node({
          id: "fn:dualExport",
          name: "dualExport",
          kind: "function",
          filePath: "src/dual-mod.ts",
          startLine: 1,
          endLine: 1,
          docstring: "@deprecated Use dualExportV2.",
        })
        const dualNsFiles = new Map<string, ReadonlyArray<string>>([
          ["src/consumer.ts", ['import * as ns from "./dual-barrel.js"']],
          ["src/dual-barrel.ts", ['export * from "./dual-mod.js"']],
          [
            "src/dual-mod.ts",
            ["export function dualExport(): void {}", "export default dualExport"],
          ],
        ])
        const dualNsCtx = hydrateLocationContext({
          filePath: "src/consumer.ts",
          line: 1,
          wantCallers: false,
          wantCallerSnippets: false,
          wantCallees: true,
          wantCalleeSignatures: true,
          wantCalleeDocstrings: true,
          wantNearbyTypes: false,
          fileNodes: [],
          callerRows: [],
          calleeRows: [{ node: dualExportFn, edges: [{ kind: "imports" }] }],
          callerCalleesByNodeId: new Map(),
          baseSchemaNodes: [],
          importedFiles: new Set(),
          readFileLines: (fp) => dualNsFiles.get(fp) ?? null,
        })
        assert.deepStrictEqual(
          dualNsCtx.callees.map((c) => c.symbolName),
          ["dualExport"],
        )

        // 16. Wildcard re-export barrel line (`export * from "./api.js"`) resolves the target
        // module's named exports for lineless edges while excluding default-only exports.
        const barrelWildcardNamed = node({
          id: "fn:apiNamed",
          name: "apiNamed",
          kind: "function",
          filePath: "src/api.ts",
          startLine: 1,
          endLine: 1,
          docstring: "@deprecated Use apiV2.",
        })
        const barrelWildcardDefault = node({
          id: "fn:apiDefault",
          name: "apiDefault",
          kind: "function",
          filePath: "src/api.ts",
          startLine: 2,
          endLine: 2,
        })
        const barrelWildcardFiles = new Map<string, ReadonlyArray<string>>([
          ["src/index.ts", ['export * from "./api.js"']],
          [
            "src/api.ts",
            [
              "export function apiNamed(): void {}",
              "export default function apiDefault(): void {}",
            ],
          ],
        ])
        const barrelWildcardCtx = hydrateLocationContext({
          filePath: "src/index.ts",
          line: 1,
          wantCallers: false,
          wantCallerSnippets: false,
          wantCallees: true,
          wantCalleeSignatures: true,
          wantCalleeDocstrings: true,
          wantNearbyTypes: false,
          fileNodes: [],
          callerRows: [],
          calleeRows: [
            { node: barrelWildcardNamed, edges: [{ kind: "imports" }] },
            { node: barrelWildcardDefault, edges: [{ kind: "imports" }] },
            { node: unrelatedLegacy, edges: [{ kind: "imports" }] },
          ],
          callerCalleesByNodeId: new Map(),
          baseSchemaNodes: [],
          importedFiles: new Set(),
          readFileLines: (fp) => barrelWildcardFiles.get(fp) ?? null,
        })
        assert.deepStrictEqual(
          barrelWildcardCtx.callees.map((c) => c.symbolName),
          ["apiNamed"],
        )
      }),
  )
})
