import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem, Path, Schema } from "effect"
import { type DiagnosticInput, planDiagnostic, resolveHandlers } from "../src/handlers.js"
import type {
  AstNode,
  CallExpressionNode,
  CatchClauseNode,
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
  TryStatementNode,
  TSAsExpressionNode,
  TSQualifiedNameNode,
  TSSatisfiesExpressionNode,
  TSTypeAnnotationNode,
  TSTypeAssertionNode,
  VariableDeclarationNode,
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

        // After exit -> ignored again
        visitor.TryStatement?.(tryWithCatch)

        assert.strictEqual(messages.length, 3)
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

  it.effect(
    "flags widened bindings followed by narrower assertions while skipping params, shadows, and ambient declares",
    () =>
      Effect.sync(() => {
        const { context, messages } = createCollector()
        const visitor = noWidenThenAssertRule.create(context)
        const fooType = typeRef(id("Foo"))
        const objectType: AstNode = { type: "TSObjectKeyword" }
        const anyType: AstNode = { type: "TSAnyKeyword" }
        const typedDecl = (
          name: string,
          ann: AstNode | null,
          init: AstNode | null,
          declare?: boolean,
        ): VariableDeclarationNode => {
          const declaratorId: IdentifierNode =
            ann !== null ? { type: "Identifier", name, typeAnnotation: returnType(ann) } : id(name)
          return {
            type: "VariableDeclaration",
            declare,
            declarations: [
              {
                type: "VariableDeclarator",
                id: declaratorId,
                init,
              },
            ],
          }
        }

        const programNode: ProgramNode = { type: "Program", body: [] }
        const blockNode: AstNode = { type: "BlockStatement" }
        const forOfNode: AstNode = { type: "ForOfStatement" }
        const fnA = fnDecl("fnA", returnType(fooType))
        const fnB = fnDecl("fnB", returnType(fooType))
        const arrowInner = arrowFn(returnType(fooType))
        const catchClauseShadow: CatchClauseNode = { type: "CatchClause", param: id("u") }

        visitor.Program?.(programNode)

        // 1. Module-scope widened const -> FLAG
        visitor.VariableDeclaration?.(typedDecl("topWide", unknownType, id("raw")))
        visitor.TSAsExpression?.(asExpr(id("topWide"), fooType))

        // 2. Ambient `declare const` -> SKIP
        visitor.VariableDeclaration?.(typedDecl("ambientWide", unknownType, null, true))
        visitor.TSAsExpression?.(asExpr(id("ambientWide"), fooType))

        // 3. Function with `const u: unknown = x; return u as Foo`, `let u = x as unknown`, and `<Foo>u` -> FLAG 3
        visitor.FunctionDeclaration?.(fnA)
        visitor.VariableDeclaration?.(typedDecl("u", unknownType, id("x")))
        visitor.TSAsExpression?.(asExpr(id("u"), fooType))
        visitor.TSTypeAssertion?.(angleCast(fooType, id("u")))
        visitor.VariableDeclaration?.(typedDecl("w", null, asExpr(id("x"), unknownType)))
        visitor.TSAsExpression?.(asExpr(id("w"), fooType))
        // `as unknown` and `as const` and same broad `object` -> SKIP
        visitor.TSAsExpression?.(asExpr(id("u"), unknownType))
        visitor.TSAsExpression?.(asExpr(id("u"), typeRef(id("const"))))
        visitor.VariableDeclaration?.(typedDecl("obj", objectType, id("x")))
        visitor.TSAsExpression?.(asExpr(id("obj"), objectType))
        // Inner block shadow with non-widened binding -> SKIP
        visitor.BlockStatement?.(blockNode)
        visitor.VariableDeclaration?.(typedDecl("u", null, id("concrete")))
        visitor.TSAsExpression?.(asExpr(id("u"), fooType))
        visitor["BlockStatement:exit"]?.(blockNode)
        // Catch parameter shadow -> SKIP
        visitor.CatchClause?.(catchClauseShadow)
        visitor.TSAsExpression?.(asExpr(id("u"), fooType))
        visitor["CatchClause:exit"]?.(catchClauseShadow)
        // For-of binding shadow -> SKIP
        visitor.ForOfStatement?.(forOfNode)
        visitor.VariableDeclaration?.(typedDecl("u", null, null))
        visitor.TSAsExpression?.(asExpr(id("u"), fooType))
        visitor["ForOfStatement:exit"]?.(forOfNode)
        // Inner arrow function does NOT inherit outer widened binding -> SKIP
        visitor.ArrowFunctionExpression?.(arrowInner)
        visitor.TSAsExpression?.(asExpr(id("u"), fooType))
        visitor["ArrowFunctionExpression:exit"]?.(arrowInner)
        // Outer function `u` still flagged inside nested block when NOT shadowed -> FLAG
        visitor.BlockStatement?.(blockNode)
        visitor.TSAsExpression?.(asExpr(id("u"), fooType))
        visitor["BlockStatement:exit"]?.(blockNode)
        visitor["FunctionDeclaration:exit"]?.(fnA)

        // 4. Separate function referencing parameter `topWide` (shadowing module binding? param not tracked, wait: new function boundary stops lookup) -> SKIP
        visitor.FunctionDeclaration?.(fnB)
        visitor.TSAsExpression?.(asExpr(id("u"), fooType))
        visitor.VariableDeclaration?.(typedDecl("anyVal", anyType, id("raw")))
        visitor.TSAsExpression?.(asExpr(paren(id("anyVal")), fooType))
        visitor["FunctionDeclaration:exit"]?.(fnB)

        visitor["Program:exit"]?.(programNode)

        assert.strictEqual(messages.length, 6)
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

      assert.deepStrictEqual(boundaryJson, oxlintConfigs.typescriptBoundary())
      assert.deepStrictEqual(typeAwareJson, oxlintConfigs.typeAware())
      assert.deepStrictEqual(antiSlopJson, oxlintConfigs.antiSlop())
      assert.deepStrictEqual(boundaryJson.plugins, ["eslint", "typescript"])
      assert.deepStrictEqual(antiSlopJson.jsPlugins, [OXLINT_ANTI_SLOP_PLUGIN_SPECIFIER])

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
        plugins?: Array<"eslint" | "typescript" | "unicorn">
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
        ],
      }
      assert.strictEqual(configExample.extends?.length, 3)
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
