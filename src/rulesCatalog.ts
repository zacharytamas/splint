export interface AntiSlopRuleMeta {
  readonly ruleId: string
  readonly severityWeight: number
  readonly title: string
  readonly intent: string
  readonly avoid: string
  readonly preferredPattern: string
  readonly remediationHint: string
}

const NATIVE_ANTI_SLOP_RULES: ReadonlyMap<string, AntiSlopRuleMeta> = new Map([
  [
    "lint/complexity/noBannedTypes",
    {
      ruleId: "biome/noBannedTypes",
      severityWeight: 1,
      title: "Reject vacuous or boxed wrapper types (`{}`, `Object`, `Function`, `String`)",
      intent:
        "Types like `{}`, `Object`, and `Function` accept almost any runtime value and hide the real contract expected by callers, turning compile-time checks into silent runtime surprises.",
      avoid:
        "Do not swap `{}` for `object` or `Record<string, unknown>`, and do not suppress the diagnostic with `biome-ignore`.",
      preferredPattern:
        "Declare a named domain interface, union, or schema-derived type with concrete fields and function signatures.",
      remediationHint:
        "Replace the banned wrapper/empty type with a named domain interface, concrete function signature, or schema-derived type.",
    },
  ],
  [
    "lint/complexity/noUselessTypeConstraint",
    {
      ruleId: "biome/noUselessTypeConstraint",
      severityWeight: 1,
      title: "Remove vacuous generic constraints (`extends unknown` / `extends any`)",
      intent:
        "Writing `<T extends unknown>` or `<T extends any>` adds noise without constraining `T`, often signaling a copy-pasted or overly loose generic boundary.",
      avoid:
        "Do not replace `extends any` with `extends unknown` or `extends object` just to silence the rule.",
      preferredPattern:
        "Drop the constraint (`<T>`) when any type is valid, or constrain `T` to the concrete domain supertype/interface the body actually needs.",
      remediationHint:
        "Remove the redundant `extends unknown` / `extends any` constraint, or constrain to the real domain interface.",
    },
  ],
  [
    "lint/nursery/noMisleadingReturnType",
    {
      ruleId: "biome/noMisleadingReturnType",
      severityWeight: 3,
      title: "Keep declared return types honest and specific",
      intent:
        "A declared return type wider than what the function actually produces discards type information at the signature boundary and forces every downstream caller to re-narrow or cast.",
      avoid:
        "Do not widen the implementation to match a vague return annotation or silence the warning.",
      preferredPattern:
        "Tighten the return type to the concrete domain contract (or let TypeScript infer it when appropriate) and update callers if needed.",
      remediationHint:
        "Narrow the declared return type to match the concrete domain contract produced by the function.",
    },
  ],
  [
    "lint/nursery/noUnsafeTypeAssertion",
    {
      ruleId: "biome/noUnsafeTypeAssertion",
      severityWeight: 3,
      title: "Do not assert (`as T`) without runtime proof",
      intent:
        "Type assertions bypass TypeScript's typechecker without performing any runtime check. If the underlying data drifts or comes from untrusted I/O, the lie propagates silently until it crashes far from the source.",
      avoid:
        "Do not chain casts (`as unknown as T`), wrap the cast in a helper function, or add `// biome-ignore`.",
      preferredPattern:
        "Validate/decode untrusted data once at the I/O boundary using the repo's schema/validation library (e.g. Zod, Effect Schema, Valibot) or tighten upstream types so TypeScript proves compatibility without `as`.",
      remediationHint:
        "Replace the `as` assertion with boundary decoding/validation or preserve the proven upstream type.",
    },
  ],
  [
    "lint/style/noNonNullAssertion",
    {
      ruleId: "biome/noNonNullAssertion",
      severityWeight: 3,
      title: "Handle absence explicitly instead of using `!`",
      intent:
        "The postfix `!` operator tells the compiler a value cannot be `null`/`undefined` without proving it, turning missing-data states into unexpected `TypeError` crashes.",
      avoid: "Do not swap `x!` for `x as NonNullable<typeof x>` or an unchecked cast.",
      preferredPattern:
        "Branch on the missing case explicitly, return a typed error / `Option` / fallback, or narrow via control flow (`if (value === undefined) return ...`).",
      remediationHint:
        "Handle `null`/`undefined` explicitly with a guard, fallback, `Option`, or typed error instead of `!`.",
    },
  ],
  [
    "lint/style/useAsConstAssertion",
    {
      ruleId: "biome/useAsConstAssertion",
      severityWeight: 1,
      title: "Prefer `as const` over redundant literal type assertions",
      intent:
        "Repeating a literal type in an assertion (`'foo' as 'foo'`) duplicates intent and can drift; `as const` preserves exact literal inference cleanly.",
      avoid: "Do not widen to `string`/`number` just to avoid the assertion.",
      preferredPattern:
        "Use `as const` on literal values/tuples or `satisfies` against a named type when checking structure.",
      remediationHint: "Use `as const` to preserve literal inference cleanly.",
    },
  ],
  [
    "lint/style/useReduceTypeParameter",
    {
      ruleId: "biome/useReduceTypeParameter",
      severityWeight: 1,
      title: "Type `Array.reduce` via its generic parameter, not an initial-value cast",
      intent:
        "Casting the initial accumulator (`{} as Record<...>`, `[] as Item[]`) disables checking of the initial value against the reducer return type.",
      avoid: "Do not keep `as` on the initial value or cast inside the reducer callback.",
      preferredPattern:
        "Pass the accumulator type as the generic argument: `items.reduce<Array<Item>>((acc, item) => ..., [])`.",
      remediationHint:
        "Pass an explicit generic type parameter to `.reduce<T>(...)` instead of casting the initial accumulator.",
    },
  ],
  [
    "lint/suspicious/noExplicitAny",
    {
      ruleId: "biome/noExplicitAny",
      severityWeight: 3,
      title: "Never use `any` as an escape hatch",
      intent:
        "`any` disables typechecking transitively across every expression and caller that touches the value, destroying compile-time guarantees across file boundaries.",
      avoid:
        "Do not blindly replace `any` with `unknown` on a public return type (which triggers `no-unknown-returns`) or silence with `biome-ignore`.",
      preferredPattern:
        "Model the concrete domain type or generic parameter; for untrusted external data, accept `unknown` strictly at the parser boundary and decode into a named schema/type immediately.",
      remediationHint:
        "Replace `any` with a concrete domain type, proper generic, or boundary schema decoding.",
    },
  ],
])

