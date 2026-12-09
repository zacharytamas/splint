import * as Predicate from "effect/Predicate"
import {
  type AstNode,
  type CallExpressionNode,
  type ClassLikeNode,
  type FunctionLikeNode,
  isAstNode,
  isCallExpression,
  isClassLike,
  isExportDefaultDeclaration,
  isExportNamedDeclaration,
  isFunctionLike,
  isIdentifier,
  isMemberExpression,
  isMethodDefinition,
  isObjectExpression,
  isProperty,
  isPropertyDefinition,
  isTSQualifiedName,
  isTSTypeAnnotation,
  isTSTypeReference,
  isTypeCastExpression,
  isVariableDeclaration,
  type LintPluginModule,
  type LintRuleModule,
  type RuleContext,
  type TypeCastExpressionNode,
  unwrapExportValueWrappers,
  unwrapParens,
  unwrapParensAndChain,
  unwrapTypeParens,
  type VariableDeclaratorNode,
} from "./ast.js"

const isConstTypeAnnotation = (typeNode: AstNode): boolean => {
  const unwrapped = unwrapTypeParens(typeNode)
  return (
    isTSTypeReference(unwrapped) &&
    isIdentifier(unwrapped.typeName) &&
    unwrapped.typeName.name === "const"
  )
}

const isUnknownTypeAnnotation = (typeNode: AstNode): boolean => typeNode.type === "TSUnknownKeyword"

const getTypeArguments = (ref: AstNode): ReadonlyArray<AstNode> => {
  if (!isTSTypeReference(ref)) {
    return []
  }
  const inst = ref.typeArguments ?? ref.typeParameters
  if (inst === null || inst === undefined || !Array.isArray(inst.params)) {
    return []
  }
  return inst.params
}

const getQualifiedNameParts = (node: AstNode): ReadonlyArray<string> | null => {
  if (isIdentifier(node)) {
    return [node.name]
  }
  if (isTSQualifiedName(node)) {
    const leftParts = getQualifiedNameParts(node.left)
    if (leftParts === null || !isIdentifier(node.right)) {
      return null
    }
    return [...leftParts, node.right.name]
  }
  return null
}

const isUnknownExposingReturnType = (typeNode: AstNode): boolean => {
  if (isUnknownTypeAnnotation(typeNode)) {
    return true
  }
  if (!isTSTypeReference(typeNode)) {
    return false
  }
  const typeArgs = getTypeArguments(typeNode)
  const firstArg = typeArgs[0]
  if (firstArg === undefined || !isUnknownTypeAnnotation(firstArg)) {
    return false
  }
  const nameParts = getQualifiedNameParts(typeNode.typeName)
  if (nameParts === null) {
    return false
  }
  const joined = nameParts.join(".")
  if (joined === "Promise") {
    return typeArgs.length === 1
  }
  if (joined === "Effect.Effect" || joined === "Effect.fn.Return") {
    return typeArgs.length >= 1 && typeArgs.length <= 3
  }
  return false
}

const isMemberCall = (
  node: AstNode,
  objectName: string,
  methodNames: ReadonlySet<string>,
): boolean => {
  if (!isCallExpression(node)) {
    return false
  }
  const callee = unwrapParens(node.callee)
  return (
    isMemberExpression(callee) &&
    !callee.computed &&
    isIdentifier(callee.object) &&
    callee.object.name === objectName &&
    isIdentifier(callee.property) &&
    methodNames.has(callee.property.name)
  )
}

const EFFECT_GEN_METHODS = new Set(["gen", "fn", "fnUntraced"])
const EFFECT_FN_METHODS = new Set(["fn"])
const EFFECT_TRY_METHODS = new Set(["try", "tryPromise"])
const MODULE_MOCK_FRAMEWORKS = new Set(["vi", "jest"])
const MODULE_MOCK_METHODS = new Set(["mock", "doMock", "unstable_mockModule"])
const JSON_PARSE_METHODS = new Set(["parse"])

