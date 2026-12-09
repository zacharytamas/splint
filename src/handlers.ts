import { createHash } from "node:crypto"
import { Array as Arr, Effect, Predicate, Schema } from "effect"
import { ConfigError, LinterKind, type SchemaProximity } from "./domain.js"

/**
 * Normalized linter diagnostic passed into handler `match` predicates and `plan(diagnostic)` callbacks.
 */
export interface DiagnosticInput {
  /** Repository-relative POSIX path to the file containing the diagnostic. */
  readonly filePath: string
  /** Absolute filesystem path to the file containing the diagnostic. */
  readonly absolutePath: string
  /** 1-based starting line number of the diagnostic. */
  readonly line: number
  /** 1-based starting column number of the diagnostic. */
  readonly column: number
  /** 1-based ending line number of the diagnostic. */
  readonly endLine: number
  /** 1-based ending column number of the diagnostic. */
  readonly endColumn: number
  /**
   * Normalized linter rule category:
   * - Biome built-ins: `"lint/suspicious/noExplicitAny"`, `"lint/style/noNonNullAssertion"`, etc.
   * - Biome GritQL plugins: `"plugin"` (pair with `message` to match specific rules).
   * - Oxlint rules: `"typescript/no-explicit-any"`, `"eslint/no-restricted-imports"`, `"anti-slop/no-unknown-returns"`, etc.
   */
  readonly category: string
  /** Raw linter severity (`"error"`, `"warning"`, `"fatal"`, etc.). */
  readonly severity: string
  /** Diagnostic message emitted by the linter. */
  readonly message: string
  /** Trimmed source line at `line`, or `null` if the file could not be read. */
  readonly sourceLine: string | null
  /** Linter that produced this diagnostic (`"biome"` or `"oxlint"`). */
  readonly linter: LinterKind
  /** Optional linter help/note text (populated by Oxlint when available). */
  readonly help: string | null
  /** All linters active for the current run (useful for linter-neutral guidance via `resolveLinterMetadata`). */
  readonly activeLinters?: ReadonlyArray<LinterKind> | undefined
}

/**
 * Declarative CodeGraph evidence request returned from a handler's `plan(...).evidence` array.
 * Construct values with the {@link evidence} builder helpers.
 */
