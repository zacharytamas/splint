import { Schema } from "effect"

export class AntiSlopDiagnostic extends Schema.Class<
  AntiSlopDiagnostic,
  { readonly brand: unique symbol }
>("slop-graph/domain/AntiSlopDiagnostic")({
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
}) {}

export class SymbolRef extends Schema.Class<SymbolRef, { readonly brand: unique symbol }>(
  "slop-graph/domain/SymbolRef",
)({
  id: Schema.String,
  name: Schema.String,
  qualifiedName: Schema.String,
  kind: Schema.String,
  filePath: Schema.String,
  startLine: Schema.Int,
  endLine: Schema.Int,
  signature: Schema.NullOr(Schema.String),
}) {}

export class CallerEdge extends Schema.Class<CallerEdge, { readonly brand: unique symbol }>(
  "slop-graph/domain/CallerEdge",
)({
  symbolName: Schema.String,
  kind: Schema.String,
  filePath: Schema.String,
  startLine: Schema.Int,
  callLines: Schema.Array(Schema.Int),
  relationships: Schema.Array(Schema.String),
}) {}

export class CalleeEdge extends Schema.Class<CalleeEdge, { readonly brand: unique symbol }>(
  "slop-graph/domain/CalleeEdge",
)({
  symbolName: Schema.String,
  kind: Schema.String,
  filePath: Schema.String,
  startLine: Schema.Int,
  callLines: Schema.Array(Schema.Int),
  relationships: Schema.Array(Schema.String),
}) {}

export const SchemaProximity = Schema.Literals(["same-file", "imported", "sibling", "repo"])
export type SchemaProximity = (typeof SchemaProximity)["Type"]

export class SchemaCandidate extends Schema.Class<
  SchemaCandidate,
  { readonly brand: unique symbol }
>("slop-graph/domain/SchemaCandidate")({
  name: Schema.String,
  kind: Schema.String,
  filePath: Schema.String,
  startLine: Schema.Int,
  signature: Schema.NullOr(Schema.String),
  proximity: SchemaProximity,
}) {}

export class SymbolContext extends Schema.Class<SymbolContext, { readonly brand: unique symbol }>(
  "slop-graph/domain/SymbolContext",
)({
  enclosingSymbol: Schema.NullOr(SymbolRef),
  callers: Schema.Array(CallerEdge),
  callees: Schema.Array(CalleeEdge),
  nearbySchemas: Schema.Array(SchemaCandidate),
}) {}

export class HydratedDiagnostic extends Schema.Class<
  HydratedDiagnostic,
  { readonly brand: unique symbol }
>("slop-graph/domain/HydratedDiagnostic")({
  diagnostic: AntiSlopDiagnostic,
  context: SymbolContext,
  sourceSnippet: Schema.NullOr(Schema.String),
  remediationHint: Schema.String,
}) {}

export class RankedSymbolPacket extends Schema.Class<
  RankedSymbolPacket,
  { readonly brand: unique symbol }
>("slop-graph/domain/RankedSymbolPacket")({
  rank: Schema.Int,
  filePath: Schema.String,
  symbolName: Schema.String,
  symbolKind: Schema.String,
  startLine: Schema.Int,
  endLine: Schema.Int,
  signature: Schema.NullOr(Schema.String),
  violations: Schema.Int,
  weightedViolations: Schema.Finite,
  inboundCallerCount: Schema.Int,
  testCallerCount: Schema.Int,
  blastRadiusScore: Schema.Int,
  rules: Schema.Array(Schema.String),
  callers: Schema.Array(CallerEdge),
  testCallers: Schema.Array(CallerEdge),
  callees: Schema.Array(CalleeEdge),
  nearbySchemas: Schema.Array(SchemaCandidate),
  sourceSnippet: Schema.NullOr(Schema.String),
  diagnostics: Schema.Array(HydratedDiagnostic),
}) {}

export class IndexSummary extends Schema.Class<IndexSummary, { readonly brand: unique symbol }>(
  "slop-graph/domain/IndexSummary",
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

export class SlopReport extends Schema.Class<SlopReport, { readonly brand: unique symbol }>(
  "slop-graph/domain/SlopReport",
)({
  targetDir: Schema.String,
  indexSummary: IndexSummary,
  totalDiagnostics: Schema.Int,
  excludedDiagnostics: Schema.Int,
  exemptedDiagnostics: Schema.Int,
  totalSymbols: Schema.Int,
  totalBlastRadius: Schema.Int,
  packets: Schema.Array(RankedSymbolPacket),
}) {}

export class DiagnosticLocation extends Schema.Class<
  DiagnosticLocation,
  { readonly brand: unique symbol }
>("slop-graph/domain/DiagnosticLocation")({
  filePath: Schema.String,
  line: Schema.Int,
}) {}

export class BiomeError extends Schema.TaggedError<BiomeError, { readonly brand: unique symbol }>()(
  "BiomeError",
  {
    message: Schema.String,
    exitCode: Schema.NullOr(Schema.Int),
    stderr: Schema.String,
  },
) {}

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

export class ProcessExecutionError extends Schema.TaggedError<
  ProcessExecutionError,
  { readonly brand: unique symbol }
>()("ProcessExecutionError", {
  message: Schema.String,
  command: Schema.String,
  cause: Schema.Defect(),
}) {}

export const locationKey = (filePath: string, line: number): string => `${filePath}:${line}`
