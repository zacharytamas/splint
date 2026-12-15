import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem, Path, Schema } from "effect"
import { type DiagnosticInput, planDiagnostic, resolveHandlers } from "../src/handlers.js"
import type {
  AstNode,
  CallExpressionNode,
  ChainExpressionNode,
  ClassLikeNode,
  ExportNamedDeclarationNode,
  ExportSpecifierNode,
  FunctionLikeNode,
  IdentifierNode,
  MethodDefinitionNode,
  ObjectExpressionNode,
  ParenthesizedExpressionNode,
  ProgramNode,
  PropertyDefinitionNode,
  PropertyNode,
  RuleContext,
  ScopeLike,
  ScopeVariableLike,
  TryStatementNode,
  TSAsExpressionNode,
  TSQualifiedNameNode,
  TSSatisfiesExpressionNode,
  TSTypeAnnotationNode,
  TSTypeAssertionNode,
  TSTypeReferenceNode,
  VariableDeclarationNode,
  VariableDeclaratorNode,
} from "../src/oxlint/ast.js"
import { OXLINT_ANTI_SLOP_PLUGIN_SPECIFIER, oxlintConfigs } from "../src/oxlint/configs.js"
import {
  antiSlopPlugin,
  noChainedTypeAssertionsRule,
  noJsonParseAssertionRule,
  noModuleMockingRule,
  noTryCatchInEffectGenRule,
  noUnknownReturnsRule,
  noWidenThenAssertRule,
} from "../src/oxlint/plugin.js"
import {
  classifyBroadType,
  isNonNarrowingBroadAssertion,
} from "../src/oxlint/rules/noWidenThenAssert.js"
import { presets } from "../src/presets/antiSlop.js"
import { parseOxlintReportJson } from "../src/services/OxlintService.js"
import { PACKAGE_ROOT_DIR } from "../src/services/ProcessRunner.js"

const OxlintPresetFileSchema = Schema.Struct({
  plugins: Schema.optional(Schema.Array(Schema.String)),
  jsPlugins: Schema.optional(Schema.Array(Schema.String)),
  options: Schema.optional(
    Schema.Struct({
      typeAware: Schema.optional(Schema.Boolean),
    }),
  ),
  rules: Schema.Record(Schema.String, Schema.Literals(["error", "warn", "off"])),
})

const decodePresetFile = Schema.decodeUnknownEffect(Schema.fromJsonString(OxlintPresetFileSchema))

const createCollector = (): {
  readonly context: RuleContext
  readonly messages: Array<string>
} => {
  const messages: Array<string> = []
  return {
    messages,
    context: {
      report: ({ message }) => {
        messages.push(message)
      },
    },
  }
}