const isEffectGenBoundaryCall = (node: CallExpressionNode): boolean => {
  if (isMemberCall(node, "Effect", EFFECT_GEN_METHODS)) {
    return true
  }
  const callee = unwrapParens(node.callee)
  return isMemberCall(callee, "Effect", EFFECT_FN_METHODS)
}

const isEffectTryBoundaryCall = (node: CallExpressionNode): boolean =>
  isMemberCall(node, "Effect", EFFECT_TRY_METHODS)

const checkChainedAssertionNode = (node: TypeCastExpressionNode, context: RuleContext): void => {
  const inner = unwrapParens(node.expression)
  if (!isTypeCastExpression(inner)) {
    return
  }
  if (isConstTypeAnnotation(inner.typeAnnotation) || isConstTypeAnnotation(node.typeAnnotation)) {
    return
  }
  context.report({
    node: node.typeAnnotation,
    message:
      "This assertion chain discards type evidence. Keep the original precise type, or parse untrusted input at its boundary before narrowing it.",
  })
}

export const noChainedTypeAssertionsRule: LintRuleModule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow chained type assertions (`as unknown as T` or `<T><unknown>x`) that discard type evidence.",
    },
    schema: [],
  },
  create: (context) => ({
    TSAsExpression: (node) => checkChainedAssertionNode(node, context),
    TSTypeAssertion: (node) => checkChainedAssertionNode(node, context),
  }),
}

const checkJsonParseAssertionNode = (node: TypeCastExpressionNode, context: RuleContext): void => {
  const inner = unwrapParensAndChain(node.expression)
  if (!isMemberCall(inner, "JSON", JSON_PARSE_METHODS)) {
    return
  }
  if (isConstTypeAnnotation(node.typeAnnotation) || isUnknownTypeAnnotation(node.typeAnnotation)) {
    return
  }
  context.report({
    node,
    message:
      "Avoid asserting `JSON.parse(...)` directly. Decode JSON payloads with a runtime schema (e.g. Effect `Schema.decodeUnknownEffect` + `Schema.fromJsonString`) so malformed input becomes a typed error.",
  })
}

export const noJsonParseAssertionRule: LintRuleModule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow asserting `JSON.parse(...)` directly instead of validating with a schema.",
    },
    schema: [],
  },
  create: (context) => ({
    TSAsExpression: (node) => checkJsonParseAssertionNode(node, context),
    TSTypeAssertion: (node) => checkJsonParseAssertionNode(node, context),
  }),
}

export const noModuleMockingRule: LintRuleModule = {
  meta: {
    type: "problem",
    docs: {
      description: "Prefer dependency injection over `vi.mock` / `jest.mock` module mocking.",
    },
    schema: [],
  },
  create: (context) => ({
    CallExpression(node) {
      const callee = unwrapParens(node.callee)
      if (
        !isMemberExpression(callee) ||
        callee.computed ||
        !isIdentifier(callee.object) ||
        !MODULE_MOCK_FRAMEWORKS.has(callee.object.name) ||
        !isIdentifier(callee.property) ||
        !MODULE_MOCK_METHODS.has(callee.property.name)
      ) {
        return
      }
      context.report({
        node: callee.object,
        message:
          "Replace module mocking with dependency injection through a real interface, service layer, or faithful test implementation.",
      })
    },
  }),
}

export const noTryCatchInEffectGenRule: LintRuleModule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow raw `try/catch` inside `Effect.gen`, `Effect.fn`, or `Effect.fnUntraced`.",
    },
    schema: [],
  },
  create: (context) => {
    const boundaryStack: Array<boolean> = []
    return {
      CallExpression(node) {
        if (isEffectTryBoundaryCall(node)) {
          boundaryStack.push(false)
        } else if (isEffectGenBoundaryCall(node)) {
          boundaryStack.push(true)
        }
      },
      "CallExpression:exit"(node) {
        if (isEffectTryBoundaryCall(node) || isEffectGenBoundaryCall(node)) {
          boundaryStack.pop()
        }
      },
      TryStatement(node) {
        const insideEffectGen = boundaryStack[boundaryStack.length - 1] === true
        if (insideEffectGen && node.handler !== null) {
          context.report({
            node,
            message:
              "Avoid raw `try/catch` inside `Effect.gen` or `Effect.fn`. Wrap throwing code in `Effect.try` / `Effect.tryPromise` and recover with typed `Effect.catchTag` or `Effect.catch`.",
          })
        }
      },
    }
  },
}

