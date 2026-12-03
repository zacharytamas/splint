import { Effect, FileSystem, Path, Schema } from "effect"
import { type AntiSlopDiagnostic, ConfigError } from "./domain.js"

export const SLOPGRAPH_CONFIG_FILENAME = ".slopgraph.json"

export const SlopGraphExemptionSchema = Schema.Struct({
  file: Schema.NonEmptyString,
  rules: Schema.optional(Schema.Array(Schema.NonEmptyString)),
  reason: Schema.String,
})

export type SlopGraphExemption = (typeof SlopGraphExemptionSchema)["Type"]

export const SlopGraphConfigSchema = Schema.Struct({
  exclude: Schema.optional(Schema.Array(Schema.String)),
  exemptions: Schema.optional(Schema.Array(SlopGraphExemptionSchema)),
})

export type SlopGraphConfigInput = (typeof SlopGraphConfigSchema)["Type"]

export interface ResolvedSlopGraphConfig {
  readonly exclude: ReadonlyArray<string>
  readonly exemptions: ReadonlyArray<SlopGraphExemption>
}

export const emptySlopGraphConfig: ResolvedSlopGraphConfig = {
  exclude: [],
  exemptions: [],
}

const decodeConfigJson = Schema.decodeUnknownEffect(Schema.fromJsonString(SlopGraphConfigSchema))

const normalizePath = (input: string): string =>
  input.trim().replaceAll("\\", "/").replace(/^\.\//, "")

const REGEX_META_CHARS = /[.+^$()|[\]{}\\?]/

const globToRegExp = (normalizedPattern: string): RegExp => {
  let body = ""
  let idx = 0
  while (idx < normalizedPattern.length) {
    if (normalizedPattern.startsWith("**/", idx)) {
      body += "(?:.*/)?"
      idx += 3
      continue
    }
    if (normalizedPattern.startsWith("/**", idx) && idx + 3 === normalizedPattern.length) {
      body += "(?:/.*)?"
      idx += 3
      continue
    }
    if (normalizedPattern.startsWith("**", idx)) {
      body += ".*"
      idx += 2
      continue
    }
    const ch = normalizedPattern[idx] ?? ""
    if (ch === "*") {
      body += "[^/]*"
    } else if (REGEX_META_CHARS.test(ch)) {
      body += `\\${ch}`
    } else {
      body += ch
    }
    idx += 1
  }
  return normalizedPattern.includes("/") ? new RegExp(`^${body}$`) : new RegExp(`(?:^|/)${body}$`)
}

export const parseExcludePatterns = (rawValues: ReadonlyArray<string>): ReadonlyArray<string> => {
  const out: Array<string> = []
  for (const raw of rawValues) {
    for (const part of raw.split(",")) {
      const trimmed = part.trim()
      if (trimmed.length > 0) {
        out.push(trimmed)
      }
    }
  }
  return out
}

export const matchesExcludePattern = (filePath: string, rawPattern: string): boolean => {
  const normalizedPattern = normalizePath(rawPattern)
  if (normalizedPattern.length === 0) {
    return false
  }
  const normalizedFile = normalizePath(filePath)
  if (normalizedPattern.includes("*")) {
    return globToRegExp(normalizedPattern).test(normalizedFile)
  }
  return normalizedFile.includes(normalizedPattern)
}

const matchesExemptionFile = (filePath: string, rawFilePattern: string): boolean => {
  const normalizedPattern = normalizePath(rawFilePattern)
  if (normalizedPattern.length === 0) {
    return false
  }
  const normalizedFile = normalizePath(filePath)
  if (normalizedPattern.includes("*")) {
    return globToRegExp(normalizedPattern).test(normalizedFile)
  }
  if (normalizedFile === normalizedPattern) {
    return true
  }
  if (normalizedPattern.endsWith("/")) {
    return normalizedFile.startsWith(normalizedPattern)
  }
  return normalizedFile.startsWith(`${normalizedPattern}/`)
}

const matchesRuleSpec = (ruleId: string, ruleSpec: string): boolean => {
  const needle = ruleSpec.trim().toLowerCase()
  const lowerRule = ruleId.toLowerCase()
  return lowerRule === needle || lowerRule.endsWith(`/${needle}`)
}

export const matchesExemption = (
  diagnostic: AntiSlopDiagnostic,
  exemption: SlopGraphExemption,
): boolean => {
  if (!matchesExemptionFile(diagnostic.filePath, exemption.file)) {
    return false
  }
  if (exemption.rules === undefined) {
    return true
  }
  return exemption.rules.some((ruleSpec) => matchesRuleSpec(diagnostic.ruleId, ruleSpec))
}

export interface DiagnosticFilterResult {
  readonly kept: ReadonlyArray<AntiSlopDiagnostic>
  readonly excludedCount: number
  readonly exemptedCount: number
}

export const filterDiagnosticsByConfig = (
  diagnostics: ReadonlyArray<AntiSlopDiagnostic>,
  config: ResolvedSlopGraphConfig,
): DiagnosticFilterResult => {
  if (config.exclude.length === 0 && config.exemptions.length === 0) {
    return {
      kept: diagnostics,
      excludedCount: 0,
      exemptedCount: 0,
    }
  }

  const kept: Array<AntiSlopDiagnostic> = []
  let excludedCount = 0
  let exemptedCount = 0

  for (const diagnostic of diagnostics) {
    if (config.exclude.some((pattern) => matchesExcludePattern(diagnostic.filePath, pattern))) {
      excludedCount += 1
      continue
    }
    if (config.exemptions.some((exemption) => matchesExemption(diagnostic, exemption))) {
      exemptedCount += 1
      continue
    }
    kept.push(diagnostic)
  }

  return {
    kept,
    excludedCount,
    exemptedCount,
  }
}

export const loadSlopGraphConfig = Effect.fn("slop-graph.loadSlopGraphConfig")(function* (
  targetDir: string,
): Effect.fn.Return<ResolvedSlopGraphConfig, ConfigError, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const configPath = path.join(path.resolve(targetDir), SLOPGRAPH_CONFIG_FILENAME)

  const exists = yield* fs.exists(configPath).pipe(Effect.orElseSucceed(() => false))
  if (!exists) {
    return emptySlopGraphConfig
  }

  const rawText = yield* fs.readFileString(configPath).pipe(
    Effect.mapError(
      (err) =>
        new ConfigError({
          message: `Failed to read ${SLOPGRAPH_CONFIG_FILENAME}: ${err.message}`,
          configPath,
        }),
    ),
  )

  const decoded = yield* decodeConfigJson(rawText).pipe(
    Effect.mapError(
      (err) =>
        new ConfigError({
          message: `Invalid ${SLOPGRAPH_CONFIG_FILENAME}: ${err.message}`,
          configPath,
        }),
    ),
  )

  return {
    exclude: decoded.exclude ?? [],
    exemptions: decoded.exemptions ?? [],
  }
})
