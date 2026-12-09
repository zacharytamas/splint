import { DEFAULT_NEARBY_TYPE_SCOPES, resolveLinterMetadata } from "../domain.js"
import { type DiagnosticHandler, defineHandler, evidence, type SplintPreset } from "../handlers.js"

const HIGH_WEIGHT = 3
const ELEVATED_WEIGHT = 2
const MEDIUM_WEIGHT = 1
const LOW_WEIGHT = 0.5

const BOUNDARY_EVIDENCE = [
  evidence.enclosingSymbol(),
  evidence.callers({ includeTests: false, includeSnippets: true }),
  evidence.callees({ includeSignatures: true }),
  evidence.nearbyTypes({ scopes: DEFAULT_NEARBY_TYPE_SCOPES, limit: 6 }),
  evidence.importCycles(),
] as const

const CALLER_CALLEE_EVIDENCE = [
  evidence.enclosingSymbol(),
  evidence.callers({ includeTests: false, includeSnippets: true }),
  evidence.callees({ includeSignatures: true }),
] as const

const LOCAL_EVIDENCE = [evidence.enclosingSymbol()] as const

const TYPESCRIPT_BOUNDARY_HANDLERS: ReadonlyArray<DiagnosticHandler> = [
  defineHandler({
    id: "ts/no-unsafe-type-assertion",
    match: ["lint/nursery/noUnsafeTypeAssertion", "typescript/no-unsafe-type-assertion"],
    weight: HIGH_WEIGHT,
    plan: (diag) => ({
      title: "Do not assert (`as T`) without runtime proof",
      intent:
        "Type assertions bypass TypeScript's typechecker without performing any runtime check. If the underlying data drifts or comes from untrusted I/O, the lie propagates silently until it crashes far from the source.",
      avoid: `Do not chain casts (\`as unknown as T\`), launder casts through generic \`<T>(x: T): T\` wrappers (\`return ... as T\`), or add ${resolveLinterMetadata(diag.activeLinters ?? [diag.linter]).inlineIgnoreComment}.`,
      preferred:
        "Validate/decode untrusted data once at the I/O boundary using the repo's schema/validation library (e.g. Zod, Effect Schema, Valibot) or tighten upstream types so TypeScript proves compatibility without `as`.",
      remediationHint:
        "Replace the `as` assertion with boundary decoding/validation or preserve the proven upstream type.",
      evidence: BOUNDARY_EVIDENCE,
    }),
  }),
  defineHandler({
    id: "ts/no-explicit-any",
    match: ["lint/suspicious/noExplicitAny", "typescript/no-explicit-any"],
    weight: HIGH_WEIGHT,
    plan: (diag) => ({
      title: "Never use `any` as an escape hatch",
      intent:
        "`any` disables typechecking transitively across every expression and caller that touches the value, destroying compile-time guarantees across file boundaries.",
      avoid: `Do not blindly replace \`any\` with \`unknown\` on a public return type or silence with ${resolveLinterMetadata(diag.activeLinters ?? [diag.linter]).inlineIgnoreComment}.`,
      preferred:
        "Model the concrete domain type or generic parameter; for untrusted external data, accept `unknown` strictly at the parser boundary and decode into a named schema/type immediately.",
      remediationHint:
        "Replace `any` with a concrete domain type, proper generic, or boundary schema decoding.",
      evidence: BOUNDARY_EVIDENCE,
    }),
  }),
  defineHandler({
    id: "ts/no-non-null-assertion",
    match: ["lint/style/noNonNullAssertion", "typescript/no-non-null-assertion"],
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
    id: "ts/no-misleading-return-type",
    match: ["lint/nursery/noMisleadingReturnType"],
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
    id: "ts/no-banned-types",
    match: [
      "lint/complexity/noBannedTypes",
      "typescript/no-empty-object-type",
      "typescript/no-wrapper-object-types",
      "typescript/no-unsafe-function-type",
    ],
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
    id: "ts/no-useless-type-constraint",
    match: ["lint/complexity/noUselessTypeConstraint", "typescript/no-unnecessary-type-constraint"],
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
    id: "ts/prefer-as-const",
    match: ["lint/style/useAsConstAssertion", "typescript/prefer-as-const"],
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
    id: "ts/prefer-reduce-type-parameter",
    match: ["lint/style/useReduceTypeParameter", "typescript/prefer-reduce-type-parameter"],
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
  // Additional Oxlint / TypeScript-ESLint boundary rules (including type-aware rules)
  defineHandler({
    id: "ts/no-unsafe-return",
    match: ["typescript/no-unsafe-return"],
    weight: HIGH_WEIGHT,
    plan: () => ({
      title: "Never return an `any`-typed value across a function boundary",
      intent:
        "Returning an untyped `any` value silently infects the function's contract and every inbound caller downstream.",
      avoid: "Do not cast the return expression with `as T` without validating it first.",
      preferred:
        "Fix the upstream callee or decode the untrusted value into a concrete domain schema/type before returning.",
      remediationHint:
        "Validate/decode the returned value into a concrete domain contract or fix the `any`-producing callee.",
      evidence: BOUNDARY_EVIDENCE,
    }),
  }),
  defineHandler({
    id: "ts/no-unsafe-assignment",
    match: ["typescript/no-unsafe-assignment"],
    weight: HIGH_WEIGHT,
    plan: () => ({
      title: "Do not assign `any`-typed values into typed variables or properties",
      intent:
        "Assigning `any` into a typed binding silently bypasses static typechecking and lets invalid runtime shapes leak into domain state.",
      avoid: "Do not launder the `any` through a cast (`as T`) or annotate the target as `any`.",
      preferred:
        "Type the producing helper/expression properly, or parse untrusted I/O at the boundary with a runtime schema.",
      remediationHint:
        "Eliminate the upstream `any` or decode the value through a runtime schema before assigning.",
      evidence: BOUNDARY_EVIDENCE,
    }),
  }),
  defineHandler({
    id: "ts/no-unsafe-argument",
    match: ["typescript/no-unsafe-argument"],
    weight: HIGH_WEIGHT,
    plan: () => ({
      title: "Do not pass `any`-typed arguments across call boundaries",
      intent:
        "Passing `any` into a typed callee defeats parameter checking at the call boundary and pushes runtime failures inside the callee.",
      avoid: "Do not cast the argument with `as ParamType` without validating it.",
      preferred:
        "Tighten the argument's upstream type or validate/decode it into the callee's expected domain contract first.",
      remediationHint:
        "Provide a concretely typed argument by fixing its upstream source or decoding it before the call.",
      evidence: BOUNDARY_EVIDENCE,
    }),
  }),
  defineHandler({
    id: "ts/no-unsafe-call",
    match: ["typescript/no-unsafe-call"],
    weight: HIGH_WEIGHT,
    plan: () => ({
      title: "Do not invoke `any`-typed values as functions",
      intent:
        "Calling an `any` value checks neither that it is callable nor its argument and return contracts.",
      avoid: "Do not cast to `Function` or `(...args: any[]) => any`.",
      preferred:
        "Type the target with an explicit function signature or concrete interface method before invoking it.",
      remediationHint:
        "Give the callee an explicit typed function or method signature before calling it.",
      evidence: CALLER_CALLEE_EVIDENCE,
    }),
  }),
  defineHandler({
    id: "ts/no-unsafe-member-access",
    match: ["typescript/no-unsafe-member-access"],
    weight: HIGH_WEIGHT,
    plan: () => ({
      title: "Do not read or index properties on `any`-typed values",
      intent:
        "Property access on `any` hides typos and schema drift while propagating `any` to every downstream expression.",
      avoid: "Do not cast the receiver to `Record<string, unknown>` or `any`.",
      preferred:
        "Decode the receiver into a named domain interface/schema at the boundary, or type the upstream helper.",
      remediationHint:
        "Type or decode the receiver into a named domain contract before accessing its properties.",
      evidence: BOUNDARY_EVIDENCE,
    }),
  }),
  defineHandler({
    id: "ts/no-floating-promises",
    match: ["typescript/no-floating-promises"],
    weight: HIGH_WEIGHT,
    plan: () => ({
      title: "Handle every Promise explicitly (await, return, or attach error handling)",
      intent:
        "Unawaited Promises silently swallow or crash with unhandled rejections and create race conditions across caller/callee lifecycles.",
      avoid:
        "Do not blindly slap `void` on a fallible async operation or attach an empty `.catch(() => {})` handler to silence the warning.",
      preferred:
        "Await or return the Promise to the caller, or explicitly attach structured error handling / supervision. Inspect the callee signature and implementation (via outbound callees) to verify whether it already handles its own errors before treating a call as fire-and-forget.",
      remediationHint:
        "Await or return the Promise, or attach structured error handling after inspecting the callee's error behavior (never blind `void` or empty `.catch(() => {})`).",
      evidence: CALLER_CALLEE_EVIDENCE,
    }),
  }),
  defineHandler({
    id: "ts/no-misused-promises",
    match: ["typescript/no-misused-promises"],
    weight: HIGH_WEIGHT,
    plan: () => ({
      title: "Do not pass Promises where synchronous booleans or void callbacks are expected",
      intent:
        "Using a Promise in a conditional is always truthy, and passing an async callback where a void function is expected drops rejections.",
      avoid: "Do not cast the async callback to `() => void` to bypass checking.",
      preferred:
        "Await the Promise before branching, or wrap async callbacks with explicit error handling matching the callee's contract.",
      remediationHint:
        "Await the Promise before using its value, or align the callback's async error handling with the callee contract.",
      evidence: CALLER_CALLEE_EVIDENCE,
    }),
  }),
  defineHandler({
    id: "ts/explicit-module-boundary-types",
    match: ["typescript/explicit-module-boundary-types"],
    weight: ELEVATED_WEIGHT,
    plan: () => ({
      title: "Declare explicit parameter and return types on exported APIs",
      intent:
        "Explicit contracts on exported functions prevent accidental signature drift across files and make caller expectations self-documenting.",
      avoid:
        "Do not annotate exported boundaries with `any`, `unknown`, or `object` just to satisfy the rule.",
      preferred:
        "Declare concrete domain parameter and return types (using nearby or shared contract types).",
      remediationHint:
        "Add explicit, concrete parameter and return type annotations to this exported boundary.",
      evidence: BOUNDARY_EVIDENCE,
    }),
  }),
  defineHandler({
    id: "ts/switch-exhaustiveness-check",
    match: ["typescript/switch-exhaustiveness-check"],
    weight: ELEVATED_WEIGHT,
    plan: () => ({
      title: "Handle every variant of a discriminated union exhaustively",
      intent:
        "Non-exhaustive `switch` statements silently skip newly added union variants instead of failing at compile time.",
      avoid:
        "Do not add a catch-all `default: return undefined` that hides unhandled domain variants.",
      preferred:
        "Handle every union case explicitly and verify exhaustiveness (e.g. via a `never` check) against the union definition.",
      remediationHint:
        "Add explicit `case` branches for all remaining union variants instead of silently ignoring them.",
      evidence: BOUNDARY_EVIDENCE,
    }),
  }),
  defineHandler({
    id: "ts/only-throw-error",
    match: ["typescript/only-throw-error", "typescript/prefer-promise-reject-errors"],
    weight: ELEVATED_WEIGHT,
    plan: () => ({
      title: "Throw or reject with typed Error objects, not raw primitives",
      intent:
        "Throwing strings or arbitrary literals loses stack traces and breaks structured error handling in callers.",
      avoid: "Do not throw plain strings, numbers, or untyped object bags.",
      preferred:
        "Throw a domain `Error` subclass (or return a typed `Schema.TaggedError` / `Result` across the boundary).",
      remediationHint:
        "Throw/reject with an `Error` instance or return a typed domain error instead of a raw literal.",
      evidence: CALLER_CALLEE_EVIDENCE,
    }),
  }),
  defineHandler({
    id: "ts/ban-ts-comment",
    match: ["lint/suspicious/noTsIgnore", "typescript/ban-ts-comment"],
    weight: HIGH_WEIGHT,
    plan: (diag) => ({
      title: "Do not suppress TypeScript errors with `@ts-ignore` / `@ts-nocheck` comments",
      intent:
        "Type-suppression comments (`@ts-ignore`, `@ts-nocheck`, or unexplained `@ts-expect-error`) hide real type mismatches across call boundaries and allow stale assumptions to rot silently.",
      avoid: `Do not replace \`@ts-ignore\` with an unexplained \`@ts-expect-error\`, cast with \`as any\` / \`as unknown as T\`, or silence with ${resolveLinterMetadata(diag.activeLinters ?? [diag.linter]).inlineIgnoreComment}.`,
      preferred:
        "Fix the underlying type mismatch, narrow or decode the value at the boundary, or update upstream contract types so TypeScript proves soundness without comment suppression.",
      remediationHint:
        "Remove the TS suppression comment and resolve the underlying type mismatch or boundary contract.",
      evidence: BOUNDARY_EVIDENCE,
    }),
  }),
  defineHandler({
    id: "ts/no-unnecessary-type-parameters",
    match: ["typescript/no-unnecessary-type-parameters"],
    weight: HIGH_WEIGHT,
    plan: () => ({
      title: "Remove unnecessary type parameters that invent unchecked return or cast contracts",
      intent:
        "A type parameter used only once (e.g. `function parse<T>(raw: string): T`) establishes no type relationship and acts as a disguised cast wrapper for callers.",
      avoid:
        "Do not keep fake generic wrappers or rewrite them to return `any` or `unknown` across the boundary.",
      preferred:
        "Replace the vacuous type parameter with a concrete domain type from callers and nearby types, or connect inputs and outputs through a genuine generic relationship (or runtime schema parameter).",
      remediationHint:
        "Replace the unnecessary type parameter with a concrete domain contract or a real input-to-output generic relationship.",
      evidence: BOUNDARY_EVIDENCE,
    }),
  }),
  defineHandler({
    id: "ts/no-base-to-string",
    match: ["typescript/no-base-to-string", "typescript/restrict-template-expressions"],
    weight: ELEVATED_WEIGHT,
    plan: () => ({
      title: "Format structured values explicitly instead of coercing them to `[object Object]`",
      intent:
        'Coercing objects without a custom `toString()` via string interpolation or `String(x)` silently produces `"[object Object]"` and loses diagnostic or domain data.',
      avoid:
        "Do not silence the diagnostic with blind `String(x)` wrappers, `JSON.stringify(x)` on arbitrary values, or `as string` casts.",
      preferred:
        "Format concrete domain fields explicitly (e.g. `order.id`, `error.message`) or route through a dedicated typed formatter helper.",
      remediationHint:
        "Extract concrete domain fields or call a typed formatter rather than coercing the object directly to a string.",
      evidence: BOUNDARY_EVIDENCE,
    }),
  }),
  defineHandler({
    id: "ts/use-unknown-in-catch",
    match: ["typescript/use-unknown-in-catch-callback-variable"],
    weight: ELEVATED_WEIGHT,
    plan: () => ({
      title: "Keep caught promise rejections typed as `unknown` and narrow explicitly",
      intent:
        "Unannotated `.catch((err) => ...)` and `.catch((err: any) => ...)` callbacks receive an `any` rejection value, disabling typechecking across the entire handler and hiding unexpected thrown shapes.",
      avoid:
        "Do not leave the catch callback parameter unannotated/`any` or immediately cast `err as Error`.",
      preferred:
        "Annotate the caught rejection as `(err: unknown)` and narrow/decode it explicitly with `err instanceof Error`, `Predicate` guards, or a domain schema.",
      remediationHint:
        "Type the catch callback parameter as `unknown` and narrow or decode it before reading properties.",
      evidence: CALLER_CALLEE_EVIDENCE,
    }),
  }),
  defineHandler({
    id: "ts/use-error-cause",
    match: ["lint/style/useErrorCause", "eslint/preserve-caught-error"],
    weight: ELEVATED_WEIGHT,
    plan: () => ({
      title: "Preserve the caught error via `{ cause }` when rethrowing",
      intent:
        "Throwing a brand-new `Error` inside a `catch` block without `{ cause: err }` severs stack traces, error codes, and root-cause context for callers.",
      avoid:
        "Do not drop the caught error or interpolate `err` into the error message as a substitute for `{ cause }`.",
      preferred:
        'Pass `{ cause: err }` to `new Error("...", { cause: err })` or construct a typed domain error / `Schema.TaggedError` carrying `cause`.',
      remediationHint:
        "Attach `{ cause: err }` (or a typed domain error cause field) when rethrowing from a `catch` block.",
      evidence: CALLER_CALLEE_EVIDENCE,
    }),
  }),
  defineHandler({
    id: "ts/no-await-in-loop",
    match: ["lint/performance/noAwaitInLoops", "eslint/no-await-in-loop"],
    weight: MEDIUM_WEIGHT,
    plan: (diag) => ({
      title: "Check ordering and side-effect invariants before parallelizing `await` in loops",
      intent:
        "Awaiting inside a loop serializes every iteration unnecessarily when operations are independent, though sequential `await` is sometimes required by ordering, rate limits, pagination, or retries.",
      avoid: `Do not blindly rewrite sequential loops into unbounded \`Promise.all(...)\` when callees mutate shared state, enforce ordering, paginate, retry, or hit rate limits — and do not silence with ${resolveLinterMetadata(diag.activeLinters ?? [diag.linter]).inlineIgnoreComment} without documenting why.`,
      preferred: `Inspect callee signatures and side effects first; parallelize with \`Promise.all\` / \`Promise.allSettled\` (or bounded concurrency) only when iterations are genuinely independent and safe. If sequential execution is intentional (streams, retries, pagination, rate limits), keep it sequential and document with a \`WHY:\` comment or a scoped exemption in ${resolveLinterMetadata(diag.activeLinters ?? [diag.linter]).exemptionConfig}.`,
      remediationHint:
        "Inspect callee side effects first: parallelize independent iterations safely with `Promise.all` / `Promise.allSettled`, or document intentional sequential invariants with a `WHY:` comment.",
      evidence: CALLER_CALLEE_EVIDENCE,
    }),
  }),
  defineHandler({
    id: "ts/no-useless-catch",
    match: ["lint/complexity/noUselessCatch", "eslint/no-useless-catch"],
    weight: ELEVATED_WEIGHT,
    plan: () => ({
      title: "Remove rethrow-only `catch` blocks or handle/wrap errors with context",
      intent:
        "A `catch (err) { throw err }` block adds indirection without recovering, logging structured context, or enriching the error.",
      avoid:
        "Do not replace a useless rethrow with an empty `catch {}` block or a log-and-swallow fallback.",
      preferred:
        "Remove the redundant `try/catch` wrapper so the original error propagates untouched, or handle the failure with genuine recovery or contextual rethrow (`{ cause: err }`).",
      remediationHint:
        "Remove the redundant rethrow-only `try/catch`, or recover/rethrow with structured context (`{ cause }`).",
      evidence: CALLER_CALLEE_EVIDENCE,
    }),
  }),
]

const ANTI_SLOP_PLUGIN_HANDLERS: ReadonlyArray<DiagnosticHandler> = [
  defineHandler({
    id: "anti-slop/no-chained-type-assertions",
    match: [
      "anti-slop/no-chained-type-assertions",
      { category: "plugin", message: "assertion chain discards type evidence" },
    ],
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
    id: "anti-slop/no-widen-then-assert",
    match: [
      "anti-slop/no-widen-then-assert",
      {
        category: "plugin",
        message: "Avoid widening a binding and then asserting it to a narrower type",
      },
    ],
    weight: HIGH_WEIGHT,
    plan: (diag) => ({
      title: "Do not widen a binding (`const u: unknown = x`) only to assert it later (`u as T`)",
      intent:
        "Widening a local binding to `unknown`, `any`, `object`, or `Record<string, unknown>` and later asserting it to a narrower type splits a double cast across statements and discards TypeScript's type evidence.",
      avoid: `Do not combine into \`as unknown as T\`, hide the cast inside a generic \`<T>(x: unknown): T\` wrapper, or silence with ${resolveLinterMetadata(diag.activeLinters ?? [diag.linter]).inlineIgnoreComment}.`,
      preferred:
        "Keep the concrete upstream type from initialization through use, or decode untrusted boundary input once using a runtime schema before returning/using it.",
      remediationHint:
        "Remove the intermediate widening + assertion; preserve the concrete upstream type or validate untrusted data once at the boundary.",
      evidence: BOUNDARY_EVIDENCE,
    }),
  }),
  defineHandler({
    id: "anti-slop/no-unknown-returns",
    match: [
      "anti-slop/no-unknown-returns",
      { category: "plugin", message: "exposes `unknown` to its caller" },
    ],
    weight: HIGH_WEIGHT,
    plan: (diag) => ({
      title: "Never return `unknown` (or `Promise<unknown>`) from exported APIs",
      intent:
        "Returning `unknown` across a module boundary pushes parsing responsibility onto every inbound caller, multiplying ad-hoc casts and `typeof` checks across the codebase.",
      avoid:
        "Do not change the return type to `any`, `Record<string, unknown>`, or `object`; do not evade the rule with out-parameters (`resolveInto(..., out)`) or generic `<T>(x: T): T` cast wrappers (`return ... as T`).",
      preferred: `Decode and validate inside this function using a domain schema/type so every inbound caller receives a concrete contract. If this is an intentionally generic low-level boundary, propose a scoped exemption (${resolveLinterMetadata(diag.activeLinters ?? [diag.linter]).exemptionConfig}) instead of contorting the signature.`,
      remediationHint:
        "Parse and validate inside this exported function using a domain schema/type so every inbound caller receives a concrete contract.",
      evidence: BOUNDARY_EVIDENCE,
    }),
  }),
  defineHandler({
    id: "anti-slop/no-json-parse-assertion",
    match: [
      "anti-slop/no-json-parse-assertion",
      { category: "plugin", message: "Avoid asserting `JSON.parse(...)` directly" },
    ],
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
    match: [
      "anti-slop/no-try-catch-in-effect-gen",
      { category: "plugin", message: "Avoid raw `try/catch` inside `Effect.gen`" },
    ],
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
    plan: (diag) => ({
      title: "Avoid dynamic `Reflect.apply` dispatch on untyped functions",
      intent: `Using \`Reflect.apply\` on bare \`Function\` bypasses parameter and return-type checking. (For intentional prototype-safe forwarding in proxy traps or call-gating wrappers where \`target\` is typed, prefer a scoped exemption in ${resolveLinterMetadata(diag.activeLinters ?? [diag.linter]).exemptionConfig} over degrading runtime safety.)`,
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
    plan: (diag) => ({
      title: "Avoid dynamic `Reflect.get` property reads on structured values",
      intent: `\`Reflect.get\` returns untyped values and treats structured domain objects like untyped property bags. (For intentional cast-free probes on \`unknown\`/\`object\` boundaries such as cross-realm thenable checks, exempt that boundary in ${resolveLinterMetadata(diag.activeLinters ?? [diag.linter]).exemptionConfig}.)`,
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
    plan: (diag) => ({
      title: "Replace untyped dictionaries (`Record<string, unknown>` / `any` / `object`)",
      intent: `Broad dictionary types erase key names and value contracts, forcing consumers to index with magic strings and perform ad-hoc runtime checks or casts. (If an external spec genuinely mandates an open user-owned bag, exempt that boundary explicitly in ${resolveLinterMetadata(diag.activeLinters ?? [diag.linter]).exemptionConfig}.)`,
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
    match: [
      "anti-slop/no-module-mocking",
      { category: "plugin", message: "Replace module mocking with dependency injection" },
    ],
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
  "anti-slop/no-widen-then-assert",
])

const ANTI_SLOP_CORE_HANDLERS: ReadonlyArray<DiagnosticHandler> = ANTI_SLOP_PLUGIN_HANDLERS.filter(
  (handler) => CORE_ANTI_SLOP_IDS.has(handler.id),
)

const ARCHITECTURE_HANDLERS: ReadonlyArray<DiagnosticHandler> = [
  defineHandler({
    id: "arch/no-import-cycles",
    match: ["lint/suspicious/noImportCycles", "import/no-cycle"],
    weight: HIGH_WEIGHT,
    plan: (diag) => ({
      title: "Break circular module imports at the right architectural edge",
      intent:
        "Circular imports couple modules into a single initialization unit and can cause load-order `ReferenceError` / `undefined` failures when values are evaluated at module load time.",
      avoid: `Do not mask a runtime cycle with lazy \`import()\`, duplicate shared helpers across both files, or silence with ${resolveLinterMetadata(diag.activeLinters ?? [diag.linter]).inlineIgnoreComment}.`,
      preferred:
        "Inspect the shortest cycle chain and file importers first: (1) convert type-only imports along the cycle to `import type`, (2) stop importing a folder's own barrel `index.ts` from a sibling module, or (3) extract shared types/helpers into a leaf module that both sides import.",
      remediationHint:
        "Break the cycle cleanly via `import type`, direct sibling imports, or extracting shared code into a leaf module.",
      evidence: [
        evidence.enclosingSymbol(),
        evidence.importCycles({ limit: 5 }),
        evidence.fileImporters({ limit: 8 }),
        evidence.callees({ includeSignatures: true }),
      ],
    }),
  }),
  defineHandler({
    id: "arch/no-barrel-file",
    match: ["lint/performance/noBarrelFile", "oxc/no-barrel-file"],
    weight: ELEVATED_WEIGHT,
    plan: (diag) => ({
      title: "Eliminate internal barrel files by importing declaring modules directly",
      intent:
        "Internal barrel `index.ts` re-export files inflate module load graphs, slow tests/dev servers, and frequently introduce circular dependencies between sibling files.",
      avoid: `Do not disguise a barrel by re-binding imports as \`export const Foo = ImportedFoo\`, copying implementations into the barrel, or silencing with ${resolveLinterMetadata(diag.activeLinters ?? [diag.linter]).inlineIgnoreComment}.`,
      preferred: `Update the listed file importers to import directly from each symbol's declaring module and remove the internal barrel. If this file is a package's intentional public entry point, exempt it in ${resolveLinterMetadata(diag.activeLinters ?? [diag.linter]).exemptionConfig} instead of contorting the exports.`,
      remediationHint:
        "Rewire file importers to import directly from declaring modules, or exempt if this file is a package's public entry point.",
      evidence: [
        evidence.enclosingSymbol(),
        evidence.fileImporters({ limit: 12 }),
        evidence.callees({ includeSignatures: true }),
      ],
    }),
  }),
  defineHandler({
    id: "arch/no-deprecated",
    match: ["lint/suspicious/noDeprecatedImports", "typescript/no-deprecated"],
    weight: ELEVATED_WEIGHT,
    plan: (diag) => ({
      title: "Migrate away from deprecated symbols using their documented replacement",
      intent:
        "Continuing to import or call `@deprecated` APIs spreads obsolete contracts across callers and blocks cleanup of legacy implementations.",
      avoid: `Do not wrap the deprecated API in a local alias or suppress with ${resolveLinterMetadata(diag.activeLinters ?? [diag.linter]).inlineIgnoreComment}.`,
      preferred:
        "Check the `@deprecated` docblock on the outbound callee for the recommended replacement API, update this site to the replacement contract, and verify inbound callers if the signature changes.",
      remediationHint:
        "Replace usage of the deprecated symbol with the documented replacement API shown in its callee docblock.",
      evidence: [
        evidence.enclosingSymbol(),
        evidence.callees({ includeSignatures: true, includeDocstrings: true }),
        evidence.callers({ includeTests: false, includeSnippets: true }),
      ],
    }),
  }),
  defineHandler({
    id: "arch/no-private-imports",
    match: ["lint/correctness/noPrivateImports"],
    weight: ELEVATED_WEIGHT,
    plan: (diag) => ({
      title:
        "Respect module encapsulation boundaries instead of importing `@private` / `@package` internals",
      intent:
        "Importing symbols marked `@private` or `@package` couples consumers to unstabilized internals that can change or break without notice.",
      avoid: `Do not copy-paste the internal symbol into the caller or silence with ${resolveLinterMetadata(diag.activeLinters ?? [diag.linter]).inlineIgnoreComment}.`,
      preferred:
        "Import through the owning module's public entry point or approved contract API; if the capability is genuinely needed across packages, promote a minimal typed public API intentionally.",
      remediationHint:
        "Import from the module's public API instead of reaching into `@private` / `@package` internals.",
      evidence: [
        evidence.enclosingSymbol(),
        evidence.callees({ includeSignatures: true, includeDocstrings: true }),
      ],
    }),
  }),
  defineHandler({
    id: "arch/cognitive-complexity",
    match: ["lint/complexity/noExcessiveCognitiveComplexity", "sonarjs/cognitive-complexity"],
    weight: ELEVATED_WEIGHT,
    plan: (diag) => ({
      title: "Reduce cognitive complexity by flattening control flow before extracting helpers",
      intent:
        "Deeply nested branching and multi-level control flow make functions error-prone to modify and expensive to review, especially in high-fan-in symbols.",
      avoid: `Do not mechanically slice a loop or branch into an arbitrary helper named \`processPart2\` just to duck one point under the limit, raise the linter threshold, or silence with ${resolveLinterMetadata(diag.activeLinters ?? [diag.linter]).inlineIgnoreComment}.`,
      preferred:
        "Flatten nesting first using guard clauses, early returns, `continue` in loops, lookup tables, or named boolean predicates. Only extract a helper when it represents a cohesive domain concept with a clear name and typed contract.",
      remediationHint:
        "Flatten nesting with early returns, lookup tables, or named predicates first; only extract cohesive domain helpers.",
      evidence: CALLER_CALLEE_EVIDENCE,
    }),
  }),
]

const REACT_HANDLERS: ReadonlyArray<DiagnosticHandler> = [
  defineHandler({
    id: "react/exhaustive-deps",
    match: [
      "lint/correctness/useExhaustiveDependencies",
      "react-hooks/exhaustive-deps",
      "react/exhaustive-deps",
    ],
    weight: HIGH_WEIGHT,
    plan: (diag) => ({
      title: "Keep React hook dependency arrays honest without causing render loops",
      intent:
        "Omitting reactive values from `useEffect` / `useCallback` / `useMemo` leaves effects reading stale closures, while blindly adding unstable objects or callbacks triggers infinite re-renders.",
      avoid: `Do not silence the hook with ${resolveLinterMetadata(diag.activeLinters ?? [diag.linter]).inlineIgnoreComment}, stash arbitrary props in a mirror \`useRef\` to hide dependencies, or add an unstabilized callback/object without checking parent JSX callers.`,
      preferred:
        "Inspect parent callers and outbound callees: include genuinely reactive props/state, move pure helpers outside the component, use functional `setState((prev) => ...)` updates when reading prior state, or stabilize callbacks/values at the owning boundary (or remove an unnecessary effect altogether).",
      remediationHint:
        "Make the hook dependency list complete and stable: move pure helpers out, use functional state updates, or check parent callers before adding unstable props.",
      evidence: CALLER_CALLEE_EVIDENCE,
    }),
  }),
  defineHandler({
    id: "react/rules-of-hooks",
    match: [
      "lint/correctness/useHookAtTopLevel",
      "react-hooks/rules-of-hooks",
      "react/rules-of-hooks",
    ],
    weight: HIGH_WEIGHT,
    plan: (diag) => ({
      title: "Call React hooks unconditionally at the top level of components or custom hooks",
      intent:
        "React tracks hook state strictly by call order per fiber; calling hooks inside conditionals, loops, or nested callbacks corrupts state across renders and crashes at runtime.",
      avoid: `Do not suppress with ${resolveLinterMetadata(diag.activeLinters ?? [diag.linter]).inlineIgnoreComment} or guard hook calls behind early \`return\` checks.`,
      preferred:
        "Move all hook calls above any early returns, place conditional logic inside the hook callback (e.g. `if (!enabled) return` inside `useEffect`), or split the conditional branch into a child component while preserving the parent's prop contract.",
      remediationHint:
        "Move the hook call to the top level above early returns, move the condition inside the hook, or extract a child component.",
      evidence: CALLER_CALLEE_EVIDENCE,
    }),
  }),
  defineHandler({
    id: "react/set-state-in-effect",
    match: ["react/set-state-in-effect"],
    weight: ELEVATED_WEIGHT,
    plan: (diag) => ({
      title: "Avoid synchronous `setState` inside `useEffect` (prevent cascading renders)",
      intent:
        "Calling `setState` synchronously inside an effect forces a second immediate render pass, causes visual flicker, and usually indicates derived state, an event-driven update, or a prop-driven state reset.",
      avoid: `Do not mask synchronous state updates by wrapping \`setState\` in \`queueMicrotask\` / \`setTimeout(..., 0)\` or silencing with ${resolveLinterMetadata(diag.activeLinters ?? [diag.linter]).inlineIgnoreComment}.`,
      preferred:
        "Compute derived values directly during render, move user-triggered state updates into event handlers, reset state by passing a `key` prop from the parent JSX caller, or keep `setState` strictly inside async subscription/fetch callbacks with proper cleanup.",
      remediationHint:
        "Compute derived values during render, move updates into event handlers, reset via parent `key`, or reserve `setState` for async external callbacks.",
      evidence: CALLER_CALLEE_EVIDENCE,
    }),
  }),
  defineHandler({
    id: "react/no-deriving-state-in-effects",
    match: ["react/no-deriving-state-in-effects"],
    weight: ELEVATED_WEIGHT,
    plan: (diag) => ({
      title: "Compute derived values during render instead of syncing them in `useEffect`",
      intent:
        "Mirroring props or existing state into a separate `useState` via `useEffect` duplicates the source of truth, leaves one stale render frame behind, and adds avoidable complexity.",
      avoid: `Do not keep duplicate \`useState\` synced via \`useEffect\` or hide the pattern behind a custom \`useSyncProp\` hook or ${resolveLinterMetadata(diag.activeLinters ?? [diag.linter]).inlineIgnoreComment}.`,
      preferred:
        "Remove the redundant `useState` and `useEffect`, and derive the value directly from props/state during render (wrapping with `useMemo` only if the computation is demonstrably expensive).",
      remediationHint:
        "Delete the redundant `useState` + `useEffect` and compute the derived value directly during render.",
      evidence: CALLER_CALLEE_EVIDENCE,
    }),
  }),
  defineHandler({
    id: "react/no-nested-components",
    match: [
      "lint/correctness/noNestedComponentDefinitions",
      "react/no-unstable-nested-components",
      "react/static-components",
    ],
    weight: ELEVATED_WEIGHT,
    plan: (diag) => ({
      title:
        "Define React components at module scope, never inside another component's render body",
      intent:
        "Creating a component function during render produces a new component type on every render, forcing React to unmount and remount the entire subtree and destroying local state and DOM focus.",
      avoid: `Do not wrap a nested component definition in \`useCallback\` / \`useMemo\` as a workaround or silence with ${resolveLinterMetadata(diag.activeLinters ?? [diag.linter]).inlineIgnoreComment}.`,
      preferred:
        "Hoist the child component to module scope (or its own file) and pass required data explicitly via typed props.",
      remediationHint:
        "Hoist the nested component to module scope and pass any closed-over values via explicit typed props.",
      evidence: CALLER_CALLEE_EVIDENCE,
    }),
  }),
  defineHandler({
    id: "react/no-array-index-key",
    match: ["lint/suspicious/noArrayIndexKey", "react/no-array-index-key"],
    weight: MEDIUM_WEIGHT,
    plan: (diag) => ({
      title: "Use a stable domain identifier for React `key` props instead of array indices",
      intent:
        "Using the array index as a React `key` breaks element reconciliation whenever items are reordered, inserted, or filtered, causing state to attach to the wrong item.",
      avoid: `Do not synthesize unstable keys like \`Math.random()\`, \`crypto.randomUUID()\`, or \`\`row-\${index}\`\` during render, and do not silence with ${resolveLinterMetadata(diag.activeLinters ?? [diag.linter]).inlineIgnoreComment}.`,
      preferred:
        "Inspect the item's domain type (via nearby types and callers) and key each element by its stable unique domain ID (e.g. `item.id`, `invoice.id`, or a natural composite key).",
      remediationHint:
        "Key list items with a stable unique domain identifier from the item type rather than the array index.",
      evidence: [
        evidence.enclosingSymbol(),
        evidence.callers({ includeTests: false, includeSnippets: true }),
        evidence.nearbyTypes({ scopes: DEFAULT_NEARBY_TYPE_SCOPES, limit: 6 }),
      ],
    }),
  }),
]

/**
 * Built-in Splint handler presets for `splint.config.ts`.
 *
 * Every preset matches both Biome and Oxlint rule IDs and attaches weighted blast-radius scoring,
 * CodeGraph evidence requests, and deduplicated Rule Guide entries.
 *
 * When no `splint.config.*` exists or `presets` is omitted, Splint enables {@link presets.all} automatically.
 *
 * @example
 * ```ts
 * import { defineConfig, presets } from "@zacharytamas/splint"
 *
 * export default defineConfig({
 *   presets: [presets.antiSlop()],
 * })
 * ```
 */
export const presets = {
  /**
   * All built-in Splint rule handlers (`typescriptBoundary`, `antiSlopStrict`, `architecture`, and `react`).
   *
   * Used automatically when no `splint.config.*` file is present or when `presets` is omitted.
   * Built-in handlers only activate when your linter emits matching rules, so unused presets add zero noise.
   */
  all: (): SplintPreset => ({
    name: "all",
    handlers: [
      ...TYPESCRIPT_BOUNDARY_HANDLERS,
      ...ANTI_SLOP_PLUGIN_HANDLERS,
      ...ARCHITECTURE_HANDLERS,
      ...REACT_HANDLERS,
    ],
  }),
  /**
   * Built-in TypeScript boundary rules across Biome and Oxlint (including `oxlint-tsgolint` type-aware rules such as `no-unsafe-return`, `no-floating-promises`, and `switch-exhaustiveness-check`).
   */
  typescriptBoundary: (): SplintPreset => ({
    name: "typescript-boundary",
    handlers: TYPESCRIPT_BOUNDARY_HANDLERS,
  }),
  /**
   * Core `anti-slop` preset: includes all {@link presets.typescriptBoundary} handlers plus the 6 core `anti-slop` plugin rules
   * (`no-chained-type-assertions`, `no-json-parse-assertion`, `no-module-mocking`, `no-try-catch-in-effect-gen`, exported-only `no-unknown-returns`, and `no-widen-then-assert`).
   */
  antiSlop: (): SplintPreset => ({
    name: "anti-slop",
    handlers: [...TYPESCRIPT_BOUNDARY_HANDLERS, ...ANTI_SLOP_CORE_HANDLERS],
  }),
  /**
   * Strict `anti-slop` preset: includes all {@link presets.antiSlop} handlers plus 9 additional syntax heuristics
   * (`no-unsafe-dictionary-type`, `no-runtime-typeof`, `no-reflect-get`, `no-reflect-apply`, `no-known-value-widening`, `no-object-parameters`, `no-unknown-type-aliases`, `no-conditional-empty-object-spread`, and `no-shape-in-symbol-names`).
   */
  antiSlopStrict: (): SplintPreset => ({
    name: "anti-slop-strict",
    handlers: [...TYPESCRIPT_BOUNDARY_HANDLERS, ...ANTI_SLOP_PLUGIN_HANDLERS],
  }),
  /**
   * Cross-file module architecture & maintainability preset (`no-import-cycles`, `no-barrel-file`, `no-deprecated`, `no-private-imports`, and `cognitive-complexity`).
   *
   * Composable alongside {@link presets.typescriptBoundary} or {@link presets.antiSlop}, and pairs with `@zacharytamas/splint/configs/architecture` (Biome) and `oxlintConfigs.architecture()` (Oxlint).
   */
  architecture: (): SplintPreset => ({
    name: "architecture",
    handlers: ARCHITECTURE_HANDLERS,
  }),
  /**
   * React hooks, effect discipline, and render-stability preset (`exhaustive-deps`, `rules-of-hooks`, `set-state-in-effect`, `no-deriving-state-in-effects`, `no-nested-components`, and `no-array-index-key`).
   *
   * Composable alongside {@link presets.typescriptBoundary}, {@link presets.antiSlop}, and {@link presets.architecture}, and pairs with `@zacharytamas/splint/configs/react` (Biome) and `oxlintConfigs.react()` (Oxlint).
   */
  react: (): SplintPreset => ({
    name: "react",
    handlers: REACT_HANDLERS,
  }),
} as const
