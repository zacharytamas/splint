import * as Predicate from "effect/Predicate"

export interface AstNode {
  readonly type: string
}

export interface IdentifierNode extends AstNode {
  readonly type: "Identifier"
  readonly name: string
  readonly typeAnnotation?: TSTypeAnnotationNode | null | undefined
}

export interface PrivateIdentifierNode extends AstNode {
  readonly type: "PrivateIdentifier"
  readonly name: string
}

export interface MemberExpressionNode extends AstNode {
  readonly type: "MemberExpression"
  readonly object: AstNode
  readonly property: AstNode
  readonly computed: boolean
}

export interface CallExpressionNode extends AstNode {
  readonly type: "CallExpression"
  readonly callee: AstNode
  readonly arguments: ReadonlyArray<AstNode>
}

export interface ChainExpressionNode extends AstNode {
  readonly type: "ChainExpression"
  readonly expression: AstNode
}

export interface ParenthesizedExpressionNode extends AstNode {
  readonly type: "ParenthesizedExpression"
  readonly expression: AstNode
}

export interface TSAsExpressionNode extends AstNode {
  readonly type: "TSAsExpression"
  readonly expression: AstNode
  readonly typeAnnotation: AstNode
}

export interface TSTypeAssertionNode extends AstNode {
  readonly type: "TSTypeAssertion"
  readonly expression: AstNode
  readonly typeAnnotation: AstNode
}

export type TypeCastExpressionNode = TSAsExpressionNode | TSTypeAssertionNode

export interface TSSatisfiesExpressionNode extends AstNode {
  readonly type: "TSSatisfiesExpression"
  readonly expression: AstNode
  readonly typeAnnotation: AstNode
}

export interface TSTypeAnnotationNode extends AstNode {
  readonly type: "TSTypeAnnotation"
  readonly typeAnnotation: AstNode
}

export interface TSParenthesizedTypeNode extends AstNode {
  readonly type: "TSParenthesizedType"
  readonly typeAnnotation: AstNode
}

export interface CatchClauseNode extends AstNode {
  readonly type: "CatchClause"
  readonly param?: AstNode | null | undefined
}

export interface TSTypeParameterInstantiationNode extends AstNode {
  readonly type: "TSTypeParameterInstantiation"
  readonly params: ReadonlyArray<AstNode>
}

export interface TSQualifiedNameNode extends AstNode {
  readonly type: "TSQualifiedName"
  readonly left: AstNode
  readonly right: AstNode
}

export interface TSTypeReferenceNode extends AstNode {
  readonly type: "TSTypeReference"
  readonly typeName: AstNode
  readonly typeArguments?: TSTypeParameterInstantiationNode | null | undefined
  readonly typeParameters?: TSTypeParameterInstantiationNode | null | undefined
}

export interface TryStatementNode extends AstNode {
  readonly type: "TryStatement"
  readonly handler: AstNode | null
}

export interface FunctionLikeNode extends AstNode {
  readonly type:
    | "FunctionDeclaration"
    | "FunctionExpression"
    | "ArrowFunctionExpression"
    | "TSDeclareFunction"
    | "TSEmptyBodyFunctionExpression"
  readonly id?: IdentifierNode | null | undefined
  readonly returnType?: TSTypeAnnotationNode | null | undefined
}

export interface MethodDefinitionNode extends AstNode {
  readonly type: "MethodDefinition" | "TSAbstractMethodDefinition"
  readonly key: AstNode
  readonly value: AstNode
  readonly accessibility?: "public" | "protected" | "private" | null | undefined
}

export interface PropertyDefinitionNode extends AstNode {
  readonly type: "PropertyDefinition"
  readonly key: AstNode
  readonly value?: AstNode | null | undefined
  readonly accessibility?: "public" | "protected" | "private" | null | undefined
}

export interface PropertyNode extends AstNode {
  readonly type: "Property"
  readonly key: AstNode
  readonly value: AstNode
  readonly method?: boolean | undefined
}

export interface ClassLikeNode extends AstNode {
  readonly type: "ClassDeclaration" | "ClassExpression"
  readonly id?: IdentifierNode | null | undefined
  readonly body: {
    readonly body: ReadonlyArray<AstNode>
  }
}