const PLUGIN_MESSAGE_CATALOG: ReadonlyArray<{
  readonly matchSubstring: string
  readonly meta: AntiSlopRuleMeta
}> = [
  {
    matchSubstring: "assertion chain discards type evidence",
    meta: {
      ruleId: "anti-slop/no-chained-type-assertions",
      severityWeight: 3,
      title: "Eliminate chained type assertions (`as unknown as T`)",
      intent:
        "Double assertions forcibly erase TypeScript's evidence that two types are incompatible. They are almost always a symptom of a mismatched boundary contract or an unparsed payload.",
      avoid:
        "Do not split the double cast across two variables (`const u: unknown = x; return u as T`) or hide it inside a utility wrapper.",
      preferredPattern:
        "Fix the upstream signature so the types align naturally, or parse/convert the value explicitly at the boundary (e.g. schema decoder or explicit conversion function).",
      remediationHint:
        "Remove the double assertion (`as unknown as T`); parse/convert explicitly at the boundary or fix the upstream type.",
    },
  },
  {
    matchSubstring: "conditional spread hides property omission",
    meta: {
      ruleId: "anti-slop/no-conditional-empty-object-spread",
      severityWeight: 1,
      title: "Avoid conditional empty-object spreads (`...(cond ? { k } : {})`)",
      intent:
        "Conditional spreads with `{}` obscure which fields are optional, degrade inference under `exactOptionalPropertyTypes`, and make object construction harder to audit.",
      avoid: "Do not swap `{}` for `undefined as any` or hide the conditional spread in a helper.",
      preferredPattern:
        "Construct a typed object literal with its required fields first, then assign optional properties in explicit `if (cond) { obj.k = v }` statements.",
      remediationHint:
        "Build the typed object with required fields first and assign optional properties in separate `if` statements.",
    },
  },
  {
    matchSubstring: "explicit broad type can discard known type evidence",
    meta: {
      ruleId: "anti-slop/no-known-value-widening",
      severityWeight: 1,
      title:
        "Do not annotate already-known values with broad types (`unknown`, `any`, `object`, `Record<..., unknown>`)",
      intent:
        "Explicitly widening a value whose concrete type TypeScript already knows throws away static guarantees and forces downstream narrowing or casts.",
      avoid: "Do not move the broad annotation to a wrapper variable or type alias.",
      preferredPattern:
        "Remove the broad annotation so TypeScript keeps the narrow inferred type, or use `satisfies NamedContract` to verify conformance without widening.",
      remediationHint:
        "Drop the broad explicit annotation so TypeScript preserves inference, or validate conformance with `satisfies`.",
    },
  },
  {
    matchSubstring: "Replace module mocking with dependency injection",
    meta: {
      ruleId: "anti-slop/no-module-mocking",
      severityWeight: 1,
      title: "Prefer explicit dependency seams over `vi.mock` / `jest.mock`",
      intent:
        "Module-level monkey-patching couples tests to import graph internals, bypasses interface typechecking, and hides missing architectural boundaries.",
      avoid: "Do not switch from `vi.mock` to `vi.doMock` or dynamically mutate module exports.",
      preferredPattern:
        "Pass dependencies through a typed parameter, interface, or service layer (e.g. Effect `Context.Service` + test `Layer`) and inject a faithful test double.",
      remediationHint:
        "Inject the dependency through a typed interface or service layer instead of `vi.mock` / `jest.mock`.",
    },
  },
  {
    matchSubstring: "uses the broad `object` type",
    meta: {
      ruleId: "anti-slop/no-object-parameters",
      severityWeight: 1,
      title: "Do not accept bare `object` parameters",
      intent:
        "The `object` type matches any non-primitive (arrays, functions, Date, plain objects) and communicates zero structural contract to callers or the function body.",
      avoid: "Do not replace `object` with `Record<string, unknown>` or `any`.",
      preferredPattern:
        "Accept a named domain interface/type (or a constrained generic) and parse untrusted input at the outer I/O boundary before calling this function.",
      remediationHint:
        "Replace the `object` parameter type with a named domain interface or schema-derived contract.",
    },
  },
  {
    matchSubstring: "Replace `Reflect.apply`",
    meta: {
      ruleId: "anti-slop/no-reflect-apply",
      severityWeight: 3,
      title: "Avoid dynamic `Reflect.apply` dispatch",
      intent:
        "`Reflect.apply` bypasses parameter and return-type checking for function calls, hiding mismatches until runtime.",
      avoid:
        "Do not replace `Reflect.apply` with `fn.apply` on an untyped `Function` or cast arguments to `any[]`.",
      preferredPattern:
        "Call a typed function or method behind a named interface or discriminated union handler.",
      remediationHint:
        "Replace `Reflect.apply` with a directly typed function or interface method call.",
    },
  },
  {
    matchSubstring: "Replace `Reflect.get`",
    meta: {
      ruleId: "anti-slop/no-reflect-get",
      severityWeight: 3,
      title: "Avoid dynamic `Reflect.get` property reads",
      intent:
        "`Reflect.get` returns `any` / untyped values and treats structured domain objects like untyped property bags.",
      avoid: "Do not swap `Reflect.get(obj, key)` for `(obj as Record<string, unknown>)[key]`.",
      preferredPattern:
        "Decode dynamic input into a named domain interface/schema at the boundary, then access typed properties directly.",
      remediationHint:
        "Parse the input into a named domain type and use typed property access instead of `Reflect.get`.",
    },
  },
  {
    matchSubstring: "`typeof` check narrows a representation",
    meta: {
      ruleId: "anti-slop/no-runtime-typeof",
      severityWeight: 1,
      title: "Parse at the boundary instead of ad-hoc `typeof` narrowing",
      intent:
        "Scattered `typeof x === 'string' / 'number' / 'object'` checks test low-level JS representations rather than proving a domain contract, and usually indicate that untrusted data leaked past the boundary unparsed.",
      avoid:
        "Do not merely move `typeof` into a custom `isNumber`/`isRecord` helper or swap it for `Object.prototype.toString` — fix the upstream type boundary instead.",
      preferredPattern:
        "Parse untrusted payloads once at the I/O boundary using a schema/decoder (see Nearby Schemas & Domain Types), then accept the concrete domain type here so no runtime `typeof` check is needed.",
      remediationHint:
        "Decode input once at the boundary into a domain type/schema so this function receives concrete types without `typeof` checks.",
    },
  },
  {
    matchSubstring: "`shape` describes structure rather than ownership",
    meta: {
      ruleId: "anti-slop/no-shape-in-symbol-names",
      severityWeight: 0.5,
      title: "Name symbols after their domain role, not `*Shape`",
      intent:
        "Names containing `Shape` (`UserShape`, `ConfigShape`) signal a vague structural placeholder rather than an owned domain concept with clear invariants.",
      avoid: "Do not simply rename to `*Data`, `*Obj`, or `*Thing`.",
      preferredPattern:
        "Choose a domain-specific owner name reflecting its lifecycle role (e.g., `Invoice`, `ParsedInvoice`, `BillingWebhookPayload`).",
      remediationHint:
        "Rename the symbol to reflect its domain role rather than generic structure (`shape`).",
    },
  },
  {
    matchSubstring: "exposes `unknown` to its caller",
    meta: {
      ruleId: "anti-slop/no-unknown-returns",
      severityWeight: 3,
      title: "Never return `unknown` (or `Promise<unknown>`) to callers",
      intent:
        "Returning `unknown` pushes parsing responsibility onto every single inbound caller, multiplying ad-hoc casts and `typeof` checks across the codebase (high blast radius).",
      avoid:
        "Do not change the return type to `any`, `Record<string, unknown>`, or `object`, and do not leave parsing to the callers.",
      preferredPattern:
        "Decode and validate inside this function using a domain schema/type (reuse nearby schemas when available) so this function returns a concrete domain type (or typed error/Result/Effect) to all callers.",
      remediationHint:
        "Parse and validate inside this function using a domain schema/type so every inbound caller receives a concrete contract.",
    },
  },
  {
    matchSubstring: "type alias hides `unknown`",
    meta: {
      ruleId: "anti-slop/no-unknown-type-aliases",
      severityWeight: 1,
      title: "Do not hide `unknown` behind a type alias",
      intent:
        "Aliasing `type Payload = unknown` makes untyped values look like validated domain types at call sites, misleading readers and tools.",
      avoid: "Do not change the alias to `any` or `Record<string, unknown>`.",
      preferredPattern:
        "Define the real domain union/interface for the alias, or keep `unknown` explicit only on the raw input parameter of a boundary parser.",
      remediationHint:
        "Replace the `unknown` alias with a concrete domain contract, or keep `unknown` explicit strictly on parser inputs.",
    },
  },
  {
    matchSubstring: "dictionary value type gives callers no concrete contract",
    meta: {
      ruleId: "anti-slop/no-unsafe-dictionary-type",
      severityWeight: 1,
      title: "Replace untyped dictionaries (`Record<string, unknown>` / `any` / `object`)",
      intent:
        "Broad dictionary types erase key names and value contracts, forcing consumers to index with magic strings and perform ad-hoc runtime checks or casts.",
      avoid:
        "Do not substitute `{ [key: string]: unknown }` or `Map<string, unknown>` for structured records.",
      preferredPattern:
        "Accept or return a named domain interface/schema with explicit properties (or a typed `Record<K, ConcreteValue>` if keys are genuinely dynamic).",
      remediationHint:
        "Replace `Record<string, unknown>` with a named domain interface/schema or a dictionary with a concrete value type.",
    },
  },
  {
    matchSubstring: "Avoid asserting `JSON.parse(...)` directly",
    meta: {
      ruleId: "anti-slop/no-json-parse-assertion",
      severityWeight: 3,
      title: "Validate `JSON.parse(...)` instead of casting it (`as T`)",
      intent:
        "`JSON.parse` returns `any` and throws synchronously on malformed JSON. Asserting its result with `as T` neither catches invalid JSON nor verifies that the parsed object matches `T`.",
      avoid:
        "Do not assign `const raw: unknown = JSON.parse(...)` and then cast `raw as T` on the next line.",
      preferredPattern:
        "Decode JSON through a runtime schema boundary (e.g., Effect `Schema.decodeUnknownEffect(Schema.fromJsonString(MySchema))` or the repo's schema parser) so both syntax errors and schema mismatches produce typed failures.",
      remediationHint:
        "Replace `JSON.parse(...) as T` with a schema-validated JSON decoder (e.g. `Schema.decodeUnknownEffect(Schema.fromJsonString(MySchema))`).",
    },
  },
  {
    matchSubstring: "Avoid raw `try/catch` inside `Effect.gen`",
    meta: {
      ruleId: "anti-slop/no-try-catch-in-effect-gen",
      severityWeight: 3,
      title:
        "Use typed Effect error handling instead of raw `try/catch` in `Effect.gen` / `Effect.fn`",
      intent:
        "Inside `Effect.gen` / `Effect.fn`, `try/catch` does not catch Effect channel failures, swallows exceptions as untyped `unknown`, and bypasses typed error tracking in the `Effect<A, E, R>` signature.",
      avoid:
        "Do not catch errors and return fallback strings/casts while hiding failure modes from the Effect error channel.",
      preferredPattern:
        "Wrap throwing synchronous/Promise code in `Effect.try` / `Effect.tryPromise` mapping to a `Schema.TaggedError`, and recover explicitly via `Effect.catchTag` or `Effect.catch`.",
      remediationHint:
        "Wrap throwing calls in `Effect.try` / `Effect.tryPromise` with a `Schema.TaggedError` and recover via `Effect.catchTag`.",
    },
  },
]