export type EvidenceRequest =
  | { readonly _tag: "EnclosingSymbol" }
  | {
      readonly _tag: "Callers"
      readonly includeTests?: boolean | undefined
      readonly includeSnippets?: boolean | undefined
      readonly includeTransitive?: boolean | undefined
      readonly limit?: number | undefined
    }
  | {
      readonly _tag: "Callees"
      readonly includeSignatures?: boolean | undefined
      readonly includeDocstrings?: boolean | undefined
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
  | { readonly _tag: "ImportCycles"; readonly limit?: number | undefined }
  | {
      readonly _tag: "FileImporters"
      readonly includeTests?: boolean | undefined
      readonly includeSnippets?: boolean | undefined
      readonly limit?: number | undefined
    }

/**
 * Declarative builders for CodeGraph evidence attached to repair packets.
 *
 * All requests across a run are batched and deduplicated into a single CodeGraph worker invocation.
 *
 * @example
 * ```ts
 * evidence: [
 *   evidence.enclosingSymbol(),
 *   evidence.callers({ includeTests: false, includeSnippets: true }),
 *   evidence.symbol("src/untrusted.ts", "describeCause"),
 * ]
 * ```
 */
export const evidence = {
  /**
   * Include the enclosing function, method, or class name, signature, visibility, and numbered source snippet.
   */
  enclosingSymbol: (): EvidenceRequest => ({ _tag: "EnclosingSymbol" }),
  /**
   * Fetch 1-hop inbound callers of the enclosing symbol.
   *
   * @param options.includeTests Include test-file callers in blast-radius scoring (default `false`; test callers are still summarized compactly).
   * @param options.includeSnippets Attach round-robin call-site code snippets distributed across caller files (default `true`).
   * @param options.includeTransitive Attach up to 5 production 2-hop transitive callers (default `true`; not scored).
   * @param options.limit Optional cap on how many caller entries to attach.
   */
  callers: (options?: {
    readonly includeTests?: boolean | undefined
    readonly includeSnippets?: boolean | undefined
    readonly includeTransitive?: boolean | undefined
    readonly limit?: number | undefined
  }): EvidenceRequest => ({
    _tag: "Callers",
    includeTests: options?.includeTests,
    includeSnippets: options?.includeSnippets,
    includeTransitive: options?.includeTransitive,
    limit: options?.limit,
  }),
  /**
   * Fetch 1-hop outbound callees and helper references invoked by the enclosing symbol
   * (or imported on the diagnostic's line when no enclosing symbol exists).
   *
   * @param options.includeSignatures Include callee type signatures when indexed (default `true`).
   * @param options.includeDocstrings Include concise callee docblocks (prioritizing `@deprecated` migration notes when present; default `false`).
   * @param options.limit Optional cap on how many callee entries to attach.
   */
  callees: (options?: {
    readonly includeSignatures?: boolean | undefined
    readonly includeDocstrings?: boolean | undefined
    readonly limit?: number | undefined
  }): EvidenceRequest => ({
    _tag: "Callees",
    includeSignatures: options?.includeSignatures,
    includeDocstrings: options?.includeDocstrings,
    limit: options?.limit,
  }),
  /**
   * Suggest candidate nearby domain types, interfaces, and runtime schemas.
   *
   * @param options.scopes Proximity scopes ordered by relevance (defaults to `["caller-type", "same-file", "imported"]`).
   * @param options.limit Maximum number of candidate types to attach.
   */
  nearbyTypes: (options?: {
    readonly scopes?: ReadonlyArray<SchemaProximity> | undefined
    readonly limit?: number | undefined
  }): EvidenceRequest => ({
    _tag: "NearbyTypes",
    scopes: options?.scopes,
    limit: options?.limit,
  }),
  /**
   * Attach a canonical target helper or domain type definition once in Shared Reference Evidence (deduplicated across packets).
   *
   * @param filePath Repository-relative path to the file defining the symbol (e.g. `"src/untrusted.ts"`).
   * @param symbolName Exported or top-level symbol name to resolve (e.g. `"describeCause"`).
   */
  symbol: (filePath: string, symbolName: string): EvidenceRequest => ({
    _tag: "Symbol",
    filePath: filePath.replaceAll("\\", "/"),
    symbolName,
  }),
  /**
   * Attach the exported API surface of an approved module once in Shared Reference Evidence (deduplicated across packets).
   *
   * @param filePath Repository-relative path to the module (e.g. `"src/platform/index.ts"`).
   */
  moduleExports: (filePath: string): EvidenceRequest => ({
    _tag: "ModuleExports",
    filePath: filePath.replaceAll("\\", "/"),
  }),
  /**
   * Attach live non-test in-repo usage examples already importing `specifier` (deduplicated across packets).
   *
   * @param specifier Module specifier or subpath alias to search for (e.g. `"#platform"` or `"./schemas.js"`).
   * @param options.limit Maximum number of importer examples to attach (default `2`).
   */
  exampleImporters: (
    specifier: string,
    options?: { readonly limit?: number | undefined },
  ): EvidenceRequest => ({
    _tag: "ExampleImporters",
    specifier,
    limit: options?.limit,
  }),
  /**
   * Attach circular import chains that include the diagnostic's file.
   *
   * @param options.limit Maximum number of cycles to attach, shortest first (default `3`).
   */
  importCycles: (options?: { readonly limit?: number | undefined }): EvidenceRequest => ({
    _tag: "ImportCycles",
    limit: options?.limit,
  }),
  /**
   * Attach files that import the diagnostic's file (works for file-level/barrel/cycle diagnostics where no enclosing function exists).
   *
   * @param options.includeTests Include test files in the returned importer list (default `false`; test importers are still summarized compactly).
   * @param options.includeSnippets Attach short code snippets around each import statement (default `false`).
   * @param options.limit Maximum number of production importers to attach (and up to `limit` test importers when `includeTests` is `true`; default `10`).
   */
  fileImporters: (options?: {
    readonly includeTests?: boolean | undefined
    readonly includeSnippets?: boolean | undefined
    readonly limit?: number | undefined
  }): EvidenceRequest => ({
    _tag: "FileImporters",
    includeTests: options?.includeTests,
    includeSnippets: options?.includeSnippets,
    limit: options?.limit,
  }),
} as const

/**
 * Repair plan instructions returned by a {@link DiagnosticHandler}'s `plan` callback.
 * Returning `null` from `plan` programmatically exempts the diagnostic from Splint output.
 */
export interface RepairPlan {
  /** Short rule heading displayed in the deduplicated Rule Guide section. */
  readonly title?: string | undefined
  /** Explains *why* this rule matters; required to emit a Rule Guide entry for the handler. */
  readonly intent?: string | undefined
  /** Anti-patterns or evasion tactics the agent must avoid when fixing this diagnostic. */
  readonly avoid?: string | undefined
  /** Preferred structural fix strategy to guide the agent's first edit. */
  readonly preferred?: string | undefined
  /** Concise per-diagnostic fix hint rendered inline beneath the diagnostic location. */
  readonly remediationHint?: string | undefined
  /** Optional severity weight override for blast-radius scoring (defaults to `handler.weight ?? 1`). */
  readonly weight?: number | undefined
  /** Declarative CodeGraph evidence to fetch for this diagnostic (defaults to `[evidence.enclosingSymbol()]`). */
  readonly evidence?: ReadonlyArray<EvidenceRequest> | undefined
  /** Custom ordered repair checklist steps appended to the symbol's repair packet. */
  readonly checklist?: ReadonlyArray<string> | undefined
}

/**
 * A single rule-matching clause:
 * - `string`: Exact category or trailing rule-name / glob match (case-insensitive), e.g. `"typescript/no-explicit-any"` or `"noExplicitAny"`.
 * - `object`: Conjunction of `linter`, `category`, and/or `message` substring/RegExp filters.
 * - `function`: Arbitrary predicate `(diagnostic) => boolean`.
 */
export type SingleDiagnosticMatcher =
  | string
  | {
      /** Restrict matching to specific linter(s) (`"biome"` and/or `"oxlint"`). */
      readonly linter?: LinterKind | ReadonlyArray<LinterKind> | undefined
      /** Category pattern(s) to match against `diagnostic.category`. */
      readonly category?: string | ReadonlyArray<string> | undefined
      /** Substring or RegExp tested against `diagnostic.message` (essential for Biome GritQL `"plugin"` diagnostics). */
      readonly message?: string | RegExp | undefined
    }
  | ((diagnostic: DiagnosticInput) => boolean)

/**
 * Matcher accepted by {@link DiagnosticHandler.match}. Passing an array matches if *any* entry matches (logical OR).
 */
export type DiagnosticMatcher = SingleDiagnosticMatcher | ReadonlyArray<SingleDiagnosticMatcher>

/**
 * Rule-specific repair handler evaluated in order (first match wins, user handlers before presets).
 */
export interface DiagnosticHandler {
  /** Unique identifier shown in leaderboards, Rule Guides, and `--rule` filtering (e.g. `"repo/platform-import"`). */
  readonly id: string
  /** Rule category, message, linter, or predicate matcher(s). */
  readonly match: DiagnosticMatcher
  /** Optional repository-relative path globs or prefixes; when set, only matching files invoke this handler. */
  readonly include?: ReadonlyArray<string> | undefined
  /** Optional repository-relative path globs or prefixes excluded from this handler. */
  readonly exclude?: ReadonlyArray<string> | undefined
  /** Default blast-radius severity weight for diagnostics matched by this handler (defaults to `1`). */
  readonly weight?: number | undefined
  /** Pure function returning a {@link RepairPlan}, or `null` to programmatically exempt the diagnostic. */
  readonly plan: (diagnostic: DiagnosticInput) => RepairPlan | null
}

/**
 * Named bundle of reusable {@link DiagnosticHandler} entries (see {@link presets}).
 */
export interface SplintPreset {
  /** Human-readable preset identifier (e.g. `"anti-slop"`). */
  readonly name: string
  /** Ordered handlers contributed by this preset. */
  readonly handlers: ReadonlyArray<DiagnosticHandler>
}

/**
 * Linter target entry accepted by {@link SplintConfig.linters}.
 */
export type SplintLinterEntry =
  | LinterKind
  | {
      /** Linter adapter name (`"biome"` or `"oxlint"`). */
      readonly name: LinterKind
      /** Optional path to a custom linter config file (resolved relative to `splint.config.*`). */
      readonly configPath?: string | undefined
      /** Pass `--type-aware` to Oxlint (requires `oxlint-tsgolint`). */
      readonly typeAware?: boolean | undefined
    }

/**
 * Top-level configuration exported as the default export from `splint.config.ts` (or `.mts`/`.mjs`/`.js`).
 */
export interface SplintConfig {
  /**
   * Explicitly pin which linter(s) Splint runs instead of auto-detecting `biome.json` / `.oxlintrc.json` / `oxlint.config.ts`.
   *
   * @example `["biome", { name: "oxlint", typeAware: true }]`
   */
  readonly linters?: ReadonlyArray<SplintLinterEntry> | undefined
  /**
   * Built-in or custom presets appended after your repo-specific `handlers`.
   *
   * @example `[presets.antiSlop()]`
   */
  readonly presets?: ReadonlyArray<SplintPreset> | undefined
  /**
   * Repo-specific rule handlers checked in order before `presets` (first match wins).
   */
  readonly handlers?: ReadonlyArray<DiagnosticHandler> | undefined
  /**
   * Repository-relative path globs or prefixes excluded from all Splint output.
   *
   * @example `["**\/scripts/**", "generated/"]`
   */
  readonly exclude?: ReadonlyArray<string> | undefined
}

/**
 * Type-safe helper for authoring `splint.config.ts`.
 *
 * @example
 * ```ts
 * import { defineConfig, evidence, presets } from "@zacharytamas/splint"
 *
 * export default defineConfig({
 *   presets: [presets.antiSlop()],
 *   handlers: [
 *     {
 *       id: "repo/describe-cause",
 *       match: { category: "plugin", message: /Use describeCause/ },
 *       weight: 2,
 *       plan: () => ({
 *         title: "Use centralized describeCause helper",
 *         intent: "Formatting arbitrary thrown values can throw again on null-prototype objects.",
 *         evidence: [evidence.symbol("src/untrusted.ts", "describeCause")],
 *       }),
 *     },
 *   ],
 * })
 * ```
 */
export const defineConfig = (config: SplintConfig): SplintConfig => config

/**
 * Type-safe helper for defining a reusable {@link DiagnosticHandler}.
 *
 * @example
 * ```ts
 * export const platformImportHandler = defineHandler({
 *   id: "repo/platform-import",
 *   match: { category: ["lint/style/noRestrictedImports", "eslint/no-restricted-imports"], message: /#platform/ },
 *   weight: 3,
 *   plan: () => ({
 *     title: "Route runtime imports through #platform",
 *     intent: "Platform adapters keep Node and Bun interchangeable.",
 *     evidence: [evidence.moduleExports("src/platform/index.ts")],
 *   }),
 * })
 * ```
 */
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
  readonly matched: boolean
  readonly weight: number
  readonly plan: RepairPlan
}

