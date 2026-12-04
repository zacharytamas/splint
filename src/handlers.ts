import { createHash } from "node:crypto"
import { Array as Arr, Effect, Predicate, Schema } from "effect"
import { ConfigError, LinterKind, type SchemaProximity } from "./domain.js"

export interface DiagnosticInput {
  readonly filePath: string
  readonly absolutePath: string
  readonly line: number
  readonly column: number
  readonly endLine: number
  readonly endColumn: number
  readonly category: string
  readonly severity: string
  readonly message: string
  readonly sourceLine: string | null
  readonly linter: LinterKind
  readonly help: string | null
  readonly activeLinters?: ReadonlyArray<LinterKind> | undefined
}

export type EvidenceRequest =
  | { readonly _tag: "EnclosingSymbol" }
  | {
      readonly _tag: "Callers"
      readonly includeTests?: boolean | undefined
      readonly includeSnippets?: boolean | undefined
      readonly limit?: number | undefined
    }
  | {
      readonly _tag: "Callees"
      readonly includeSignatures?: boolean | undefined
      readonly limit?: number | undefined
    }
  | {
      readonly _tag: "NearbyTypes"
      readonly scopes?: ReadonlyArray<SchemaProximity> | undefined
      readonly limit?: number | undefined
    }
  | {
      readonly _tag: "Symbol"
      readonly filePath: string
      readonly symbolName: string
    }
  | {
      readonly _tag: "ModuleExports"
      readonly filePath: string
    }
  | {
      readonly _tag: "ExampleImporters"
      readonly specifier: string
      readonly limit?: number | undefined
    }

export const evidence = {
  enclosingSymbol: (): EvidenceRequest => ({ _tag: "EnclosingSymbol" }),
  callers: (options?: {
    readonly includeTests?: boolean | undefined
    readonly includeSnippets?: boolean | undefined
    readonly limit?: number | undefined
  }): EvidenceRequest => ({
    _tag: "Callers",
    includeTests: options?.includeTests,
    includeSnippets: options?.includeSnippets,
    limit: options?.limit,
  }),
  callees: (options?: {
    readonly includeSignatures?: boolean | undefined
    readonly limit?: number | undefined
  }): EvidenceRequest => ({
    _tag: "Callees",
    includeSignatures: options?.includeSignatures,
    limit: options?.limit,
  }),
  nearbyTypes: (options?: {
    readonly scopes?: ReadonlyArray<SchemaProximity> | undefined
    readonly limit?: number | undefined
  }): EvidenceRequest => ({
    _tag: "NearbyTypes",
    scopes: options?.scopes,
    limit: options?.limit,
  }),
  symbol: (filePath: string, symbolName: string): EvidenceRequest => ({
    _tag: "Symbol",
    filePath: filePath.replaceAll("\\", "/"),
    symbolName,
  }),
  moduleExports: (filePath: string): EvidenceRequest => ({
    _tag: "ModuleExports",
    filePath: filePath.replaceAll("\\", "/"),
  }),
  exampleImporters: (
    specifier: string,
    options?: { readonly limit?: number | undefined },
  ): EvidenceRequest => ({
    _tag: "ExampleImporters",
    specifier,
    limit: options?.limit,
  }),
} as const

export interface HydrationPlan {
  readonly title?: string | undefined
  readonly intent?: string | undefined
  readonly avoid?: string | undefined
  readonly preferred?: string | undefined
  readonly remediationHint?: string | undefined
  readonly weight?: number | undefined
  readonly evidence?: ReadonlyArray<EvidenceRequest> | undefined
  readonly checklist?: ReadonlyArray<string> | undefined
}

export type SingleDiagnosticMatcher =
  | string
  | {
      readonly linter?: LinterKind | ReadonlyArray<LinterKind> | undefined
      readonly category?: string | ReadonlyArray<string> | undefined
      readonly message?: string | RegExp | undefined
    }
  | ((diagnostic: DiagnosticInput) => boolean)

export type DiagnosticMatcher = SingleDiagnosticMatcher | ReadonlyArray<SingleDiagnosticMatcher>

export interface DiagnosticHandler {
  readonly id: string
  readonly match: DiagnosticMatcher
  readonly include?: ReadonlyArray<string> | undefined
  readonly exclude?: ReadonlyArray<string> | undefined
  readonly weight?: number | undefined
  readonly plan: (diagnostic: DiagnosticInput) => HydrationPlan | null
}

export interface SplintPreset {
  readonly name: string
  readonly handlers: ReadonlyArray<DiagnosticHandler>
}

export type SplintLinterEntry =
  | LinterKind
  | {
      readonly name: LinterKind
      readonly configPath?: string | undefined
      readonly typeAware?: boolean | undefined
    }