const UNKNOWN_RETURN_MESSAGE =
  "This exported function exposes `unknown` to its caller. Parse the value at its boundary and return a named domain type."

const checkExportedFunctionReturn = (
  fnNode: FunctionLikeNode,
  reportNode: AstNode,
  context: RuleContext,
): void => {
  const ret = fnNode.returnType
  if (isTSTypeAnnotation(ret) && isUnknownExposingReturnType(ret.typeAnnotation)) {
    context.report({
      node: reportNode,
      message: UNKNOWN_RETURN_MESSAGE,
    })
  }
}

const checkExportedCallableValue = (
  expr: AstNode,
  reportNode: AstNode | null,
  context: RuleContext,
): boolean => {
  const unwrapped = unwrapExportValueWrappers(expr)
  if (isFunctionLike(unwrapped)) {
    checkExportedFunctionReturn(unwrapped, reportNode ?? unwrapped, context)
    return true
  }
  if (isCallExpression(unwrapped) && isEffectGenBoundaryCall(unwrapped)) {
    const fnArg = unwrapped.arguments[0]
    if (fnArg !== undefined && isAstNode(fnArg) && isFunctionLike(fnArg)) {
      checkExportedFunctionReturn(fnArg, reportNode ?? fnArg, context)
      return true
    }
  }
  return false
}

const checkExportedClassMethods = (clsNode: ClassLikeNode, context: RuleContext): void => {
  for (const member of clsNode.body.body) {
    if (isMethodDefinition(member)) {
      if (
        member.key.type === "PrivateIdentifier" ||
        member.accessibility === "private" ||
        member.accessibility === "protected"
      ) {
        continue
      }
      if (isFunctionLike(member.value)) {
        checkExportedFunctionReturn(member.value, member, context)
      }
      continue
    }
    if (isPropertyDefinition(member)) {
      if (
        member.key.type === "PrivateIdentifier" ||
        member.accessibility === "private" ||
        member.accessibility === "protected"
      ) {
        continue
      }
      if (member.value !== undefined && member.value !== null && isAstNode(member.value)) {
        if (!checkExportedCallableValue(member.value, member, context)) {
          checkExportedValueExpression(member.value, context)
        }
      }
    }
  }
}

const checkExportedValueExpression = (expr: AstNode, context: RuleContext): void => {
  if (checkExportedCallableValue(expr, null, context)) {
    return
  }
  const unwrapped = unwrapExportValueWrappers(expr)
  if (isClassLike(unwrapped)) {
    checkExportedClassMethods(unwrapped, context)
    return
  }
  if (isObjectExpression(unwrapped)) {
    for (const prop of unwrapped.properties) {
      if (!isProperty(prop)) {
        continue
      }
      if (!checkExportedCallableValue(prop.value, prop, context)) {
        checkExportedValueExpression(prop.value, context)
      }
    }
  }
}

const checkExportedDeclaration = (decl: AstNode, context: RuleContext): void => {
  if (isFunctionLike(decl)) {
    checkExportedFunctionReturn(decl, decl, context)
    return
  }
  if (isClassLike(decl)) {
    checkExportedClassMethods(decl, context)
    return
  }
  if (isVariableDeclaration(decl)) {
    for (const declarator of decl.declarations) {
      if (declarator.init !== null && isAstNode(declarator.init)) {
        checkExportedValueExpression(declarator.init, context)
      }
    }
    return
  }
  checkExportedValueExpression(decl, context)
}

