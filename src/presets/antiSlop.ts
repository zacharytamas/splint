import { DEFAULT_NEARBY_TYPE_SCOPES } from "../domain.js"
import { type DiagnosticHandler, defineHandler, evidence, type SplintPreset } from "../handlers.js"

const HIGH_WEIGHT = 3
const MEDIUM_WEIGHT = 1
const LOW_WEIGHT = 0.5

const BOUNDARY_EVIDENCE = [
  evidence.enclosingSymbol(),
  evidence.callers({ includeTests: false, includeSnippets: true }),
  evidence.callees({ includeSignatures: true }),
  evidence.nearbyTypes({ scopes: DEFAULT_NEARBY_TYPE_SCOPES, limit: 6 }),
] as const

const CALLER_CALLEE_EVIDENCE = [
  evidence.enclosingSymbol(),
  evidence.callers({ includeTests: false, includeSnippets: true }),
  evidence.callees({ includeSignatures: true }),
] as const

const LOCAL_EVIDENCE = [evidence.enclosingSymbol()] as const

const TYPESCRIPT_BOUNDARY_HANDLERS: ReadonlyArray<DiagnosticHandler> = [
  defineHandler({
    id: "biome/noUnsafeTypeAssertion",
    match: "lint/nursery/noUnsafeTypeAssertion",
    weight: HIGH_WEIGHT,
    plan: () => ({
      title: "Do not assert (`as T`) without runtime proof",
      intent:
        "Type assertions bypass TypeScript's typechecker without performing any runtime check. If the underlying data drifts or comes from untrusted I/O, the lie propagates silently until it crashes far from the source.",
      avoid:
        "Do not chain casts (`as unknown as T`), launder casts through generic `<T>(x: T): T` wrappers (`return ... as T`), or add `// biome-ignore`.",
      preferred:
        "Validate/decode untrusted data once at the I/O boundary using the repo's schema/validation library (e.g. Zod, Effect Schema, Valibot) or tighten upstream types so TypeScript proves compatibility without `as`.",
      remediationHint:
        "Replace the `as` assertion with boundary decoding/validation or preserve the proven upstream type.",
      evidence: BOUNDARY_EVIDENCE,
    }),
  }),
  defineHandler({
    id: "biome/noExplicitAny",
    match: "lint/suspicious/noExplicitAny",
    weight: HIGH_WEIGHT,
    plan: () => ({
      title: "Never use `any` as an escape hatch",
      intent:
        "`any` disables typechecking transitively across every expression and caller that touches the value, destroying compile-time guarantees across file boundaries.",
      avoid:
        "Do not blindly replace `any` with `unknown` on a public return type or silence with `biome-ignore`.",
      preferred:
        "Model the concrete domain type or generic parameter; for untrusted external data, accept `unknown` strictly at the parser boundary and decode into a named schema/type immediately.",
      remediationHint:
        "Replace `any` with a concrete domain type, proper generic, or boundary schema decoding.",
      evidence: BOUNDARY_EVIDENCE,
    }),
  }),
  defineHandler({
    id: "biome/noNonNullAssertion",
    match: "lint/style/noNonNullAssertion",
    weight: HIGH_WEIGHT,
    plan: () => ({
      title: "Handle absence explicitly instead of using `!`",
      intent:
        "The postfix `!` operator tells the compiler a value cannot be `null`/`undefined` without proving it, turning missing-data states into unexpected `TypeError` crashes.",
      avoid: "Do not swap `x!` for `x as NonNullable<typeof x>` or an unchecked cast.",
      preferred:
        "Branch on the missing case explicitly, return a typed error / `Option` / fallback, or narrow via control flow (`if (value === undefined) return ...`).",
      remediationHint:
        "Handle `null`/`undefined` explicitly with a guard, fallback, `Option`, or typed error instead of `!`.",
      evidence: CALLER_CALLEE_EVIDENCE,
    }),
  }),
  defineHandler({
    id: "biome/noMisleadingReturnType",
    match: "lint/nursery/noMisleadingReturnType",
    weight: HIGH_WEIGHT,
    plan: () => ({
      title: "Keep declared return types honest and specific",
      intent:
        "A declared return type wider than what the function actually produces discards type information at the signature boundary and forces every downstream caller to re-narrow or cast.",
      avoid: "Do not widen the implementation to match a vague return annotation.",
      preferred:
        "Tighten the return type to the concrete domain contract (or let TypeScript infer it) and update callers if needed.",
      remediationHint:
        "Narrow the declared return type to match the concrete domain contract produced by the function.",
      evidence: CALLER_CALLEE_EVIDENCE,
    }),
  }),
  defineHandler({
    id: "biome/noBannedTypes",
    match: "lint/complexity/noBannedTypes",
    weight: MEDIUM_WEIGHT,
    plan: () => ({
      title: "Reject vacuous or boxed wrapper types (`{}`, `Object`, `Function`, `String`)",
      intent:
        "Types like `{}`, `Object`, and `Function` accept almost any runtime value and hide the real contract expected by callers.",
      avoid: "Do not swap `{}` for `object` or `Record<string, unknown>`.",
      preferred:
        "Declare a named domain interface, union, or schema-derived type with concrete fields and function signatures.",
      remediationHint:
        "Replace the banned wrapper/empty type with a named domain interface, concrete function signature, or schema-derived type.",
      evidence: BOUNDARY_EVIDENCE,
    }),
  }),
  defineHandler({
    id: "biome/noUselessTypeConstraint",
    match: "lint/complexity/noUselessTypeConstraint",
    weight: MEDIUM_WEIGHT,
    plan: () => ({
      title: "Remove vacuous generic constraints (`extends unknown` / `extends any`)",
      intent:
        "Writing `<T extends unknown>` or `<T extends any>` adds noise without constraining `T`.",
      avoid: "Do not replace `extends any` with `extends unknown` or `extends object`.",
      preferred: "Drop the constraint (`<T>`) or constrain `T` to the concrete supertype needed.",
      remediationHint:
        "Remove the redundant `extends unknown` / `extends any` constraint, or constrain to the real domain interface.",
      evidence: LOCAL_EVIDENCE,
    }),
  }),
  defineHandler({
    id: "biome/useAsConstAssertion",
    match: "lint/style/useAsConstAssertion",
    weight: MEDIUM_WEIGHT,
    plan: () => ({
      title: "Prefer `as const` over redundant literal type assertions",
      intent: "Repeating a literal type in an assertion duplicates intent and can drift.",
      avoid: "Do not widen to `string`/`number` just to avoid the assertion.",
      preferred: "Use `as const` on literal values/tuples or `satisfies` against a named type.",
      remediationHint: "Use `as const` to preserve literal inference cleanly.",
      evidence: LOCAL_EVIDENCE,
    }),
  }),
  defineHandler({
    id: "biome/useReduceTypeParameter",
    match: "lint/style/useReduceTypeParameter",
    weight: MEDIUM_WEIGHT,
    plan: () => ({
      title: "Type `Array.reduce` via its generic parameter, not an initial-value cast",
      intent:
        "Casting the initial accumulator disables checking of the initial value against the reducer return type.",
      avoid: "Do not keep `as` on the initial value or cast inside the reducer callback.",
      preferred:
        "Pass the accumulator type as the generic argument: `items.reduce<Array<Item>>((acc, item) => ..., [])`.",
      remediationHint:
        "Pass an explicit generic type parameter to `.reduce<T>(...)` instead of casting the initial accumulator.",
      evidence: LOCAL_EVIDENCE,
    }),
  }),
]