export interface SplintConfig {
  readonly linters?: ReadonlyArray<SplintLinterEntry> | undefined
  readonly presets?: ReadonlyArray<SplintPreset> | undefined
  readonly handlers?: ReadonlyArray<DiagnosticHandler> | undefined
  readonly exclude?: ReadonlyArray<string> | undefined
}

export const defineConfig = (config: SplintConfig): SplintConfig => config

export const defineHandler = (handler: DiagnosticHandler): DiagnosticHandler => handler

const isLinterKind = Schema.is(LinterKind)

const isMatcherList = (value: DiagnosticMatcher): value is ReadonlyArray<SingleDiagnosticMatcher> =>
  Array.isArray(value)

const isNonEmptyStringArray = (value: unknown): value is ReadonlyArray<string> =>
  Array.isArray(value) &&
  value.length > 0 &&
  value.every((entry) => Predicate.isString(entry) && entry.trim().length > 0)

const isValidSingleMatcher = (value: unknown): value is SingleDiagnosticMatcher => {
  if (Predicate.isString(value)) {
    return value.trim().length > 0
  }
  if (Predicate.isFunction(value)) {
    return true
  }
  if (!Predicate.isObject(value) || Array.isArray(value)) {
    return false
  }
  const hasLinter = Predicate.hasProperty(value, "linter") && value.linter !== undefined
  const hasCategory = Predicate.hasProperty(value, "category") && value.category !== undefined
  const hasMessage = Predicate.hasProperty(value, "message") && value.message !== undefined
  if (!hasLinter && !hasCategory && !hasMessage) {
    return false
  }
  if (hasLinter) {
    const validLinter =
      isLinterKind(value.linter) ||
      (Array.isArray(value.linter) && value.linter.length > 0 && value.linter.every(isLinterKind))
    if (!validLinter) {
      return false
    }
  }
  if (hasCategory) {
    const validCategory =
      (Predicate.isString(value.category) && value.category.trim().length > 0) ||
      isNonEmptyStringArray(value.category)
    if (!validCategory) {
      return false
    }
  }
  if (hasMessage && !Predicate.isString(value.message) && !(value.message instanceof RegExp)) {
    return false
  }
  return true
}

export const isValidMatcher = (value: unknown): value is DiagnosticMatcher => {
  if (Array.isArray(value)) {
    return value.length > 0 && value.every(isValidSingleMatcher)
  }
  return isValidSingleMatcher(value)
}

export const normalizePath = (input: string): string =>
  input.replaceAll("\\", "/").replace(/^\.\//, "")

const escapeRegexChar = (char: string): string => char.replace(/[.+^${}()|[\]\\]/g, "\\$&")

const globToRegExp = (pattern: string): RegExp => {
  const normalized = normalizePath(pattern)
  let regex = "^"
  let i = 0
  while (i < normalized.length) {
    const ch = normalized[i]
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        if (normalized[i + 2] === "/") {
          regex += "(?:.*/)?"
          i += 3
        } else {
          regex += ".*"
          i += 2
        }
      } else {
        regex += "[^/]*"
        i += 1
      }
    } else if (ch === "?") {
      regex += "[^/]"
      i += 1
    } else if (ch !== undefined) {
      regex += escapeRegexChar(ch)
      i += 1
    }
  }
  regex += "$"
  return new RegExp(regex)
}

export const matchesPathPattern = (filePath: string, pattern: string): boolean => {
  const normalizedFile = normalizePath(filePath)
  const normalizedPattern = normalizePath(pattern.trim())
  if (normalizedPattern.length === 0) {
    return false
  }
  if (normalizedPattern.includes("*") || normalizedPattern.includes("?")) {
    return globToRegExp(normalizedPattern).test(normalizedFile)
  }
  if (normalizedPattern.endsWith("/")) {
    return (
      normalizedFile.startsWith(normalizedPattern) ||
      normalizedFile.includes(`/${normalizedPattern}`)
    )
  }
  return (
    normalizedFile === normalizedPattern ||
    normalizedFile.startsWith(`${normalizedPattern}/`) ||
    normalizedFile.includes(normalizedPattern)
  )
}

export const matchesCategoryPattern = (category: string, pattern: string): boolean => {
  const normalizedCat = category.toLowerCase()
  const normalizedPattern = pattern.trim().toLowerCase()
  if (normalizedPattern.includes("*")) {
    return globToRegExp(normalizedPattern).test(normalizedCat)
  }
  return normalizedCat === normalizedPattern || normalizedCat.endsWith(`/${normalizedPattern}`)
}

export const deriveFallbackRuleId = (
  category: string,
  message: string,
  linter: LinterKind = "biome",
): string => {
  if (category === "plugin") {
    const words = message
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim()
      .split(/\s+/)
      .filter((w) => w.length > 0)
      .slice(0, 4)
      .join("-")
    const hash = createHash("sha256").update(message).digest("hex").slice(0, 6)
    return words.length > 0 ? `plugin/${words}-${hash}` : `plugin/${hash}`
  }
  return category.length > 0 ? category : `${linter}/diagnostic`
}