export const noUnknownReturnsRule: LintRuleModule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow exported functions and methods returning `unknown`, `Promise<unknown>`, or `Effect.Effect<unknown>`.",
    },
    schema: [],
  },
  create: (context) => ({
    Program(program) {
      const lateExportedNames = new Set<string>()
      for (const stmt of program.body) {
        if (isExportNamedDeclaration(stmt) && stmt.declaration === null && stmt.source === null) {
          for (const spec of stmt.specifiers) {
            if (isIdentifier(spec.local)) {
              lateExportedNames.add(spec.local.name)
            }
          }
        } else if (isExportDefaultDeclaration(stmt) && isIdentifier(stmt.declaration)) {
          lateExportedNames.add(stmt.declaration.name)
        }
      }

      for (const stmt of program.body) {
        if (isExportNamedDeclaration(stmt)) {
          if (stmt.declaration !== null && isAstNode(stmt.declaration)) {
            checkExportedDeclaration(stmt.declaration, context)
          }
          continue
        }
        if (isExportDefaultDeclaration(stmt)) {
          if (!isIdentifier(stmt.declaration)) {
            checkExportedDeclaration(stmt.declaration, context)
          }
          continue
        }
        if (isFunctionLike(stmt) && isIdentifier(stmt.id) && lateExportedNames.has(stmt.id.name)) {
          checkExportedFunctionReturn(stmt, stmt, context)
          continue
        }
        if (isClassLike(stmt) && isIdentifier(stmt.id) && lateExportedNames.has(stmt.id.name)) {
          checkExportedClassMethods(stmt, context)
          continue
        }
        if (isVariableDeclaration(stmt)) {
          for (const declarator of stmt.declarations) {
            if (
              Predicate.hasProperty(declarator, "id") &&
              isAstNode(declarator.id) &&
              isIdentifier(declarator.id) &&
              lateExportedNames.has(declarator.id.name) &&
              declarator.init !== null &&
              isAstNode(declarator.init)
            ) {
              checkExportedValueExpression(declarator.init, context)
            }
          }
        }
      }
    },
  }),
}

type BroadTypeKind =
  | "unknown"
  | "any"
  | "object"
  | "record-unknown"
  | "record-any"
  | "readonly-record-unknown"
  | "readonly-record-any"

const classifyBroadType = (typeNode: AstNode): BroadTypeKind | null => {
  const unwrapped = unwrapTypeParens(typeNode)
  if (unwrapped.type === "TSUnknownKeyword") {
    return "unknown"
  }
  if (unwrapped.type === "TSAnyKeyword") {
    return "any"
  }
  if (unwrapped.type === "TSObjectKeyword") {
    return "object"
  }
  if (isTSTypeReference(unwrapped) && isIdentifier(unwrapped.typeName)) {
    const typeArgs = getTypeArguments(unwrapped)
    if (unwrapped.typeName.name === "Record" && typeArgs.length === 2) {
      const valArg = typeArgs[1]
      if (valArg !== undefined) {
        const val = unwrapTypeParens(valArg)
        if (val.type === "TSUnknownKeyword") {
          return "record-unknown"
        }
        if (val.type === "TSAnyKeyword") {
          return "record-any"
        }
      }
    }
    if (unwrapped.typeName.name === "Readonly" && typeArgs.length === 1) {
      const innerArg = typeArgs[0]
      if (innerArg !== undefined) {
        const inner = classifyBroadType(innerArg)
        if (inner === "record-unknown") {
          return "readonly-record-unknown"
        }
        if (inner === "record-any") {
          return "readonly-record-any"
        }
      }
    }
  }
  return null
}

const getDeclaratorBroadKind = (decl: VariableDeclaratorNode): BroadTypeKind | null => {
  if (!isIdentifier(decl.id)) {
    return null
  }
  if (isTSTypeAnnotation(decl.id.typeAnnotation)) {
    const kind = classifyBroadType(decl.id.typeAnnotation.typeAnnotation)
    if (kind !== null) {
      return kind
    }
  }
  if (decl.init !== null && isAstNode(decl.init)) {
    const init = unwrapParens(decl.init)
    if (isTypeCastExpression(init)) {
      return classifyBroadType(init.typeAnnotation)
    }
  }
  return null
}

