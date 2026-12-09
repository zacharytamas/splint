// Config authoring API

export {
  DEFAULT_CONFIG_LABEL,
  defaultSplintConfig,
  type LoadedSplintConfig,
  loadSplintConfig,
  normalizeLinterEntries,
  parseExcludePatterns,
  withDefaultPresets,
} from "./configLoader.js"
export {
  DoctorCheck,
  DoctorCheckStatus,
  type DoctorOptions,
  DoctorReport,
  formatDoctorReport,
  formatDoctorReportJson,
  runDoctor,
} from "./doctor.js"
export * from "./domain.js"
export * from "./handlers.js"
export {
  formatInitReport,
  formatInitReportJson,
  InitFileAction,
  InitFileResult,
  type InitOptions,
  InitPresetName,
  InitReport,
  PackageManagerKind,
  renderSplintConfigTemplate,
  runInit,
} from "./init.js"
export {
  OXLINT_ANTI_SLOP_PLUGIN_SPECIFIER,
  type OxlintBuiltinPlugin,
  type OxlintConfigPreset,
  oxlintConfigs,
} from "./oxlint/configs.js"
export { antiSlopPlugin } from "./oxlint/plugin.js"
export * from "./pipeline.js"
export { presets } from "./presets/antiSlop.js"
export * from "./scoring.js"
export {
  type BiomeCheckOptions,
  BiomeService,
  biomeAdapter,
  detectBiomeConfigPath,
  normalizeBiomeReport,
  parseBiomeReportJson,
} from "./services/BiomeService.js"
export {
  type BatchEnrichmentRequest,
  type BatchEnrichmentResult,
  type CodeGraphInspectResult,
  CodeGraphService,
  type ExampleImportersRefRequest,
  type LocationEnrichmentPlan,
  type MockCodeGraphFixture,
  MockCodeGraphLayer,
  type ModuleExportsRefRequest,
  type SymbolRefRequest,
} from "./services/CodeGraphService.js"
export {
  type GitDiffResult,
  GitDiffService,
  type LineRange,
  parseUnifiedDiffLines,
  rangeOverlaps,
} from "./services/GitDiffService.js"
export {
  findConfigUpwards,
  type LinterAdapter,
  type LinterTargetConfig,
  type ResolvedBinary,
  resolveRepoBinary,
  resolveRepoBinaryWithSource,
  runLinterAdapter,
} from "./services/LinterAdapter.js"
export {
  detectConfiguredLinters,
  detectJsonLinterFormat,
  LINTER_ADAPTERS,
  type LinterCheckOptions,
  type LinterCheckResult,
  type LinterInputFormat,
  type LinterParseResult,
  LinterService,
  parseLinterOption,
  resolveLinterTargets,
} from "./services/LinterService.js"
export {
  detectOxlintConfigPath,
  normalizeOxlintReport,
  normalizeOxlintRuleCode,
  type OxlintCheckOptions,
  OxlintService,
  oxlintAdapter,
  parseOxlintReportJson,
} from "./services/OxlintService.js"
export { ReportFormatter } from "./services/ReportFormatter.js"
