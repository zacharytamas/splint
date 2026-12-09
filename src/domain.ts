import { Schema } from "effect"

export const LinterKind = Schema.Literals(["biome", "oxlint"])
export type LinterKind = (typeof LinterKind)["Type"]

export interface LinterMetadata {
  readonly ignoreDirective: string
  readonly inlineIgnoreComment: string
  readonly exemptionConfig: string
}

export const LINTER_METADATA: Readonly<Record<LinterKind, LinterMetadata>> = {
  biome: {
    ignoreDirective: "blind `biome-ignore`",
    inlineIgnoreComment: "`// biome-ignore`",
    exemptionConfig: "`biome.json` `overrides` + `splint.config.ts`",
  },
  oxlint: {
    ignoreDirective: "blind `oxlint-disable`",
    inlineIgnoreComment: "`// oxlint-disable-next-line`",
    exemptionConfig: "`.oxlintrc.json` `overrides` + `splint.config.ts`",
  },
}

const NEUTRAL_LINTER_METADATA: LinterMetadata = {
  ignoreDirective: "blind inline linter-ignore comments",
  inlineIgnoreComment: "inline linter-ignore comments",
  exemptionConfig: "linter config `overrides` + `splint.config.ts`",
}

export const resolveLinterMetadata = (linters: ReadonlyArray<LinterKind>): LinterMetadata => {
  const soleLinter = linters.length === 1 ? linters[0] : undefined
  return soleLinter !== undefined ? LINTER_METADATA[soleLinter] : NEUTRAL_LINTER_METADATA
}

export class LintDiagnostic extends Schema.Class<LintDiagnostic, { readonly brand: unique symbol }>(
  "splint/domain/LintDiagnostic",
)({
  filePath: Schema.String,
  absolutePath: Schema.String,
  line: Schema.Int,
  column: Schema.Int,
  endLine: Schema.Int,
  endColumn: Schema.Int,
  ruleId: Schema.String,
  category: Schema.String,
  severity: Schema.String,
  message: Schema.String,
  sourceLine: Schema.NullOr(Schema.String),
  linter: LinterKind,
  help: Schema.NullOr(Schema.String),
}) {}

export class SymbolRef extends Schema.Class<SymbolRef, { readonly brand: unique symbol }>(
  "splint/domain/SymbolRef",
)({
  id: Schema.String,
  name: Schema.String,
  qualifiedName: Schema.String,
  kind: Schema.String,
  filePath: Schema.String,
  startLine: Schema.Int,
  endLine: Schema.Int,
  signature: Schema.NullOr(Schema.String),
  isExported: Schema.optional(Schema.Boolean),
  memberName: Schema.optional(Schema.NullOr(Schema.String)),
}) {}

export const EdgeConfidence = Schema.Literals(["exact", "inferred", "heuristic"])
export type EdgeConfidence = (typeof EdgeConfidence)["Type"]

export class CallerEdge extends Schema.Class<CallerEdge, { readonly brand: unique symbol }>(
  "splint/domain/CallerEdge",
)({
  symbolName: Schema.String,
  kind: Schema.String,
  filePath: Schema.String,
  startLine: Schema.Int,
  callLines: Schema.Array(Schema.Int),
  relationships: Schema.Array(Schema.String),
  snippet: Schema.optional(Schema.NullOr(Schema.String)),
  confidence: Schema.optional(EdgeConfidence),
}) {}

export class TransitiveCallerEdge extends Schema.Class<
  TransitiveCallerEdge,
  { readonly brand: unique symbol }
>("splint/domain/TransitiveCallerEdge")({
  symbolName: Schema.String,
  kind: Schema.String,
  filePath: Schema.String,
  startLine: Schema.Int,
  viaSymbol: Schema.String,
  relationships: Schema.Array(Schema.String),
}) {}

export class UnlinkedReference extends Schema.Class<
  UnlinkedReference,
  { readonly brand: unique symbol }
>("splint/domain/UnlinkedReference")({
  referenceName: Schema.String,
  referenceKind: Schema.String,
  filePath: Schema.String,
  line: Schema.Int,
}) {}

export class RationaleNote extends Schema.Class<RationaleNote, { readonly brand: unique symbol }>(
  "splint/domain/RationaleNote",
)({
  kind: Schema.Literals(["rationale", "doc-ref"]),
  tag: Schema.String,
  text: Schema.String,
  line: Schema.Int,
  scope: Schema.Literals(["symbol", "file"]),
}) {}