const WIDEN_THEN_ASSERT_MESSAGE =
  "Avoid widening a binding and then asserting it to a narrower type. Keep the concrete type from initialization through use, or decode untrusted input once with a runtime schema."

interface LexicalScope {
  readonly isFunctionBoundary: boolean
  readonly bindings: Map<string, BroadTypeKind | null>
}

export const noWidenThenAssertRule: LintRuleModule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow widening a binding (`const u: unknown = expr`) and later asserting it to a narrower type (`u as T`).",
    },
    schema: [],
  },
  create: (context) => {
    const scopes: Array<LexicalScope> = []
    const pushScope = (isFunctionBoundary: boolean): void => {
      scopes.push({ isFunctionBoundary, bindings: new Map() })
    }
    const popScope = (): void => {
      scopes.pop()
    }
    const setBinding = (name: string, kind: BroadTypeKind | null): void => {
      const current = scopes[scopes.length - 1]
      if (current !== undefined) {
        current.bindings.set(name, kind)
      }
    }
    const lookupWidened = (name: string): BroadTypeKind | null => {
      for (let i = scopes.length - 1; i >= 0; i -= 1) {
        const scope = scopes[i]
        if (scope === undefined) {
          continue
        }
        if (scope.bindings.has(name)) {
          return scope.bindings.get(name) ?? null
        }
        if (scope.isFunctionBoundary) {
          break
        }
      }
      return null
    }
    const checkAssertion = (node: TypeCastExpressionNode): void => {
      const expr = unwrapParens(node.expression)
      if (!isIdentifier(expr)) {
        return
      }
      if (isConstTypeAnnotation(node.typeAnnotation)) {
        return
      }
      const targetKind = classifyBroadType(node.typeAnnotation)
      if (targetKind === "unknown" || targetKind === "any") {
        return
      }
      const wideKind = lookupWidened(expr.name)
      if (wideKind === null) {
        return
      }
      if (targetKind !== null && targetKind === wideKind) {
        return
      }
      context.report({
        node,
        message: WIDEN_THEN_ASSERT_MESSAGE,
      })
    }

    return {
      Program: () => pushScope(true),
      "Program:exit": popScope,
      FunctionDeclaration: () => pushScope(true),
      "FunctionDeclaration:exit": popScope,
      FunctionExpression: () => pushScope(true),
      "FunctionExpression:exit": popScope,
      ArrowFunctionExpression: () => pushScope(true),
      "ArrowFunctionExpression:exit": popScope,
      BlockStatement: () => pushScope(false),
      "BlockStatement:exit": popScope,
      CatchClause: (node) => {
        pushScope(false)
        if (isAstNode(node.param) && isIdentifier(node.param)) {
          setBinding(node.param.name, null)
        }
      },
      "CatchClause:exit": popScope,
      ForStatement: () => pushScope(false),
      "ForStatement:exit": popScope,
      ForInStatement: () => pushScope(false),
      "ForInStatement:exit": popScope,
      ForOfStatement: () => pushScope(false),
      "ForOfStatement:exit": popScope,
      VariableDeclaration: (node) => {
        if (node.declare === true) {
          return
        }
        for (const decl of node.declarations) {
          if (isIdentifier(decl.id)) {
            setBinding(decl.id.name, getDeclaratorBroadKind(decl))
          }
        }
      },
      TSAsExpression: checkAssertion,
      TSTypeAssertion: checkAssertion,
    }
  },
}

export const antiSlopPlugin: LintPluginModule = {
  meta: {
    name: "anti-slop",
  },
  rules: {
    "no-chained-type-assertions": noChainedTypeAssertionsRule,
    "no-json-parse-assertion": noJsonParseAssertionRule,
    "no-module-mocking": noModuleMockingRule,
    "no-try-catch-in-effect-gen": noTryCatchInEffectGenRule,
    "no-unknown-returns": noUnknownReturnsRule,
    "no-widen-then-assert": noWidenThenAssertRule,
  },
}

export default antiSlopPlugin
