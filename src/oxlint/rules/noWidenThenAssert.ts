import * as Predicate from "effect/Predicate"
import {
  type AstNode,
  getTypeArguments,
  type IdentifierNode,
  isAstNode,
  isConstTypeAnnotation,
  isIdentifier,
  isTSTypeAnnotation,
  isTSTypeReference,
  isTypeCastExpression,
  isVariableDeclarator,
  type LintRuleModule,
  type ScopeLike,
  type ScopeReferenceLike,
  type ScopeVariableLike,
  type TypeCastExpressionNode,
  unwrapParens,
  unwrapTypeParens,
  type VariableDeclaratorNode,
} from "../ast.js"

export type BroadRecordKeyKind = "string" | "number" | "symbol" | "PropertyKey" | "any"

export type BroadTypeDescriptor =
  | { readonly kind: "unknown" | "any" | "object" }
  | {
      readonly kind: "record"
      readonly readonly: boolean
      readonly keyKind: BroadRecordKeyKind
      readonly valueKind: "unknown" | "any"
    }

const classifyBroadRecordKey = (node: AstNode): BroadRecordKeyKind | null => {
  const unwrapped = unwrapTypeParens(node)
  if (unwrapped.type === "TSStringKeyword") {
    return "string"
  }
  if (unwrapped.type === "TSNumberKeyword") {
    return "number"
  }
  if (unwrapped.type === "TSSymbolKeyword") {
    return "symbol"
  }
  if (unwrapped.type === "TSAnyKeyword") {
    return "any"
  }
  if (
    isTSTypeReference(unwrapped) &&
    isIdentifier(unwrapped.typeName) &&
    unwrapped.typeName.name === "PropertyKey" &&
    getTypeArguments(unwrapped).length === 0
  ) {
    return "PropertyKey"
  }
  return null
}

export const isNonNarrowingBroadAssertion = (
  wide: BroadTypeDescriptor,
  target: BroadTypeDescriptor,
): boolean => {
  if (target.kind === "unknown" || target.kind === "any") {
    return true
  }
  if (target.kind === "object") {
    return wide.kind === "object" || wide.kind === "record"
  }
  if (wide.kind === "record" && target.kind === "record") {
    const keyWiderOrEqual =
      wide.keyKind === target.keyKind ||
      target.keyKind === "PropertyKey" ||
      target.keyKind === "any"
    const valueWiderOrEqual =
      wide.valueKind === target.valueKind ||
      target.valueKind === "unknown" ||
      target.valueKind === "any"
    const readonlyWiderOrEqual = !wide.readonly || target.readonly
    return keyWiderOrEqual && valueWiderOrEqual && readonlyWiderOrEqual
  }
  return false
}

export const classifyBroadType = (typeNode: AstNode): BroadTypeDescriptor | null => {
  const unwrapped = unwrapTypeParens(typeNode)
  if (unwrapped.type === "TSUnknownKeyword") {
    return { kind: "unknown" }
  }
  if (unwrapped.type === "TSAnyKeyword") {
    return { kind: "any" }
  }
  if (unwrapped.type === "TSObjectKeyword") {
    return { kind: "object" }
  }
  if (isTSTypeReference(unwrapped) && isIdentifier(unwrapped.typeName)) {
    const typeArgs = getTypeArguments(unwrapped)
    if (unwrapped.typeName.name === "Record" && typeArgs.length === 2) {
      const keyArg = typeArgs[0]
      const valArg = typeArgs[1]
      if (keyArg !== undefined && valArg !== undefined) {
        const keyKind = classifyBroadRecordKey(keyArg)
        const val = unwrapTypeParens(valArg)
        if (keyKind !== null) {
          if (val.type === "TSUnknownKeyword") {
            return { kind: "record", readonly: false, keyKind, valueKind: "unknown" }
          }
          if (val.type === "TSAnyKeyword") {
            return { kind: "record", readonly: false, keyKind, valueKind: "any" }
          }
        }
      }
    }
    if (unwrapped.typeName.name === "Readonly" && typeArgs.length === 1) {
      const innerArg = typeArgs[0]
      if (innerArg !== undefined) {
        const inner = classifyBroadType(innerArg)
        if (inner !== null && inner.kind === "record" && !inner.readonly) {
          return {
            kind: "record",
            readonly: true,
            keyKind: inner.keyKind,
            valueKind: inner.valueKind,
          }
        }
      }
    }
  }
  return null
}