const id = (name: string): IdentifierNode => ({ type: "Identifier", name })
const paren = (expression: AstNode): ParenthesizedExpressionNode => ({
  type: "ParenthesizedExpression",
  expression,
})
const qualName = (left: AstNode, right: AstNode): TSQualifiedNameNode => ({
  type: "TSQualifiedName",
  left,
  right,
})
const member = (object: AstNode, property: AstNode, computed = false) => ({
  type: "MemberExpression" as const,
  object,
  property,
  computed,
})
const call = (callee: AstNode, args: ReadonlyArray<AstNode> = []): CallExpressionNode => ({
  type: "CallExpression",
  callee,
  arguments: args,
})
const typeRef = (typeName: AstNode, params?: ReadonlyArray<AstNode>) => ({
  type: "TSTypeReference" as const,
  typeName,
  typeArguments:
    params !== undefined ? { type: "TSTypeParameterInstantiation" as const, params } : null,
})
const asExpr = (expression: AstNode, typeAnnotation: AstNode): TSAsExpressionNode => ({
  type: "TSAsExpression",
  expression,
  typeAnnotation,
})
const angleCast = (typeAnnotation: AstNode, expression: AstNode): TSTypeAssertionNode => ({
  type: "TSTypeAssertion",
  expression,
  typeAnnotation,
})
const satisfiesExpr = (
  expression: AstNode,
  typeAnnotation: AstNode,
): TSSatisfiesExpressionNode => ({
  type: "TSSatisfiesExpression",
  expression,
  typeAnnotation,
})
const chainExpr = (expression: AstNode): ChainExpressionNode => ({
  type: "ChainExpression",
  expression,
})
const propDef = (
  key: AstNode,
  value: AstNode,
  accessibility?: "public" | "protected" | "private",
): PropertyDefinitionNode => ({
  type: "PropertyDefinition",
  key,
  value,
  accessibility,
})
const abstractMethodDef = (
  key: AstNode,
  ret: TSTypeAnnotationNode,
  accessibility?: "public" | "protected" | "private",
): MethodDefinitionNode => {
  const value: FunctionLikeNode = { type: "TSEmptyBodyFunctionExpression", returnType: ret }
  return {
    type: "TSAbstractMethodDefinition",
    key,
    accessibility,
    value,
  }
}
const declareFn = (name: string, ret: TSTypeAnnotationNode): FunctionLikeNode => ({
  type: "TSDeclareFunction",
  id: id(name),
  returnType: ret,
})
const objExpr = (properties: ReadonlyArray<PropertyNode>): ObjectExpressionNode => ({
  type: "ObjectExpression",
  properties,
})
const prop = (key: AstNode, value: AstNode): PropertyNode => ({
  type: "Property",
  key,
  value,
})
const unknownType: AstNode = { type: "TSUnknownKeyword" }
const numberType: AstNode = { type: "TSNumberKeyword" }
const returnType = (typeAnnotation: AstNode): TSTypeAnnotationNode => ({
  type: "TSTypeAnnotation",
  typeAnnotation,
})
const fnDecl = (name: string, ret: TSTypeAnnotationNode): FunctionLikeNode => ({
  type: "FunctionDeclaration",
  id: id(name),
  returnType: ret,
})
const fnExpr = (ret: TSTypeAnnotationNode): FunctionLikeNode => ({
  type: "FunctionExpression",
  returnType: ret,
})
const arrowFn = (ret: TSTypeAnnotationNode): FunctionLikeNode => ({
  type: "ArrowFunctionExpression",
  returnType: ret,
})
const varDecl = (name: string, init: AstNode): VariableDeclarationNode => ({
  type: "VariableDeclaration",
  declarations: [{ type: "VariableDeclarator", id: id(name), init }],
})
const exportNamed = (
  declaration: AstNode | null,
  specifiers: ReadonlyArray<ExportSpecifierNode> = [],
): ExportNamedDeclarationNode => ({
  type: "ExportNamedDeclaration",
  declaration,
  source: null,
  specifiers,
})
const methodDef = (
  key: AstNode,
  value: AstNode,
  accessibility?: "public" | "protected" | "private",
): MethodDefinitionNode => ({
  type: "MethodDefinition",
  key,
  value,
  accessibility,
})
const classDecl = (name: string, members: ReadonlyArray<AstNode>): ClassLikeNode => ({
  type: "ClassDeclaration",
  id: id(name),
  body: { body: members },
})