const ANTI_SLOP_PLUGIN_HANDLERS: ReadonlyArray<DiagnosticHandler> = [
  defineHandler({
    id: "anti-slop/no-chained-type-assertions",
    match: { category: "plugin", message: "assertion chain discards type evidence" },
    weight: HIGH_WEIGHT,
    plan: () => ({
      title: "Eliminate chained type assertions (`as unknown as T`)",
      intent:
        "Double assertions forcibly erase TypeScript's evidence that two types are incompatible. They are almost always a symptom of a mismatched boundary contract or an unparsed payload.",
      avoid:
        "Do not split the double cast across two variables (`const u: unknown = x; return u as T`) or hide it inside a utility wrapper.",
      preferred:
        "Fix the upstream signature so the types align naturally, or parse/convert the value explicitly at the boundary.",
      remediationHint:
        "Remove the double assertion (`as unknown as T`); parse/convert explicitly at the boundary or fix the upstream type.",
      evidence: BOUNDARY_EVIDENCE,
    }),
  }),
  defineHandler({
    id: "anti-slop/no-unknown-returns",
    match: { category: "plugin", message: "exposes `unknown` to its caller" },
    weight: HIGH_WEIGHT,
    plan: () => ({
      title: "Never return `unknown` (or `Promise<unknown>`) from exported APIs",
      intent:
        "Returning `unknown` across a module boundary pushes parsing responsibility onto every inbound caller, multiplying ad-hoc casts and `typeof` checks across the codebase.",
      avoid:
        "Do not change the return type to `any`, `Record<string, unknown>`, or `object`; do not evade the rule with out-parameters (`resolveInto(..., out)`) or generic `<T>(x: T): T` cast wrappers (`return ... as T`).",
      preferred:
        "Decode and validate inside this function using a domain schema/type so every inbound caller receives a concrete contract. If this is an intentionally generic low-level boundary, propose a scoped exemption (`biome.json` `overrides` + `splint.config.ts`) instead of contorting the signature.",
      remediationHint:
        "Parse and validate inside this exported function using a domain schema/type so every inbound caller receives a concrete contract.",
      evidence: BOUNDARY_EVIDENCE,
    }),
  }),
  defineHandler({
    id: "anti-slop/no-json-parse-assertion",
    match: { category: "plugin", message: "Avoid asserting `JSON.parse(...)` directly" },
    weight: HIGH_WEIGHT,
    plan: () => ({
      title: "Validate `JSON.parse(...)` instead of casting it (`as T`)",
      intent:
        "`JSON.parse` returns `any` and throws synchronously on malformed JSON. Asserting its result with `as T` neither catches invalid JSON nor verifies that the parsed object matches `T`.",
      avoid: "Do not assign `const raw: unknown = JSON.parse(...)` and then cast `raw as T`.",
      preferred:
        "Decode JSON through a runtime schema boundary (e.g. Effect `Schema.decodeUnknownEffect(Schema.fromJsonString(MySchema))` or the repo's schema parser).",
      remediationHint: "Replace `JSON.parse(...) as T` with a schema-validated JSON decoder.",
      evidence: BOUNDARY_EVIDENCE,
    }),
  }),
  defineHandler({
    id: "anti-slop/no-try-catch-in-effect-gen",
    match: { category: "plugin", message: "Avoid raw `try/catch` inside `Effect.gen`" },
    weight: HIGH_WEIGHT,
    plan: () => ({
      title:
        "Use typed Effect error handling instead of raw `try/catch` in `Effect.gen` / `Effect.fn`",
      intent:
        "Inside `Effect.gen` / `Effect.fn`, `try/catch` does not catch Effect channel failures, swallows exceptions as untyped `unknown`, and bypasses typed error tracking.",
      avoid:
        "Do not catch errors and return fallback strings/casts while hiding failure modes from the Effect error channel.",
      preferred:
        "Wrap throwing synchronous/Promise code in `Effect.try` / `Effect.tryPromise` mapping to a `Schema.TaggedError`, and recover via `Effect.catchTag`.",
      remediationHint:
        "Wrap throwing calls in `Effect.try` / `Effect.tryPromise` with a `Schema.TaggedError` and recover via `Effect.catchTag`.",
      evidence: CALLER_CALLEE_EVIDENCE,
    }),
  }),
  defineHandler({
    id: "anti-slop/no-reflect-apply",
    match: { category: "plugin", message: "Replace `Reflect.apply`" },
    weight: MEDIUM_WEIGHT,
    plan: () => ({
      title: "Avoid dynamic `Reflect.apply` dispatch on untyped functions",
      intent:
        "Using `Reflect.apply` on bare `Function` bypasses parameter and return-type checking. (For intentional prototype-safe forwarding in proxy traps or call-gating wrappers where `target` is typed, prefer a scoped exemption in `biome.json` `overrides` + `splint.config.ts` over degrading runtime safety.)",
      avoid:
        "Do not replace `Reflect.apply` with `fn.apply` on an untyped `Function` or contort call-gating logic.",
      preferred:
        "Call a typed function or interface method directly when possible, or exempt genuine proxy/runtime forwarding boundaries explicitly.",
      remediationHint:
        "Replace `Reflect.apply` with a directly typed function call, or exempt genuine proxy/forwarding boundaries explicitly.",
      evidence: CALLER_CALLEE_EVIDENCE,
    }),
  }),
  defineHandler({
    id: "anti-slop/no-reflect-get",
    match: { category: "plugin", message: "Replace `Reflect.get`" },
    weight: MEDIUM_WEIGHT,
    plan: () => ({
      title: "Avoid dynamic `Reflect.get` property reads on structured values",
      intent:
        "`Reflect.get` returns untyped values and treats structured domain objects like untyped property bags. (For intentional cast-free probes on `unknown`/`object` boundaries such as cross-realm thenable checks, exempt that boundary in `biome.json` `overrides` + `splint.config.ts`.)",
      avoid: "Do not swap `Reflect.get(obj, key)` for `(obj as Record<string, unknown>)[key]`.",
      preferred:
        "Decode dynamic input into a named domain interface/schema at the boundary, then access typed properties directly.",
      remediationHint:
        "Parse the input into a named domain type and use typed property access instead of `Reflect.get`.",
      evidence: BOUNDARY_EVIDENCE,
    }),
  }),
  defineHandler({
    id: "anti-slop/no-runtime-typeof",
    match: { category: "plugin", message: "`typeof` check narrows a representation" },
    weight: MEDIUM_WEIGHT,
    plan: () => ({
      title: "Prefer boundary decoding or tagged unions over ad-hoc `typeof` narrowing",
      intent:
        "Scattered `typeof` checks test low-level JS representations rather than domain contracts. They usually indicate either untrusted input leaking past a boundary unparsed or an untagged internal union (e.g. `string | ErrorToken`) that would be clearer as a discriminated union / `Result`.",
      avoid:
        "Do not merely move `typeof` into a custom `isNumber`/`isRecord` wrapper around unparsed data.",
      preferred:
        "If the value is untrusted I/O, decode it once at the boundary into a domain schema. If it comes from an internal helper returning an untagged union (check outbound callee signatures), consider returning a discriminated union or tagged `Effect` / `Option`.",
      remediationHint:
        "Decode untrusted input at the boundary, or return a discriminated union / tagged result from the upstream callee instead of narrowing with `typeof`.",
      evidence: BOUNDARY_EVIDENCE,
    }),
  }),
  defineHandler({
    id: "anti-slop/no-unsafe-dictionary-type",
    match: {
      category: "plugin",
      message: "dictionary value type gives callers no concrete contract",
    },
    weight: LOW_WEIGHT,
    plan: () => ({
      title: "Replace untyped dictionaries (`Record<string, unknown>` / `any` / `object`)",
      intent:
        "Broad dictionary types erase key names and value contracts, forcing consumers to index with magic strings and perform ad-hoc runtime checks or casts. (If an external spec genuinely mandates an open user-owned bag, exempt that boundary explicitly in `biome.json` `overrides` + `splint.config.ts`.)",
      avoid: "Do not substitute `{ [key: string]: unknown }` for structured domain records.",
      preferred:
        "Accept or return a named domain interface/schema with explicit properties (or a typed `Record<K, ConcreteValue>` if keys are genuinely dynamic).",
      remediationHint:
        "Replace `Record<string, unknown>` with a named domain interface/schema, or exempt explicitly if mandated by an external dynamic-bag contract.",
      evidence: BOUNDARY_EVIDENCE,
    }),
  }),
  defineHandler({
    id: "anti-slop/no-known-value-widening",
    match: { category: "plugin", message: "explicit broad type can discard known type evidence" },
    weight: MEDIUM_WEIGHT,
    plan: () => ({
      title: "Do not annotate already-known values with broad types",
      intent:
        "Explicitly widening a value whose concrete type TypeScript already knows throws away static guarantees.",
      avoid: "Do not move the broad annotation to a wrapper variable or type alias.",
      preferred:
        "Remove the broad annotation so TypeScript keeps the narrow inferred type, or use `satisfies NamedContract`.",
      remediationHint:
        "Drop the broad explicit annotation so TypeScript preserves inference, or validate conformance with `satisfies`.",
      evidence: LOCAL_EVIDENCE,
    }),
  }),
  defineHandler({
    id: "anti-slop/no-object-parameters",
    match: { category: "plugin", message: "uses the broad `object` type" },
    weight: MEDIUM_WEIGHT,
    plan: () => ({
      title: "Do not accept bare `object` parameters",
      intent:
        "The `object` type matches any non-primitive and communicates zero structural contract to callers.",
      avoid: "Do not replace `object` with `Record<string, unknown>` or `any`.",
      preferred:
        "Accept a named domain interface/type and parse untrusted input at the outer I/O boundary before calling this function.",
      remediationHint:
        "Replace the `object` parameter type with a named domain interface or schema-derived contract.",
      evidence: BOUNDARY_EVIDENCE,
    }),
  }),
  defineHandler({
    id: "anti-slop/no-unknown-type-aliases",
    match: { category: "plugin", message: "type alias hides `unknown`" },
    weight: MEDIUM_WEIGHT,
    plan: () => ({
      title: "Do not hide `unknown` behind a type alias",
      intent:
        "Aliasing `type Payload = unknown` makes untyped values look like validated domain types at call sites.",
      avoid: "Do not change the alias to `any` or `Record<string, unknown>`.",
      preferred:
        "Define the real domain union/interface for the alias, or keep `unknown` explicit strictly on parser inputs.",
      remediationHint:
        "Replace the `unknown` alias with a concrete domain contract, or keep `unknown` explicit strictly on parser inputs.",
      evidence: CALLER_CALLEE_EVIDENCE,
    }),
  }),
  defineHandler({
    id: "anti-slop/no-module-mocking",
    match: { category: "plugin", message: "Replace module mocking with dependency injection" },
    weight: MEDIUM_WEIGHT,
    plan: () => ({
      title: "Prefer explicit dependency seams over `vi.mock` / `jest.mock`",
      intent:
        "Module-level monkey-patching couples tests to import graph internals and bypasses interface typechecking.",
      avoid: "Do not switch from `vi.mock` to `vi.doMock` or dynamically mutate module exports.",
      preferred:
        "Pass dependencies through a typed parameter, interface, or service layer and inject a faithful test double.",
      remediationHint:
        "Inject the dependency through a typed interface or service layer instead of `vi.mock` / `jest.mock`.",
      evidence: CALLER_CALLEE_EVIDENCE,
    }),
  }),
  defineHandler({
    id: "anti-slop/no-conditional-empty-object-spread",
    match: { category: "plugin", message: "conditional spread hides property omission" },
    weight: MEDIUM_WEIGHT,
    plan: () => ({
      title: "Avoid conditional empty-object spreads (`...(cond ? { k } : {})`)",
      intent:
        "Conditional spreads with `{}` obscure optional fields and degrade inference under `exactOptionalPropertyTypes`.",
      avoid: "Do not swap `{}` for `undefined as any`.",
      preferred:
        "Construct a typed object literal with required fields first, then assign optional properties in explicit `if` statements.",
      remediationHint:
        "Build the typed object with required fields first and assign optional properties in separate `if` statements.",
      evidence: LOCAL_EVIDENCE,
    }),
  }),
  defineHandler({
    id: "anti-slop/no-shape-in-symbol-names",
    match: { category: "plugin", message: "`shape` describes structure rather than ownership" },
    weight: LOW_WEIGHT,
    plan: () => ({
      title: "Name symbols after their domain role, not `*Shape`",
      intent:
        "Names containing `Shape` signal a vague structural placeholder rather than an owned domain concept.",
      avoid: "Do not simply rename to `*Data`, `*Obj`, or `*Thing`.",
      preferred: "Choose a domain-specific owner name reflecting its lifecycle role.",
      remediationHint:
        "Rename the symbol to reflect its domain role rather than generic structure (`shape`).",
      evidence: [evidence.enclosingSymbol(), evidence.callers({ includeTests: false })],
    }),
  }),
]

const CORE_ANTI_SLOP_IDS: ReadonlySet<string> = new Set([
  "anti-slop/no-chained-type-assertions",
  "anti-slop/no-json-parse-assertion",
  "anti-slop/no-module-mocking",
  "anti-slop/no-try-catch-in-effect-gen",
  "anti-slop/no-unknown-returns",
])

const ANTI_SLOP_CORE_HANDLERS: ReadonlyArray<DiagnosticHandler> = ANTI_SLOP_PLUGIN_HANDLERS.filter(
  (handler) => CORE_ANTI_SLOP_IDS.has(handler.id),
)

export const presets = {
  typescriptBoundary: (): SplintPreset => ({
    name: "typescript-boundary",
    handlers: TYPESCRIPT_BOUNDARY_HANDLERS,
  }),
  antiSlop: (): SplintPreset => ({
    name: "anti-slop",
    handlers: [...TYPESCRIPT_BOUNDARY_HANDLERS, ...ANTI_SLOP_CORE_HANDLERS],
  }),
  antiSlopStrict: (): SplintPreset => ({
    name: "anti-slop-strict",
    handlers: [...TYPESCRIPT_BOUNDARY_HANDLERS, ...ANTI_SLOP_PLUGIN_HANDLERS],
  }),
} as const