export interface IndexedHandler {
  readonly order: number
  readonly handler: DiagnosticHandler
}

export interface CompiledHandlerIndex {
  readonly handlers: ReadonlyArray<DiagnosticHandler>
  readonly byCategory: ReadonlyMap<string, ReadonlyArray<IndexedHandler>>
  readonly fallback: ReadonlyArray<IndexedHandler>
}

const isStaticCategoryPattern = (pattern: string): boolean =>
  !pattern.includes("*") && !pattern.includes("?") && pattern.trim().length > 0

const extractSingleMatcherCategories = (
  matcher: SingleDiagnosticMatcher,
): ReadonlyArray<string> | null => {
  if (Predicate.isFunction(matcher)) {
    return null
  }
  if (Predicate.isString(matcher)) {
    return isStaticCategoryPattern(matcher) ? [matcher.trim().toLowerCase()] : null
  }
  if (matcher.category === undefined) {
    return null
  }
  const patterns = Arr.ensure(matcher.category)
  const keys: Array<string> = []
  for (const pat of patterns) {
    if (!isStaticCategoryPattern(pat)) {
      return null
    }
    keys.push(pat.trim().toLowerCase())
  }
  return keys.length > 0 ? keys : null
}

const extractStaticCategories = (matcher: DiagnosticMatcher): ReadonlyArray<string> | null => {
  const entries = isMatcherList(matcher) ? matcher : [matcher]
  const keys = new Set<string>()
  for (const entry of entries) {
    const entryKeys = extractSingleMatcherCategories(entry)
    if (entryKeys === null) {
      return null
    }
    for (const key of entryKeys) {
      keys.add(key)
    }
  }
  return keys.size > 0 ? Array.from(keys) : null
}