export interface ObjectExpressionNode extends AstNode {
  readonly type: "ObjectExpression"
  readonly properties: ReadonlyArray<AstNode>
}

export interface VariableDeclaratorNode extends AstNode {
  readonly type: "VariableDeclarator"
  readonly id: AstNode
  readonly init: AstNode | null
}

export interface VariableDeclarationNode extends AstNode {
  readonly type: "VariableDeclaration"
  readonly kind?: string | undefined
  readonly declarations: ReadonlyArray<VariableDeclaratorNode>
  readonly declare?: boolean | undefined
}

export interface ExportSpecifierNode extends AstNode {
  readonly type: "ExportSpecifier"
  readonly local: AstNode
}

export interface ExportNamedDeclarationNode extends AstNode {
  readonly type: "ExportNamedDeclaration"
  readonly declaration: AstNode | null
  readonly source: AstNode | null
  readonly specifiers: ReadonlyArray<ExportSpecifierNode>
}

export interface ExportDefaultDeclarationNode extends AstNode {
  readonly type: "ExportDefaultDeclaration"
  readonly declaration: AstNode
}

export interface ProgramNode extends AstNode {
  readonly type: "Program"
  readonly body: ReadonlyArray<AstNode>
}

export interface RuleContext {
  readonly report: (descriptor: { readonly node: AstNode; readonly message: string }) => void
}

export interface NamedDeclarationNode extends AstNode {
  readonly id?: AstNode | null | undefined
}

export interface RuleVisitor {
  readonly Program?: (node: ProgramNode) => void
  readonly "Program:exit"?: (node: ProgramNode) => void
  readonly FunctionDeclaration?: (node: FunctionLikeNode) => void
  readonly "FunctionDeclaration:exit"?: (node: FunctionLikeNode) => void
  readonly FunctionExpression?: (node: FunctionLikeNode) => void
  readonly "FunctionExpression:exit"?: (node: FunctionLikeNode) => void
  readonly ArrowFunctionExpression?: (node: FunctionLikeNode) => void
  readonly "ArrowFunctionExpression:exit"?: (node: FunctionLikeNode) => void
  readonly ClassDeclaration?: (node: ClassLikeNode) => void
  readonly ClassExpression?: (node: ClassLikeNode) => void
  readonly "ClassExpression:exit"?: (node: ClassLikeNode) => void
  readonly TSEnumDeclaration?: (node: NamedDeclarationNode) => void
  readonly "TSEnumDeclaration:exit"?: (node: NamedDeclarationNode) => void
  readonly TSModuleDeclaration?: (node: NamedDeclarationNode) => void
  readonly TSImportEqualsDeclaration?: (node: NamedDeclarationNode) => void
  readonly TSDeclareFunction?: (node: NamedDeclarationNode) => void
  readonly BlockStatement?: (node: AstNode) => void
  readonly "BlockStatement:exit"?: (node: AstNode) => void
  readonly CatchClause?: (node: CatchClauseNode) => void
  readonly "CatchClause:exit"?: (node: CatchClauseNode) => void
  readonly ForStatement?: (node: AstNode) => void
  readonly "ForStatement:exit"?: (node: AstNode) => void
  readonly ForInStatement?: (node: AstNode) => void
  readonly "ForInStatement:exit"?: (node: AstNode) => void
  readonly ForOfStatement?: (node: AstNode) => void
  readonly "ForOfStatement:exit"?: (node: AstNode) => void
  readonly SwitchStatement?: (node: AstNode) => void
  readonly "SwitchStatement:exit"?: (node: AstNode) => void
  readonly SwitchCase?: (node: AstNode) => void
  readonly StaticBlock?: (node: AstNode) => void
  readonly "StaticBlock:exit"?: (node: AstNode) => void
  readonly TSModuleBlock?: (node: AstNode) => void
  readonly "TSModuleBlock:exit"?: (node: AstNode) => void
  readonly VariableDeclaration?: (node: VariableDeclarationNode) => void
  readonly TSAsExpression?: (node: TSAsExpressionNode) => void
  readonly TSTypeAssertion?: (node: TSTypeAssertionNode) => void
  readonly CallExpression?: (node: CallExpressionNode) => void
  readonly "CallExpression:exit"?: (node: CallExpressionNode) => void
  readonly TryStatement?: (node: TryStatementNode) => void
}