const getDeclaratorBroadKind = (decl: VariableDeclaratorNode): BroadTypeDescriptor | null => {
  if (!isIdentifier(decl.id)) {
    return null
  }
  if (isTSTypeAnnotation(decl.id.typeAnnotation)) {
    return classifyBroadType(decl.id.typeAnnotation.typeAnnotation)
  }
  if (decl.init !== null && isAstNode(decl.init)) {
    const init = unwrapParens(decl.init)
    if (isTypeCastExpression(init)) {
      return classifyBroadType(init.typeAnnotation)
    }
  }
  return null
}

const findReference = (
  startScope: ScopeLike,
  identifier: IdentifierNode,
): ScopeReferenceLike | null => {
  let current: ScopeLike | null = startScope
  while (current !== null) {
    for (const ref of current.references) {
      if (ref.identifier === identifier) {
        return ref
      }
    }
    current = current.upper
  }
  return null
}

const crossesFunctionBoundary = (fromScope: ScopeLike, targetScope: ScopeLike): boolean => {
  let current: ScopeLike | null = fromScope
  while (current !== null && current !== targetScope) {
    if (current.type === "function") {
      return true
    }
    current = current.upper
  }
  return current !== targetScope
}

const isNodeInsideFunctionBody = (node: AstNode, fnNode: AstNode): boolean => {
  if (!Predicate.hasProperty(fnNode, "body") || !isAstNode(fnNode.body)) {
    return false
  }
  const fnBody = fnNode.body
  let current: AstNode | null = node
  while (current !== null) {
    if (current === fnBody) {
      return true
    }
    if (current === fnNode) {
      return false
    }
    current =
      Predicate.hasProperty(current, "parent") && isAstNode(current.parent) ? current.parent : null
  }
  return false
}

const resolveVariableBroadKind = (
  variable: ScopeVariableLike,
  refNode: AstNode,
): BroadTypeDescriptor | null => {
  if (variable.defs.length === 0) {
    return null
  }
  const fnBlock =
    variable.scope.type === "function" && isAstNode(variable.scope.block)
      ? variable.scope.block
      : null
  const refInFnParams = fnBlock !== null && !isNodeInsideFunctionBody(refNode, fnBlock)

  let widened: BroadTypeDescriptor | null = null
  for (const def of variable.defs) {
    if (def.type !== "Variable") {
      return null
    }
    if (
      def.parent !== null &&
      def.parent !== undefined &&
      Predicate.hasProperty(def.parent, "declare") &&
      def.parent.declare === true
    ) {
      return null
    }
    if (!isVariableDeclarator(def.node)) {
      return null
    }
    // Parameter default initializers cannot see body-local `var` bindings (separate ES2015+ scope).
    if (refInFnParams && fnBlock !== null && isNodeInsideFunctionBody(def.node, fnBlock)) {
      return null
    }
    const kind = getDeclaratorBroadKind(def.node)
    if (kind !== null) {
      widened = kind
    } else if (isIdentifier(def.node.id) && isTSTypeAnnotation(def.node.id.typeAnnotation)) {
      return null
    }
  }
  return widened
}

const WIDEN_THEN_ASSERT_MESSAGE =
  "Avoid widening a binding and then asserting it to a narrower type. Keep the concrete type from initialization through use, or decode untrusted input once with a runtime schema."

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
    const checkAssertion = (node: TypeCastExpressionNode): void => {
      if (context.sourceCode === undefined) {
        return
      }
      const expr = unwrapParens(node.expression)
      if (!isIdentifier(expr)) {
        return
      }
      if (isConstTypeAnnotation(node.typeAnnotation)) {
        return
      }
      const targetKind = classifyBroadType(node.typeAnnotation)
      if (targetKind !== null && (targetKind.kind === "unknown" || targetKind.kind === "any")) {
        return
      }
      const ref = findReference(context.sourceCode.getScope(node), expr)
      const resolved = ref?.resolved ?? null
      if (ref === null || resolved === null) {
        return
      }
      if (crossesFunctionBoundary(ref.from, resolved.scope)) {
        return
      }
      const wideKind = resolveVariableBroadKind(resolved, expr)
      if (wideKind === null) {
        return
      }
      if (targetKind !== null && isNonNarrowingBroadAssertion(wideKind, targetKind)) {
        return
      }
      context.report({
        node,
        message: WIDEN_THEN_ASSERT_MESSAGE,
      })
    }

    return {
      TSAsExpression: checkAssertion,
      TSTypeAssertion: checkAssertion,
    }
  },
}