const matchesSingleMatcher = (
  diagnostic: DiagnosticInput,
  matcher: SingleDiagnosticMatcher,
): boolean => {
  if (Predicate.isFunction(matcher)) {
    return matcher(diagnostic)
  }
  if (Predicate.isString(matcher)) {
    return matchesCategoryPattern(diagnostic.category, matcher)
  }

  let matchedAnyClause = false
  if (matcher.linter !== undefined) {
    matchedAnyClause = true
    if (!Arr.ensure(matcher.linter).includes(diagnostic.linter)) {
      return false
    }
  }
  if (matcher.category !== undefined) {
    matchedAnyClause = true
    if (
      !Arr.ensure(matcher.category).some((pat) => matchesCategoryPattern(diagnostic.category, pat))
    ) {
      return false
    }
  }
  if (matcher.message !== undefined) {
    matchedAnyClause = true
    const messageMatch =
      matcher.message instanceof RegExp
        ? matcher.message.test(diagnostic.message)
        : diagnostic.message.includes(matcher.message)
    if (!messageMatch) {
      return false
    }
  }
  return matchedAnyClause
}

export const matchesDiagnostic = (
  diagnostic: DiagnosticInput,
  handler: DiagnosticHandler,
): boolean => {
  if (
    handler.include !== undefined &&
    handler.include.length > 0 &&
    !handler.include.some((pat) => matchesPathPattern(diagnostic.filePath, pat))
  ) {
    return false
  }
  if (handler.exclude?.some((pat) => matchesPathPattern(diagnostic.filePath, pat))) {
    return false
  }

  const matcher = handler.match
  if (isMatcherList(matcher)) {
    return matcher.some((entry) => matchesSingleMatcher(diagnostic, entry))
  }
  return matchesSingleMatcher(diagnostic, matcher)
}

export interface MatchedPlan {
  readonly handlerId: string
  readonly weight: number
  readonly plan: HydrationPlan
}

export const resolveHandlers = (config: SplintConfig): ReadonlyArray<DiagnosticHandler> => {
  const userHandlers = config.handlers ?? []
  const presetHandlers = (config.presets ?? []).flatMap((preset) => preset.handlers)
  return [...userHandlers, ...presetHandlers]
}

export const planDiagnostic = (
  diagnostic: DiagnosticInput,
  handlers: ReadonlyArray<DiagnosticHandler>,
): MatchedPlan | "skip" => {
  for (const handler of handlers) {
    if (!matchesDiagnostic(diagnostic, handler)) {
      continue
    }
    const plan = handler.plan(diagnostic)
    if (plan === null) {
      return "skip"
    }
    return {
      handlerId: handler.id,
      weight: plan.weight ?? handler.weight ?? 1,
      plan,
    }
  }

  return {
    handlerId: deriveFallbackRuleId(diagnostic.category, diagnostic.message, diagnostic.linter),
    weight: 1,
    plan: {
      remediationHint: diagnostic.help ?? undefined,
      evidence: [evidence.enclosingSymbol()],
    },
  }
}

export const planDiagnosticEffect = (
  diagnostic: DiagnosticInput,
  handlers: ReadonlyArray<DiagnosticHandler>,
  configPath: string | null,
): Effect.Effect<MatchedPlan | "skip", ConfigError> =>
  Effect.gen(function* () {
    for (const handler of handlers) {
      const matched = yield* Effect.try({
        try: () => matchesDiagnostic(diagnostic, handler),
        catch: (cause) =>
          new ConfigError({
            message: `Handler "${handler.id}" match() threw on ${diagnostic.filePath}:${diagnostic.line}: ${cause instanceof Error ? cause.message : String(cause)}`,
            configPath: configPath ?? "<inline-config>",
          }),
      })
      if (!matched) {
        continue
      }
      const plan = yield* Effect.try({
        try: () => handler.plan(diagnostic),
        catch: (cause) =>
          new ConfigError({
            message: `Handler "${handler.id}" plan() threw on ${diagnostic.filePath}:${diagnostic.line}: ${cause instanceof Error ? cause.message : String(cause)}`,
            configPath: configPath ?? "<inline-config>",
          }),
      })
      if (plan === null) {
        return "skip"
      }
      return {
        handlerId: handler.id,
        weight: plan.weight ?? handler.weight ?? 1,
        plan,
      }
    }

    return {
      handlerId: deriveFallbackRuleId(diagnostic.category, diagnostic.message, diagnostic.linter),
      weight: 1,
      plan: {
        remediationHint: diagnostic.help ?? undefined,
        evidence: [evidence.enclosingSymbol()],
      },
    }
  })