export interface LintRuleModule {
  readonly meta: {
    readonly type: "problem" | "suggestion"
    readonly docs: {
      readonly description: string
    }
    readonly schema: ReadonlyArray<never>
  }
  readonly create: (context: RuleContext) => RuleVisitor
}

export interface LintPluginModule {
  readonly meta: {
    readonly name: string
  }
  readonly rules: Readonly<Record<string, LintRuleModule>>
}

export const isAstNode = (value: unknown): value is AstNode =>
  Predicate.isObject(value) &&
  Predicate.hasProperty(value, "type") &&
  Predicate.isString(value.type)

export const isIdentifier = (node: AstNode | null | undefined): node is IdentifierNode =>
  node !== null &&
  node !== undefined &&
  node.type === "Identifier" &&
  Predicate.hasProperty(node, "name") &&
  Predicate.isString(node.name)

export const isMemberExpression = (
  node: AstNode | null | undefined,
): node is MemberExpressionNode =>
  node !== null &&
  node !== undefined &&
  node.type === "MemberExpression" &&
  Predicate.hasProperty(node, "object") &&
  isAstNode(node.object) &&
  Predicate.hasProperty(node, "property") &&
  isAstNode(node.property) &&
  Predicate.hasProperty(node, "computed") &&
  Predicate.isBoolean(node.computed)

export const isCallExpression = (node: AstNode | null | undefined): node is CallExpressionNode =>
  node !== null &&
  node !== undefined &&
  node.type === "CallExpression" &&
  Predicate.hasProperty(node, "callee") &&
  isAstNode(node.callee) &&
  Predicate.hasProperty(node, "arguments") &&
  Array.isArray(node.arguments)

export const isChainExpression = (node: AstNode | null | undefined): node is ChainExpressionNode =>
  node !== null &&
  node !== undefined &&
  node.type === "ChainExpression" &&
  Predicate.hasProperty(node, "expression") &&
  isAstNode(node.expression)

export const isTypeCastExpression = (
  node: AstNode | null | undefined,
): node is TypeCastExpressionNode =>
  node !== null &&
  node !== undefined &&
  (node.type === "TSAsExpression" || node.type === "TSTypeAssertion") &&
  Predicate.hasProperty(node, "expression") &&
  isAstNode(node.expression) &&
  Predicate.hasProperty(node, "typeAnnotation") &&
  isAstNode(node.typeAnnotation)

export const isTSSatisfiesExpression = (
  node: AstNode | null | undefined,
): node is TSSatisfiesExpressionNode =>
  node !== null &&
  node !== undefined &&
  node.type === "TSSatisfiesExpression" &&
  Predicate.hasProperty(node, "expression") &&
  isAstNode(node.expression) &&
  Predicate.hasProperty(node, "typeAnnotation") &&
  isAstNode(node.typeAnnotation)

export const isParenthesizedExpression = (
  node: AstNode | null | undefined,
): node is ParenthesizedExpressionNode =>
  node !== null &&
  node !== undefined &&
  node.type === "ParenthesizedExpression" &&
  Predicate.hasProperty(node, "expression") &&
  isAstNode(node.expression)

export const unwrapParens = (node: AstNode): AstNode => {
  let current = node
  while (isParenthesizedExpression(current)) {
    current = current.expression
  }
  return current
}

export const unwrapParensAndChain = (node: AstNode): AstNode => {
  let current = node
  while (isParenthesizedExpression(current) || isChainExpression(current)) {
    current = current.expression
  }
  return current
}

export const unwrapExportValueWrappers = (node: AstNode): AstNode => {
  let current = node
  while (
    isParenthesizedExpression(current) ||
    isTypeCastExpression(current) ||
    isTSSatisfiesExpression(current)
  ) {
    current = current.expression
  }
  return current
}

export const isTSTypeReference = (node: AstNode | null | undefined): node is TSTypeReferenceNode =>
  node !== null &&
  node !== undefined &&
  node.type === "TSTypeReference" &&
  Predicate.hasProperty(node, "typeName") &&
  isAstNode(node.typeName)