export class ImportCycle extends Schema.Class<ImportCycle, { readonly brand: unique symbol }>(
  "splint/domain/ImportCycle",
)({
  files: Schema.Array(Schema.String),
}) {}

export class FileImporterEdge extends Schema.Class<
  FileImporterEdge,
  { readonly brand: unique symbol }
>("splint/domain/FileImporterEdge")({
  filePath: Schema.String,
  importLine: Schema.NullOr(Schema.Int),
  importStatement: Schema.NullOr(Schema.String),
  snippet: Schema.optional(Schema.NullOr(Schema.String)),
}) {}

export class FileImportersEvidence extends Schema.Class<
  FileImportersEvidence,
  { readonly brand: unique symbol }
>("splint/domain/FileImportersEvidence")({
  importers: Schema.Array(FileImporterEdge),
  totalProd: Schema.Int,
  totalTest: Schema.Int,
}) {}

export class CalleeEdge extends Schema.Class<CalleeEdge, { readonly brand: unique symbol }>(
  "splint/domain/CalleeEdge",
)({
  symbolName: Schema.String,
  kind: Schema.String,
  filePath: Schema.String,
  startLine: Schema.Int,
  callLines: Schema.Array(Schema.Int),
  relationships: Schema.Array(Schema.String),
  signature: Schema.NullOr(Schema.String),
  docstring: Schema.optional(Schema.NullOr(Schema.String)),
}) {}

export const SchemaProximity = Schema.Literals([
  "caller-type",
  "same-file",
  "imported",
  "sibling",
  "repo",
])
export type SchemaProximity = (typeof SchemaProximity)["Type"]

export const DEFAULT_NEARBY_TYPE_SCOPES: ReadonlyArray<SchemaProximity> = [
  "caller-type",
  "same-file",
  "imported",
]

export const formatSymbolDisplayName = (symbol: SymbolRef | null): string => {
  if (symbol === null) {
    return "<module>"
  }
  if (
    symbol.memberName !== undefined &&
    symbol.memberName !== null &&
    symbol.memberName.length > 0
  ) {
    return `${symbol.name}.${symbol.memberName}`
  }
  return symbol.name
}

export const packetGroupKey = (
  filePath: string,
  symbol: SymbolRef | null,
  fallbackLine: number,
): string => `${filePath}::${formatSymbolDisplayName(symbol)}::${symbol?.startLine ?? fallbackLine}`

export class SchemaCandidate extends Schema.Class<
  SchemaCandidate,
  { readonly brand: unique symbol }
>("splint/domain/SchemaCandidate")({
  name: Schema.String,
  kind: Schema.String,
  filePath: Schema.String,
  startLine: Schema.Int,
  signature: Schema.NullOr(Schema.String),
  proximity: SchemaProximity,
}) {}

export class ResolvedSymbolEvidence extends Schema.Class<
  ResolvedSymbolEvidence,
  { readonly brand: unique symbol }
>("splint/domain/ResolvedSymbolEvidence")({
  refKey: Schema.String,
  filePath: Schema.String,
  symbolName: Schema.String,
  kind: Schema.String,
  startLine: Schema.Int,
  endLine: Schema.Int,
  signature: Schema.NullOr(Schema.String),
  docstring: Schema.NullOr(Schema.String),
  source: Schema.NullOr(Schema.String),
}) {}

export class ExportedSymbolSummary extends Schema.Class<
  ExportedSymbolSummary,
  { readonly brand: unique symbol }
>("splint/domain/ExportedSymbolSummary")({
  name: Schema.String,
  kind: Schema.String,
  startLine: Schema.Int,
  signature: Schema.NullOr(Schema.String),
}) {}

export class ResolvedModuleExportsEvidence extends Schema.Class<
  ResolvedModuleExportsEvidence,
  { readonly brand: unique symbol }
>("splint/domain/ResolvedModuleExportsEvidence")({
  refKey: Schema.String,
  filePath: Schema.String,
  exports: Schema.Array(ExportedSymbolSummary),
}) {}

export class ExampleImporterMatch extends Schema.Class<
  ExampleImporterMatch,
  { readonly brand: unique symbol }