describe("Oxlint / ESLint anti-slop JS plugin & shareable presets", () => {
  it.effect("exports the 6 core anti-slop rules under the anti-slop plugin namespace", () =>
    Effect.sync(() => {
      assert.strictEqual(antiSlopPlugin.meta.name, "anti-slop")
      assert.deepStrictEqual(Object.keys(antiSlopPlugin.rules).sort(), [
        "no-chained-type-assertions",
        "no-json-parse-assertion",
        "no-module-mocking",
        "no-try-catch-in-effect-gen",
        "no-unknown-returns",
        "no-widen-then-assert",
      ])
    }),
  )

  it.effect("flags chained type assertions while allowing `as const` chains", () =>
    Effect.sync(() => {
      const { context, messages } = createCollector()
      const visitor = noChainedTypeAssertionsRule.create(context)

      visitor.TSAsExpression?.(asExpr(asExpr(id("v"), unknownType), numberType))
      visitor.TSAsExpression?.(asExpr(paren(asExpr(id("v"), unknownType)), numberType))
      visitor.TSTypeAssertion?.(angleCast(numberType, angleCast(unknownType, id("v"))))
      // `("ok" as const) as string` must be allowed
      visitor.TSAsExpression?.(asExpr(asExpr(id("v"), typeRef(id("const"))), numberType))

      assert.strictEqual(messages.length, 3)
      assert.isTrue(messages.every((m) => m.includes("assertion chain discards type evidence")))
    }),
  )

  it.effect("flags JSON.parse(...) as T while allowing `as unknown` and `as const`", () =>
    Effect.sync(() => {
      const { context, messages } = createCollector()
      const visitor = noJsonParseAssertionRule.create(context)
      const jsonParseCall = call(member(id("JSON"), id("parse")), [id("raw")])

      visitor.TSAsExpression?.(asExpr(jsonParseCall, typeRef(id("Invoice"))))
      visitor.TSAsExpression?.(asExpr(chainExpr(jsonParseCall), typeRef(id("Invoice"))))
      visitor.TSTypeAssertion?.(angleCast(typeRef(id("Invoice")), jsonParseCall))
      visitor.TSAsExpression?.(asExpr(jsonParseCall, unknownType))
      visitor.TSAsExpression?.(asExpr(jsonParseCall, typeRef(id("const"))))

      assert.strictEqual(messages.length, 3)
      assert.isTrue(messages.every((m) => m.includes("Avoid asserting `JSON.parse(...)` directly")))
    }),
  )

  it.effect("flags vi/jest module mocking calls", () =>
    Effect.sync(() => {
      const { context, messages } = createCollector()
      const visitor = noModuleMockingRule.create(context)

      visitor.CallExpression?.(call(member(id("vi"), id("mock"))))
      visitor.CallExpression?.(call(member(id("jest"), id("doMock"))))
      visitor.CallExpression?.(call(member(id("jest"), id("unstable_mockModule"))))
      visitor.CallExpression?.(call(member(id("vi"), id("fn"))))

      assert.strictEqual(messages.length, 3)
      assert.isTrue(
        messages.every((m) => m.includes("Replace module mocking with dependency injection")),
      )
    }),
  )

  it.effect(
    "flags try/catch inside Effect.gen/Effect.fn while ignoring plain functions and try/finally",
    () =>
      Effect.sync(() => {
        const { context, messages } = createCollector()
        const visitor = noTryCatchInEffectGenRule.create(context)

        const tryWithCatch: TryStatementNode = {
          type: "TryStatement",
          handler: { type: "CatchClause" },
        }
        const tryWithoutCatch: TryStatementNode = {
          type: "TryStatement",
          handler: null,
        }

        // Outside Effect.gen -> ignored
        visitor.TryStatement?.(tryWithCatch)

        // Inside Effect.gen -> try/catch flagged, try/finally ignored, Effect.try thunk ignored
        const genCall = call(member(id("Effect"), id("gen")))
        const tryCall = call(member(id("Effect"), id("try")))
        visitor.CallExpression?.(genCall)
        visitor.TryStatement?.(tryWithCatch)
        visitor.TryStatement?.(tryWithoutCatch)
        visitor.CallExpression?.(tryCall)
        visitor.TryStatement?.(tryWithCatch)
        visitor["CallExpression:exit"]?.(tryCall)
        visitor["CallExpression:exit"]?.(genCall)

        // Inside Effect.fn("name")(fn) -> flagged
        const fnCall = call(call(member(id("Effect"), id("fn"))))
        visitor.CallExpression?.(fnCall)
        visitor.TryStatement?.(tryWithCatch)
        visitor["CallExpression:exit"]?.(fnCall)

        // Inside unnamed Effect.fn(function* () {}) -> flagged
        const unnamedFnCall = call(member(id("Effect"), id("fn")))
        visitor.CallExpression?.(unnamedFnCall)
        visitor.TryStatement?.(tryWithCatch)
        visitor["CallExpression:exit"]?.(unnamedFnCall)

        // Inside Effect.fnUntraced(function* () {}) -> flagged
        const fnUntracedCall = call(member(id("Effect"), id("fnUntraced")))
        visitor.CallExpression?.(fnUntracedCall)
        visitor.TryStatement?.(tryWithCatch)
        visitor["CallExpression:exit"]?.(fnUntracedCall)

        // After exit -> ignored again
        visitor.TryStatement?.(tryWithCatch)

        assert.strictEqual(messages.length, 4)
        assert.isTrue(
          messages.every((m) => m.includes("Avoid raw `try/catch` inside `Effect.gen`")),
        )
      }),
  )

  it.effect(
    "flags exported unknown returns (functions, arrows, Effect.fn, public class methods, late exports) while skipping private helpers and Effect.try",
    () =>
      Effect.sync(() => {
        const { context, messages } = createCollector()
        const visitor = noUnknownReturnsRule.create(context)

        const promiseUnknown = typeRef(id("Promise"), [unknownType])
        const effectUnknown = typeRef(qualName(id("Effect"), id("Effect")), [
          unknownType,
          typeRef(id("Error")),
        ])
        const effectFnReturnUnknown = typeRef(
          qualName(qualName(id("Effect"), id("fn")), id("Return")),
          [unknownType],
        )

        const privateKey: AstNode = { type: "PrivateIdentifier" }
        const program: ProgramNode = {
          type: "Program",
          body: [
            // FLAG: export function f(): Promise<unknown>
            exportNamed(fnDecl("loadAsync", returnType(promiseUnknown))),
            // FLAG: export const loadEffect = (): Effect.Effect<unknown, Error> => ...
            exportNamed(varDecl("loadEffect", arrowFn(returnType(effectUnknown)))),
            // FLAG: export const fnReturn = Effect.fn("x")(function* (): Effect.fn.Return<unknown> {})
            exportNamed(
              varDecl(
                "fnReturn",
                call(call(member(id("Effect"), id("fn"))), [
                  fnExpr(returnType(effectFnReturnUnknown)),
                ]),
              ),
            ),
            // FLAG public method, public arrow/Effect.fn fields, and abstract method; SKIP private/protected/#secret
            exportNamed(
              classDecl("Loader", [
                methodDef(id("fetch"), fnExpr(returnType(unknownType)), "public"),
                propDef(id("loadField"), arrowFn(returnType(unknownType)), "public"),
                propDef(
                  id("loadEffectField"),
                  call(call(member(id("Effect"), id("fn"))), [
                    fnExpr(returnType(effectFnReturnUnknown)),
                  ]),
                  "public",
                ),
                propDef(
                  id("client"),
                  objExpr([prop(id("load"), arrowFn(returnType(unknownType)))]),
                  "public",
                ),
                propDef(id("privateField"), arrowFn(returnType(unknownType)), "private"),
                abstractMethodDef(id("abstractFetch"), returnType(unknownType), "public"),
                methodDef(id("internal"), fnExpr(returnType(unknownType)), "private"),
                methodDef(id("protectedFn"), fnExpr(returnType(unknownType)), "protected"),
                methodDef(privateKey, fnExpr(returnType(unknownType))),
              ]),
            ),
            // FLAG: export declare function declaredFn(): unknown
            exportNamed(declareFn("declaredFn", returnType(unknownType))),
            // FLAG: export const api = { fetch: ..., loadEffect: Effect.fnUntraced(...) } as const satisfies Api
            exportNamed(
              varDecl(
                "api",
                satisfiesExpr(
                  asExpr(
                    objExpr([
                      prop(id("fetch"), arrowFn(returnType(unknownType))),
                      prop(
                        id("loadEffect"),
                        call(member(id("Effect"), id("fnUntraced")), [
                          fnExpr(returnType(effectFnReturnUnknown)),
                        ]),
                      ),
                      prop(
                        id("users"),
                        objExpr([prop(id("load"), arrowFn(returnType(unknownType)))]),
                      ),
                    ]),
                    typeRef(id("const")),
                  ),
                  typeRef(id("Api")),
                ),
              ),
            ),
            // SKIP: non-exported helper
            fnDecl("privateHelper", returnType(unknownType)),
            // FLAG: late-exported function
            fnDecl("lateExport", returnType(unknownType)),
            exportNamed(null, [{ type: "ExportSpecifier", local: id("lateExport") }]),
            // SKIP: Effect.try thunk wrapped in exported const
            exportNamed(
              varDecl(
                "safeTry",
                call(member(id("Effect"), id("try")), [arrowFn(returnType(unknownType))]),
              ),
            ),
          ],
        }

        visitor.Program?.(program)
        assert.strictEqual(messages.length, 13)
        assert.isTrue(messages.every((m) => m.includes("exposes `unknown` to its caller")))
      }),
  )

  it.effect("classifies broad types and resolves widened assertions via sourceCode.getScope", () =>
    Effect.sync(() => {
      const fooType = typeRef(id("Foo"))
      const objectType: AstNode = { type: "TSObjectKeyword" }
      const anyType: AstNode = { type: "TSAnyKeyword" }
      const stringType: AstNode = { type: "TSStringKeyword" }
      const parenType = (inner: AstNode): AstNode & { readonly typeAnnotation: AstNode } => ({
        type: "TSParenthesizedType",
        typeAnnotation: inner,
      })
      const recordType = (key: AstNode, val: AstNode): TSTypeReferenceNode => ({
        type: "TSTypeReference",
        typeName: id("Record"),
        typeArguments: { type: "TSTypeParameterInstantiation", params: [key, val] },
      })
      const readonlyType = (inner: AstNode): TSTypeReferenceNode => ({
        type: "TSTypeReference",
        typeName: id("Readonly"),
        typeArguments: { type: "TSTypeParameterInstantiation", params: [inner] },
      })

      // Broad type classification (including nested parentheses)
      const recStrUnk = classifyBroadType(
        parenType(recordType(parenType(stringType), parenType(unknownType))),
      )
      const roRecPropKeyUnk = classifyBroadType(
        readonlyType(parenType(recordType(typeRef(id("PropertyKey")), unknownType))),
      )
      const objDesc = classifyBroadType(parenType(objectType))
      assert.deepStrictEqual(recStrUnk, {
        kind: "record",
        readonly: false,
        keyKind: "string",
        valueKind: "unknown",
      })
      assert.deepStrictEqual(roRecPropKeyUnk, {
        kind: "record",
        readonly: true,
        keyKind: "PropertyKey",
        valueKind: "unknown",
      })
      assert.isNull(classifyBroadType(fooType))
      assert.isNotNull(recStrUnk)
      assert.isNotNull(roRecPropKeyUnk)
      assert.isNotNull(objDesc)
      if (recStrUnk !== null && roRecPropKeyUnk !== null && objDesc !== null) {
        assert.isTrue(isNonNarrowingBroadAssertion(recStrUnk, roRecPropKeyUnk))
        assert.isTrue(isNonNarrowingBroadAssertion(recStrUnk, objDesc))
        assert.isFalse(isNonNarrowingBroadAssertion(roRecPropKeyUnk, recStrUnk))
        assert.isFalse(isNonNarrowingBroadAssertion({ kind: "unknown" }, objDesc))
      }

      // Scope-backed rule checks (same-scope flag, closure skip, ambient skip, non-narrowing skip)
      const messages: Array<string> = []
      const scopeByNode = new Map<AstNode, ScopeLike>()
      const visitor = noWidenThenAssertRule.create({
        sourceCode: {
          getScope: (node) => {
            const found = scopeByNode.get(node)
            if (found === undefined) {
              throw new Error("Missing mock scope for node")
            }
            return found
          },
        },
        report: ({ message }) => {
          messages.push(message)
        },
      })

      const makeDeclarator = (
        name: string,
        ann: AstNode | null,
        init: AstNode | null,
      ): VariableDeclaratorNode => {
        const declaratorId: IdentifierNode =
          ann !== null ? { type: "Identifier", name, typeAnnotation: returnType(ann) } : id(name)
        return {
          type: "VariableDeclarator",
          id: declaratorId,
          init,
        }
      }

      const fnBody: AstNode = { type: "BlockStatement" }
      const fnNode: AstNode & { readonly body: AstNode } = {
        type: "FunctionDeclaration",
        body: fnBody,
      }
      const fnScope: ScopeLike = {
        type: "function",
        block: fnNode,
        upper: null,
        references: [],
      }

      const makeVar = (
        name: string,
        declarator: VariableDeclaratorNode,
        opts?: { readonly declare?: boolean; readonly defType?: string },
      ): ScopeVariableLike => {
        const parentDecl: VariableDeclarationNode = {
          type: "VariableDeclaration",
          declarations: [declarator],
          declare: opts?.declare,
        }
        return {
          name,
          scope: fnScope,
          defs: [
            {
              type: opts?.defType ?? "Variable",
              node: declarator,
              parent: parentDecl,
            },
          ],
        }
      }

      const checkWithRef = (
        castNode: TSAsExpressionNode | TSTypeAssertionNode,
        ident: IdentifierNode,
        fromScope: ScopeLike,
        resolved: ScopeVariableLike | null,
      ): void => {
        const scopeWithRef: ScopeLike = {
          ...fromScope,
          references: [{ identifier: ident, from: fromScope, resolved }],
        }
        scopeByNode.set(castNode, scopeWithRef)
        if (castNode.type === "TSAsExpression") {
          visitor.TSAsExpression?.(castNode)
        } else {
          visitor.TSTypeAssertion?.(castNode)
        }
      }

      const wideVar = makeVar("u", makeDeclarator("u", unknownType, id("raw")))
      const initWideVar = makeVar(
        "w",
        makeDeclarator("w", null, paren(asExpr(id("raw"), unknownType))),
      )
      const ambientVar = makeVar("amb", makeDeclarator("amb", unknownType, null), {
        declare: true,
      })
      const paramVar = makeVar("p", makeDeclarator("p", unknownType, null), {
        defType: "Parameter",
      })
      const objVar = makeVar("obj", makeDeclarator("obj", objectType, id("raw")))
      const anyVar = makeVar("a", makeDeclarator("a", anyType, id("raw")))

      // 1. Same-scope `u as Foo` -> FLAG
      const id1 = id("u")
      checkWithRef(asExpr(id1, fooType), id1, fnScope, wideVar)
      // 2. Same-scope `<Foo>u` -> FLAG
      const id2 = id("u")
      checkWithRef(angleCast(fooType, id2), id2, fnScope, wideVar)
      // 3. Init-widened `((x as unknown))` then `w as Foo` -> FLAG
      const id3 = id("w")
      checkWithRef(asExpr(id3, fooType), id3, fnScope, initWideVar)
      // 4. Parenthesized `((a)) as Foo` -> FLAG
      const id4 = id("a")
      checkWithRef(asExpr(paren(paren(id4)), fooType), id4, fnScope, anyVar)
      // 5. `u as unknown`, `u as const`, `obj as (object)` -> SKIP
      const id5 = id("u")
      checkWithRef(asExpr(id5, parenType(unknownType)), id5, fnScope, wideVar)
      const id6 = id("u")
      checkWithRef(asExpr(id6, typeRef(id("const"))), id6, fnScope, wideVar)
      const id7 = id("obj")
      checkWithRef(asExpr(id7, parenType(objectType)), id7, fnScope, objVar)
      // 6. Ambient declare & parameter def -> SKIP
      const id8 = id("amb")
      checkWithRef(asExpr(id8, fooType), id8, fnScope, ambientVar)
      const id9 = id("p")
      checkWithRef(asExpr(id9, fooType), id9, fnScope, paramVar)
      // 7. Inner closure crossing function boundary -> SKIP
      const innerFnScope: ScopeLike = {
        type: "function",
        block: { type: "ArrowFunctionExpression" },
        upper: fnScope,
        references: [],
      }
      const id10 = id("u")
      checkWithRef(asExpr(id10, fooType), id10, innerFnScope, wideVar)
      // 8. Nested block inside same function -> FLAG
      const blockScope: ScopeLike = {
        type: "block",
        block: { type: "BlockStatement" },
        upper: fnScope,
        references: [],
      }
      const id11 = id("u")
      checkWithRef(asExpr(id11, fooType), id11, blockScope, wideVar)

      assert.strictEqual(messages.length, 5)
      assert.isTrue(
        messages.every((m) =>
          m.includes("Avoid widening a binding and then asserting it to a narrower type"),
        ),
      )
    }),
  )

  it.effect("keeps tools/oxlint/*.json presets in exact parity with oxlintConfigs helpers", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const oxlintDir = path.join(PACKAGE_ROOT_DIR, "tools", "oxlint")

      const boundaryJson = yield* decodePresetFile(
        yield* fs.readFileString(path.join(oxlintDir, "typescript-boundary.json")),
      )
      const typeAwareJson = yield* decodePresetFile(
        yield* fs.readFileString(path.join(oxlintDir, "type-aware.json")),
      )
      const antiSlopJson = yield* decodePresetFile(
        yield* fs.readFileString(path.join(oxlintDir, "anti-slop.json")),
      )
      const architectureJson = yield* decodePresetFile(
        yield* fs.readFileString(path.join(oxlintDir, "architecture.json")),
      )
      const reactJson = yield* decodePresetFile(
        yield* fs.readFileString(path.join(oxlintDir, "react.json")),
      )

      assert.deepStrictEqual(boundaryJson, oxlintConfigs.typescriptBoundary())
      assert.deepStrictEqual(typeAwareJson, oxlintConfigs.typeAware())
      assert.deepStrictEqual(antiSlopJson, oxlintConfigs.antiSlop())
      assert.deepStrictEqual(architectureJson, oxlintConfigs.architecture())
      assert.deepStrictEqual(reactJson, oxlintConfigs.react())
      assert.deepStrictEqual(boundaryJson.plugins, ["eslint", "typescript"])
      assert.deepStrictEqual(antiSlopJson.jsPlugins, [OXLINT_ANTI_SLOP_PLUGIN_SPECIFIER])
      assert.deepStrictEqual(architectureJson.plugins, ["import", "oxc"])
      assert.deepStrictEqual(reactJson.plugins, ["react"])
      assert.strictEqual(reactJson.rules["react/exhaustive-deps"], "error")
      assert.strictEqual(reactJson.rules["react/set-state-in-effect"], "error")
      assert.strictEqual(reactJson.rules["react/no-deriving-state-in-effects"], "error")
      assert.strictEqual(architectureJson.rules["import/no-cycle"], "error")
      assert.strictEqual(architectureJson.rules["oxc/no-barrel-file"], "error")

      const archTypeAware = oxlintConfigs.architecture({ typeAware: true })
      assert.deepStrictEqual(archTypeAware.plugins, ["import", "oxc", "typescript"])
      assert.strictEqual(archTypeAware.options?.typeAware, true)
      assert.strictEqual(archTypeAware.rules["typescript/no-deprecated"], "error")

      assert.strictEqual(boundaryJson.rules["typescript/ban-ts-comment"], "error")
      assert.strictEqual(boundaryJson.rules["eslint/preserve-caught-error"], "error")
      assert.strictEqual(boundaryJson.rules["eslint/no-await-in-loop"], "error")
      assert.strictEqual(boundaryJson.rules["eslint/no-useless-catch"], "error")

      assert.strictEqual(typeAwareJson.rules["typescript/no-unnecessary-type-parameters"], "error")
      assert.strictEqual(typeAwareJson.rules["typescript/no-base-to-string"], "error")
      assert.strictEqual(typeAwareJson.rules["typescript/restrict-template-expressions"], "error")
      assert.strictEqual(
        typeAwareJson.rules["typescript/use-unknown-in-catch-callback-variable"],
        "error",
      )
      assert.strictEqual(antiSlopJson.rules["anti-slop/no-widen-then-assert"], "error")

      // Verify compile-time assignability to Oxlint's mutable, literal-constrained `OxlintConfig` contract
      interface OxlintDefineConfigContract {
        plugins?: Array<"eslint" | "import" | "oxc" | "react" | "typescript" | "unicorn">
        jsPlugins?: Array<string | { name: string; specifier: string }>
        options?: { typeAware?: boolean }
        rules?: Record<string, "error" | "warn" | "off">
        extends?: Array<OxlintDefineConfigContract>
      }
      const configExample: OxlintDefineConfigContract = {
        extends: [
          oxlintConfigs.typescriptBoundary(),
          oxlintConfigs.typeAware(),
          oxlintConfigs.antiSlop(),
          oxlintConfigs.architecture(),
          oxlintConfigs.architecture({ typeAware: true }),
          oxlintConfigs.react(),
        ],
      }
      assert.strictEqual(configExample.extends?.length, 6)
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect(
    "matches Oxlint JS plugin anti-slop rule codes in presets.antiSlop() with Oxlint-specific wording",
    () =>
      Effect.gen(function* () {
        // Real `oxlint 1.96.0 --format=json` output emitted by `dist/oxlint/plugin.js`
        const realPluginJson = JSON.stringify({
          diagnostics: [
            {
              message:
                "This exported function exposes `unknown` to its caller. Parse the value at its boundary and return a named domain type.",
              code: "anti-slop(no-unknown-returns)",
              severity: "error",
              filename: "src/cases.ts",
              labels: [{ span: { offset: 1075, length: 57, line: 40, column: 8 } }],
            },
            {
              message:
                "This assertion chain discards type evidence. Keep the original precise type, or parse untrusted input at its boundary before narrowing it.",
              code: "anti-slop(no-chained-type-assertions)",
              severity: "error",
              filename: "src/cases.ts",
              labels: [{ span: { offset: 148, length: 6, line: 4, column: 56 } }],
            },
            {
              message:
                "Avoid asserting `JSON.parse(...)` directly. Decode JSON payloads with a runtime schema.",
              code: "anti-slop(no-json-parse-assertion)",
              severity: "error",
              filename: "src/cases.ts",
              labels: [{ span: { offset: 374, length: 33, line: 9, column: 44 } }],
            },
            {
              message: "Replace module mocking with dependency injection.",
              code: "anti-slop(no-module-mocking)",
              severity: "error",
              filename: "src/cases.ts",
              labels: [{ span: { offset: 562, length: 2, line: 14, column: 1 } }],
            },
            {
              message: "Avoid raw `try/catch` inside `Effect.gen` or `Effect.fn`.",
              code: "anti-slop(no-try-catch-in-effect-gen)",
              severity: "error",
              filename: "src/cases.ts",
              labels: [{ span: { offset: 708, length: 47, line: 18, column: 3 } }],
            },
            {
              message:
                "Avoid widening a binding and then asserting it to a narrower type. Keep the concrete type from initialization through use, or decode untrusted input once with a runtime schema.",
              code: "anti-slop(no-widen-then-assert)",
              severity: "error",
              filename: "src/cases.ts",
              labels: [{ span: { offset: 820, length: 8, line: 24, column: 10 } }],
            },
          ],
          number_of_files: 1,
          number_of_rules: 106,
        })

        const parsed = yield* parseOxlintReportJson(realPluginJson, "/repo")
        assert.strictEqual(parsed.length, 6)

        const handlers = resolveHandlers({ presets: [presets.antiSlop()] })
        const matchedIds: Array<string> = []

        for (const diag of parsed) {
          const input: DiagnosticInput = {
            filePath: diag.filePath,
            absolutePath: diag.absolutePath,
            line: diag.line,
            column: diag.column,
            endLine: diag.endLine,
            endColumn: diag.endColumn,
            category: diag.category,
            severity: diag.severity,
            message: diag.message,
            sourceLine: null,
            linter: diag.linter,
            help: diag.help,
          }
          const planned = planDiagnostic(input, handlers)
          assert.notStrictEqual(planned, "skip")
          if (planned !== "skip") {
            matchedIds.push(planned.handlerId)
            if (planned.handlerId === "anti-slop/no-unknown-returns") {
              assert.isTrue(planned.plan.preferred?.includes(".oxlintrc.json") === true)
              assert.isFalse(planned.plan.preferred?.includes("biome.json") === true)
            }
          }
        }

        assert.deepStrictEqual(matchedIds.sort(), [
          "anti-slop/no-chained-type-assertions",
          "anti-slop/no-json-parse-assertion",
          "anti-slop/no-module-mocking",
          "anti-slop/no-try-catch-in-effect-gen",
          "anti-slop/no-unknown-returns",
          "anti-slop/no-widen-then-assert",
        ])
      }).pipe(Effect.provide(NodeServices.layer)),
  )
})