/**
 * Indexes static category-based handlers by normalized rule suffix for O(1) lookup
 * while keeping glob, message-only, and predicate handlers in exact priority order.
 */
export const compileHandlerIndex = (
  handlers: ReadonlyArray<DiagnosticHandler>,
): CompiledHandlerIndex => {
  const byCategory = new Map<string, Array<IndexedHandler>>()
  const fallback: Array<IndexedHandler> = []

  for (let order = 0; order < handlers.length; order += 1) {
    const handler = handlers[order]
    if (handler === undefined) {
      continue
    }
    const indexed: IndexedHandler = { order, handler }
    const categories = extractStaticCategories(handler.match)
    if (categories === null) {
      fallback.push(indexed)
      continue
    }
    for (const category of categories) {
      const bucket = byCategory.get(category)
      if (bucket === undefined) {
        byCategory.set(category, [indexed])
      } else {
        bucket.push(indexed)
      }
    }
  }

  return {
    handlers,
    byCategory,
    fallback,
  }
}

const isCompiledHandlerIndex = (
  value: ReadonlyArray<DiagnosticHandler> | CompiledHandlerIndex,
): value is CompiledHandlerIndex => !Array.isArray(value)

const candidateHandlersFor = (
  diagnostic: DiagnosticInput,
  index: CompiledHandlerIndex,
): ReadonlyArray<DiagnosticHandler> => {
  const normalizedCat = diagnostic.category.toLowerCase()
  const buckets: Array<ReadonlyArray<IndexedHandler>> = []

  const exactBucket = index.byCategory.get(normalizedCat)
  if (exactBucket !== undefined) {
    buckets.push(exactBucket)
  }

  let slashIdx = normalizedCat.indexOf("/")
  while (slashIdx !== -1) {
    const suffix = normalizedCat.slice(slashIdx + 1)
    if (suffix.length > 0) {
      const suffixBucket = index.byCategory.get(suffix)
      if (suffixBucket !== undefined) {
        buckets.push(suffixBucket)
      }
    }
    slashIdx = normalizedCat.indexOf("/", slashIdx + 1)
  }

  if (index.fallback.length > 0) {
    buckets.push(index.fallback)
  }

  if (buckets.length === 0) {
    return []
  }
  if (buckets.length === 1) {
    const single = buckets[0]
    return single === undefined ? [] : single.map((entry) => entry.handler)
  }

  const merged: Array<IndexedHandler> = []
  for (const bucket of buckets) {
    for (const entry of bucket) {
      merged.push(entry)
    }
  }
  merged.sort((a, b) => a.order - b.order)

  const orderedHandlers: Array<DiagnosticHandler> = []
  let lastOrder = -1
  for (const entry of merged) {
    if (entry.order === lastOrder) {
      continue
    }
    lastOrder = entry.order
    orderedHandlers.push(entry.handler)
  }
  return orderedHandlers
}