>("splint/domain/ExampleImporterMatch")({
  filePath: Schema.String,
  importLine: Schema.Int,
  importStatement: Schema.String,
  snippet: Schema.NullOr(Schema.String),
}) {}

export class ResolvedExampleImportersEvidence extends Schema.Class<
  ResolvedExampleImportersEvidence,
  { readonly brand: unique symbol }
>("splint/domain/ResolvedExampleImportersEvidence")({
  refKey: Schema.String,
  specifier: Schema.String,
  examples: Schema.Array(ExampleImporterMatch),
}) {}

export class UnresolvedEvidenceRef extends Schema.Class<
  UnresolvedEvidenceRef,
  { readonly brand: unique symbol }
>("splint/domain/UnresolvedEvidenceRef")({
  refKey: Schema.String,
  kind: Schema.Literals(["symbol", "moduleExports"]),
  reason: Schema.String,
}) {}

export class SharedEvidence extends Schema.Class<SharedEvidence, { readonly brand: unique symbol }>(
  "splint/domain/SharedEvidence",
)({
  symbols: Schema.Array(ResolvedSymbolEvidence),
  moduleExports: Schema.Array(ResolvedModuleExportsEvidence),
  exampleImporters: Schema.Array(ResolvedExampleImportersEvidence),
  unresolvedReferences: Schema.Array(UnresolvedEvidenceRef),
}) {}

export class SymbolContext extends Schema.Class<SymbolContext, { readonly brand: unique symbol }>(
  "splint/domain/SymbolContext",
)({
  enclosingSymbol: Schema.NullOr(SymbolRef),
  callers: Schema.Array(CallerEdge),
  totalProdCallers: Schema.optional(Schema.Int),
  totalCrossFileCallers: Schema.optional(Schema.Int),
  totalSameFileCallers: Schema.optional(Schema.Int),
  totalTestCallers: Schema.optional(Schema.Int),
  callees: Schema.Array(CalleeEdge),
  nearbyTypes: Schema.Array(SchemaCandidate),
  transitiveCallers: Schema.optional(Schema.Array(TransitiveCallerEdge)),
  totalTransitiveProdCallers: Schema.optional(Schema.Int),
  unlinkedCallSites: Schema.optional(Schema.Array(UnlinkedReference)),
  totalUnlinkedCallSites: Schema.optional(Schema.Int),
  rationaleNotes: Schema.optional(Schema.Array(RationaleNote)),
  importCycles: Schema.optional(Schema.Array(ImportCycle)),
  fileImporters: Schema.optional(FileImportersEvidence),
}) {}

export class RuleGuideEntry extends Schema.Class<RuleGuideEntry, { readonly brand: unique symbol }>(
  "splint/domain/RuleGuideEntry",
)({
  ruleId: Schema.String,
  title: Schema.String,
  intent: Schema.String,
  avoid: Schema.NullOr(Schema.String),
  preferred: Schema.NullOr(Schema.String),
  weight: Schema.Finite,
}) {}

export class HydratedDiagnostic extends Schema.Class<
  HydratedDiagnostic,
  { readonly brand: unique symbol }
>("splint/domain/HydratedDiagnostic")({
  diagnostic: LintDiagnostic,
  handlerId: Schema.String,
  matchedHandler: Schema.Boolean,
  ruleWeight: Schema.Finite,
  context: SymbolContext,
  referenceKeys: Schema.Array(Schema.String),
  sourceSnippet: Schema.NullOr(Schema.String),
  remediationHint: Schema.NullOr(Schema.String),
  checklist: Schema.Array(Schema.String),
}) {}

export class RankedSymbolPacket extends Schema.Class<
  RankedSymbolPacket,
  { readonly brand: unique symbol }