export const isTSQualifiedName = (node: AstNode | null | undefined): node is TSQualifiedNameNode =>
  node !== null &&
  node !== undefined &&
  node.type === "TSQualifiedName" &&
  Predicate.hasProperty(node, "left") &&
  isAstNode(node.left) &&
  Predicate.hasProperty(node, "right") &&
  isAstNode(node.right)

export const isTSTypeAnnotation = (
  node: AstNode | null | undefined,
): node is TSTypeAnnotationNode =>
  node !== null &&
  node !== undefined &&
  node.type === "TSTypeAnnotation" &&
  Predicate.hasProperty(node, "typeAnnotation") &&
  isAstNode(node.typeAnnotation)

export const isTSParenthesizedType = (
  node: AstNode | null | undefined,
): node is TSParenthesizedTypeNode =>
  node !== null &&
  node !== undefined &&
  node.type === "TSParenthesizedType" &&
  Predicate.hasProperty(node, "typeAnnotation") &&
  isAstNode(node.typeAnnotation)

export const unwrapTypeParens = (node: AstNode): AstNode => {
  let current = node
  while (isTSParenthesizedType(current)) {
    current = current.typeAnnotation
  }
  return current
}

export const isFunctionLike = (node: AstNode | null | undefined): node is FunctionLikeNode =>
  node !== null &&
  node !== undefined &&
  (node.type === "FunctionDeclaration" ||
    node.type === "FunctionExpression" ||
    node.type === "ArrowFunctionExpression" ||
    node.type === "TSDeclareFunction" ||
    node.type === "TSEmptyBodyFunctionExpression")

export const isClassLike = (node: AstNode | null | undefined): node is ClassLikeNode =>
  node !== null &&
  node !== undefined &&
  (node.type === "ClassDeclaration" || node.type === "ClassExpression") &&
  Predicate.hasProperty(node, "body") &&
  Predicate.isObject(node.body) &&
  Predicate.hasProperty(node.body, "body") &&
  Array.isArray(node.body.body)

export const isMethodDefinition = (
  node: AstNode | null | undefined,
): node is MethodDefinitionNode =>
  node !== null &&
  node !== undefined &&
  (node.type === "MethodDefinition" || node.type === "TSAbstractMethodDefinition") &&
  Predicate.hasProperty(node, "key") &&
  isAstNode(node.key) &&
  Predicate.hasProperty(node, "value") &&
  isAstNode(node.value)

export const isPropertyDefinition = (
  node: AstNode | null | undefined,
): node is PropertyDefinitionNode =>
  node !== null &&
  node !== undefined &&
  node.type === "PropertyDefinition" &&
  Predicate.hasProperty(node, "key") &&
  isAstNode(node.key)

export const isObjectExpression = (
  node: AstNode | null | undefined,
): node is ObjectExpressionNode =>
  node !== null &&
  node !== undefined &&
  node.type === "ObjectExpression" &&
  Predicate.hasProperty(node, "properties") &&
  Array.isArray(node.properties)

export const isProperty = (node: AstNode | null | undefined): node is PropertyNode =>
  node !== null &&
  node !== undefined &&
  node.type === "Property" &&
  Predicate.hasProperty(node, "key") &&
  isAstNode(node.key) &&
  Predicate.hasProperty(node, "value") &&
  isAstNode(node.value)

export const isVariableDeclaration = (
  node: AstNode | null | undefined,
): node is VariableDeclarationNode =>
  node !== null &&
  node !== undefined &&
  node.type === "VariableDeclaration" &&
  Predicate.hasProperty(node, "declarations") &&
  Array.isArray(node.declarations)

export const isExportNamedDeclaration = (
  node: AstNode | null | undefined,
): node is ExportNamedDeclarationNode =>
  node !== null &&
  node !== undefined &&
  node.type === "ExportNamedDeclaration" &&
  Predicate.hasProperty(node, "specifiers") &&
  Array.isArray(node.specifiers)

export const isExportDefaultDeclaration = (
  node: AstNode | null | undefined,
): node is ExportDefaultDeclarationNode =>
  node !== null &&
  node !== undefined &&
  node.type === "ExportDefaultDeclaration" &&
  Predicate.hasProperty(node, "declaration") &&
  isAstNode(node.declaration)