const FALLBACK_PLUGIN_META: AntiSlopRuleMeta = {
  ruleId: "anti-slop/custom-plugin",
  severityWeight: 1,
  title: "Custom anti-slop GritQL plugin violation",
  intent:
    "A repository-specific GritQL anti-slop rule flagged a low-evidence or unsafe pattern at this location.",
  avoid:
    "Do not suppress the diagnostic with `biome-ignore` or obscure the pattern behind a helper.",
  preferredPattern:
    "Tighten the underlying type or architectural boundary so the code satisfies the rule directly.",
  remediationHint:
    "Tighten the type boundary according to the GritQL plugin diagnostic and align callers with the updated contract.",
}

const RULES_BY_ID: ReadonlyMap<string, AntiSlopRuleMeta> = new Map([
  ...Array.from(NATIVE_ANTI_SLOP_RULES.values()).map((meta) => [meta.ruleId, meta] as const),
  ...PLUGIN_MESSAGE_CATALOG.map((entry) => [entry.meta.ruleId, entry.meta] as const),
  [FALLBACK_PLUGIN_META.ruleId, FALLBACK_PLUGIN_META],
])

export const getRuleMetaById = (ruleId: string): AntiSlopRuleMeta | undefined =>
  RULES_BY_ID.get(ruleId)

export const getRuleSeverityWeight = (ruleId: string): number =>
  RULES_BY_ID.get(ruleId)?.severityWeight ?? 1

export const classifyDiagnostic = (
  category: string,
  message: string,
): AntiSlopRuleMeta | undefined => {
  const nativeMeta = NATIVE_ANTI_SLOP_RULES.get(category)
  if (nativeMeta !== undefined) {
    return nativeMeta
  }
  if (category === "plugin") {
    for (const entry of PLUGIN_MESSAGE_CATALOG) {
      if (message.includes(entry.matchSubstring)) {
        return entry.meta
      }
    }
    return FALLBACK_PLUGIN_META
  }
  return undefined
}
