export interface AntiSlopRuleMeta {
  readonly ruleId: string
  readonly remediationHint: string
}

const NATIVE_ANTI_SLOP_RULES: ReadonlyMap<string, AntiSlopRuleMeta> = new Map([
  [
    "lint/complexity/noBannedTypes",
    {
      ruleId: "biome/noBannedTypes",
      remediationHint:
        "Replace banned wrapper/empty types with an explicit domain interface, type alias, or Schema-derived type.",
    },
  ],
  [
    "lint/complexity/noUselessTypeConstraint",
    {
      ruleId: "biome/noUselessTypeConstraint",
      remediationHint: "Remove redundant `extends unknown` or `extends any` generic constraints.",
    },
  ],
  [
    "lint/nursery/noMisleadingReturnType",
    {
      ruleId: "biome/noMisleadingReturnType",
      remediationHint:
        "Narrow the declared return type to match the actual domain contract returned by the implementation.",
    },
  ],
  [
    "lint/nursery/noUnsafeTypeAssertion",
    {
      ruleId: "biome/noUnsafeTypeAssertion",
      remediationHint:
        "Replace the `as` assertion with boundary validation (e.g., Effect `Schema.decodeUnknownEffect`) or preserve the inferred type.",
    },
  ],
  [
    "lint/style/noNonNullAssertion",
    {
      ruleId: "biome/noNonNullAssertion",
      remediationHint:
        "Handle the missing value explicitly with an `Option`, guard, or typed failure instead of `!`.",
    },
  ],
  [
    "lint/style/useAsConstAssertion",
    {
      ruleId: "biome/useAsConstAssertion",
      remediationHint: "Use `as const` to preserve literal inference cleanly.",
    },
  ],
  [
    "lint/style/useReduceTypeParameter",
    {
      ruleId: "biome/useReduceTypeParameter",
      remediationHint:
        "Pass an explicit generic type argument to `.reduce<T>(...)` instead of casting the initial accumulator.",
    },
  ],
  [
    "lint/suspicious/noExplicitAny",
    {
      ruleId: "biome/noExplicitAny",
      remediationHint:
        "Replace `any` with a concrete domain type or parse untrusted boundary input with a Schema.",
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
      remediationHint:
        "Eliminate double assertions (`as unknown as T`); parse the input at the boundary with a Schema or widen the upstream signature properly.",
    },
  },
  {
    matchSubstring: "conditional spread hides property omission",
    meta: {
      ruleId: "anti-slop/no-conditional-empty-object-spread",
      remediationHint:
        "Avoid `...(cond ? { k: v } : {})`; build the object explicitly or use optional fields cleanly.",
    },
  },
  {
    matchSubstring: "explicit broad type can discard known type evidence",
    meta: {
      ruleId: "anti-slop/no-known-value-widening",
      remediationHint:
        "Drop the broad explicit annotation (`unknown`/`object`/`Record`) and let TypeScript infer or validate with `satisfies`.",
    },
  },
  {
    matchSubstring: "Replace module mocking with dependency injection",
    meta: {
      ruleId: "anti-slop/no-module-mocking",
      remediationHint:
        "Inject dependencies via an Effect `Context.Service` + `Layer` instead of `vi.mock` / `jest.mock`.",
    },
  },
  {
    matchSubstring: "uses the broad `object` type",
    meta: {
      ruleId: "anti-slop/no-object-parameters",
      remediationHint:
        "Replace `object` parameter types with a named domain interface or Schema-derived contract.",
    },
  },
  {
    matchSubstring: "Replace `Reflect.apply`",
    meta: {
      ruleId: "anti-slop/no-reflect-apply",
      remediationHint:
        "Call a typed function or interface method directly instead of `Reflect.apply`.",
    },
  },
  {
    matchSubstring: "Replace `Reflect.get`",
    meta: {
      ruleId: "anti-slop/no-reflect-get",
      remediationHint:
        "Parse dynamic input into a typed Schema/interface and access properties directly instead of `Reflect.get`.",
    },
  },
  {
    matchSubstring: "`typeof` check narrows a representation",
    meta: {
      ruleId: "anti-slop/no-runtime-typeof",
      remediationHint:
        "Decode input once at the boundary using an existing domain Schema/type instead of ad-hoc `typeof` checks.",
    },
  },
  {
    matchSubstring: "`shape` describes structure rather than ownership",
    meta: {
      ruleId: "anti-slop/no-shape-in-symbol-names",
      remediationHint:
        "Rename the symbol to describe its domain role (e.g. `InvoicePayload`, `OrderRecord`) rather than `*Shape`.",
    },
  },
  {
    matchSubstring: "exposes `unknown` to its caller",
    meta: {
      ruleId: "anti-slop/no-unknown-returns",
      remediationHint:
        "Parse and validate inside this function using a domain Schema so every inbound caller receives a typed value.",
    },
  },
  {
    matchSubstring: "type alias hides `unknown`",
    meta: {
      ruleId: "anti-slop/no-unknown-type-aliases",
      remediationHint:
        "Replace the `unknown` alias with a concrete domain type or keep `unknown` strictly at the Schema decoder boundary.",
    },
  },
  {
    matchSubstring: "dictionary value type gives callers no concrete contract",
    meta: {
      ruleId: "anti-slop/no-unsafe-dictionary-type",
      remediationHint:
        "Replace `Record<string, unknown>` with a named domain interface or Schema-validated record type.",
    },
  },
  {
    matchSubstring: "Avoid asserting `JSON.parse(...)` directly",
    meta: {
      ruleId: "anti-slop/no-json-parse-assertion",
      remediationHint:
        "Replace `JSON.parse(...) as T` with `Schema.decodeUnknownEffect(Schema.fromJsonString(YourSchema))`.",
    },
  },
  {
    matchSubstring: "Avoid raw `try/catch` inside `Effect.gen`",
    meta: {
      ruleId: "anti-slop/no-try-catch-in-effect-gen",
      remediationHint:
        "Wrap throwing calls in `Effect.try` / `Effect.tryPromise` with a `Schema.TaggedError` and handle with `Effect.catchTag`.",
    },
  },
]

const FALLBACK_PLUGIN_META: AntiSlopRuleMeta = {
  ruleId: "anti-slop/custom-plugin",
  remediationHint:
    "Tighten the type boundary according to the GritQL plugin diagnostic and align callers with the updated contract.",
}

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