>("splint/domain/RankedSymbolPacket")({
  rank: Schema.Int,
  filePath: Schema.String,
  symbolName: Schema.String,
  symbolKind: Schema.String,
  isExported: Schema.Boolean,
  startLine: Schema.Int,
  endLine: Schema.Int,
  signature: Schema.NullOr(Schema.String),
  violations: Schema.Int,
  weightedViolations: Schema.Finite,
  inboundCallerCount: Schema.Int,
  crossFileCallerCount: Schema.Int,
  sameFileCallerCount: Schema.Int,
  testCallerCount: Schema.Int,
  blastRadiusScore: Schema.Int,
  rules: Schema.Array(Schema.String),
  callers: Schema.Array(CallerEdge),
  testCallers: Schema.Array(CallerEdge),
  callees: Schema.Array(CalleeEdge),
  nearbyTypes: Schema.Array(SchemaCandidate),
  referenceKeys: Schema.Array(Schema.String),
  sourceSnippet: Schema.NullOr(Schema.String),
  checklist: Schema.Array(Schema.String),
  diagnostics: Schema.Array(HydratedDiagnostic),
  transitiveCallers: Schema.optional(Schema.Array(TransitiveCallerEdge)),
  transitiveCallerCount: Schema.optional(Schema.Int),
  unlinkedCallSites: Schema.optional(Schema.Array(UnlinkedReference)),
  unlinkedCallSiteCount: Schema.optional(Schema.Int),
  rationaleNotes: Schema.optional(Schema.Array(RationaleNote)),
  importCycles: Schema.optional(Schema.Array(ImportCycle)),
  fileImporters: Schema.optional(FileImportersEvidence),
}) {}

export class IndexSummary extends Schema.Class<IndexSummary, { readonly brand: unique symbol }>(
  "splint/domain/IndexSummary",
)({
  action: Schema.Literals([
    "already-fresh",
    "initialized",
    "synced",
    "reindexed",
    "skipped",
    "mock",
  ]),
  fileCount: Schema.Int,
  nodeCount: Schema.Int,
  edgeCount: Schema.Int,
}) {}

export class SplintReport extends Schema.Class<SplintReport, { readonly brand: unique symbol }>(
  "splint/domain/SplintReport",
)({
  targetDir: Schema.String,
  configSource: Schema.NullOr(Schema.String),
  linters: Schema.Array(LinterKind),
  indexSummary: IndexSummary,
  totalDiagnostics: Schema.Int,
  excludedDiagnostics: Schema.Int,
  diffFilteredDiagnostics: Schema.Int,
  skippedDiagnostics: Schema.Int,
  totalSymbols: Schema.Int,
  totalBlastRadius: Schema.Int,
  includeTestCallers: Schema.optional(Schema.Boolean),
  ruleGuide: Schema.Array(RuleGuideEntry),
  sharedEvidence: SharedEvidence,
  packets: Schema.Array(RankedSymbolPacket),
}) {}

export class DiagnosticLocation extends Schema.Class<
  DiagnosticLocation,
  { readonly brand: unique symbol }
>("splint/domain/DiagnosticLocation")({
  filePath: Schema.String,
  line: Schema.Int,
}) {}

export class LinterError extends Schema.TaggedError<
  LinterError,
  { readonly brand: unique symbol }
>()("LinterError", {
  linter: Schema.Literals(["biome", "oxlint", "auto"]),
  message: Schema.String,
  exitCode: Schema.NullOr(Schema.Int),
  stderr: Schema.String,
}) {}

export class CodeGraphError extends Schema.TaggedError<
  CodeGraphError,
  { readonly brand: unique symbol }
>()("CodeGraphError", {
  message: Schema.String,
  command: Schema.String,
  stderr: Schema.String,
}) {}

export class ConfigError extends Schema.TaggedError<
  ConfigError,
  { readonly brand: unique symbol }
>()("ConfigError", {
  message: Schema.String,
  configPath: Schema.String,
}) {}

export class GitDiffError extends Schema.TaggedError<
  GitDiffError,
  { readonly brand: unique symbol }
>()("GitDiffError", {
  message: Schema.String,
  stderr: Schema.String,
}) {}

export class ProcessExecutionError extends Schema.TaggedError<
  ProcessExecutionError,
  { readonly brand: unique symbol }
>()("ProcessExecutionError", {
  message: Schema.String,
  command: Schema.String,
  cause: Schema.Defect(),
}) {}

export const locationKey = (filePath: string, line: number): string => `${filePath}:${line}`
export const symbolRefKey = (filePath: string, symbolName: string): string =>
  `symbol:${filePath.replaceAll("\\", "/")}::${symbolName}`
export const moduleExportsRefKey = (filePath: string): string =>
  `exports:${filePath.replaceAll("\\", "/")}`
export const exampleImportersRefKey = (specifier: string): string => `importers:${specifier}`