export const resolveHandlers = (config: SplintConfig): ReadonlyArray<DiagnosticHandler> => {
  const userHandlers = config.handlers ?? []
  const presetHandlers = (config.presets ?? []).flatMap((preset) => preset.handlers)
  return [...userHandlers, ...presetHandlers]
}

export const planDiagnostic = (
  diagnostic: DiagnosticInput,
  handlers: ReadonlyArray<DiagnosticHandler> | CompiledHandlerIndex,
): MatchedPlan | "skip" => {
  const candidates = isCompiledHandlerIndex(handlers)
    ? candidateHandlersFor(diagnostic, handlers)
    : handlers
  for (const handler of candidates) {
    if (!matchesDiagnostic(diagnostic, handler)) {
      continue
    }
    const plan = handler.plan(diagnostic)
    if (plan === null) {
      return "skip"
    }
    return {
      handlerId: handler.id,
      matched: true,
      weight: plan.weight ?? handler.weight ?? 1,
      plan,
    }
  }

  return {
    handlerId: deriveFallbackRuleId(diagnostic.category, diagnostic.message, diagnostic.linter),
    matched: false,
    weight: 1,
    plan: {
      remediationHint: diagnostic.help ?? undefined,
      evidence: [evidence.enclosingSymbol()],
    },
  }
}

export const planDiagnosticEffect = (
  diagnostic: DiagnosticInput,
  handlers: ReadonlyArray<DiagnosticHandler> | CompiledHandlerIndex,
  configPath: string | null,
): Effect.Effect<MatchedPlan | "skip", ConfigError> =>
  Effect.gen(function* () {
    const candidates = isCompiledHandlerIndex(handlers)
      ? candidateHandlersFor(diagnostic, handlers)
      : handlers
    for (const handler of candidates) {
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
        matched: true,
        weight: plan.weight ?? handler.weight ?? 1,
        plan,
      }
    }

    return {
      handlerId: deriveFallbackRuleId(diagnostic.category, diagnostic.message, diagnostic.linter),
      matched: false,
      weight: 1,
      plan: {
        remediationHint: diagnostic.help ?? undefined,
        evidence: [evidence.enclosingSymbol()],
      },
    }
  })
