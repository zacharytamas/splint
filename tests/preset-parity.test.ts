import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem, Path, Predicate, Schema } from "effect"
import type { DiagnosticHandler, DiagnosticMatcher, SplintPreset } from "../src/handlers.js"
import { oxlintConfigs } from "../src/oxlint/configs.js"
import { presets } from "../src/presets/antiSlop.js"
import { PACKAGE_ROOT_DIR } from "../src/services/ProcessRunner.js"

/**
 * Intentional one-sided enablement. Growing these sets without updating docs/rules.md
 * is a review smell — prefer shipping both linters when a handler claims both matches.
 */
const BIOME_ONLY_HANDLER_IDS = new Set([
  "arch/cognitive-complexity", // Oxlint match exists (sonarjs) but is not shipped in oxlintConfigs.architecture()
  "arch/no-private-imports",
  "ts/no-misleading-return-type",
])

const OXLINT_ONLY_HANDLER_IDS = new Set([
  "react/set-state-in-effect",
  "react/no-deriving-state-in-effects",
  // Type-aware / Oxlint-native boundary rules with no Biome counterpart in shareable presets.
  "ts/no-unsafe-return",
  "ts/no-unsafe-assignment",
  "ts/no-unsafe-argument",
  "ts/no-unsafe-call",
  "ts/no-unsafe-member-access",
  "ts/no-floating-promises",
  "ts/no-misused-promises",
  "ts/explicit-module-boundary-types", // handler exists; not shipped in oxlintConfigs.typescriptBoundary/typeAware
  "ts/switch-exhaustiveness-check",
  "ts/only-throw-error",
  "ts/no-unnecessary-type-parameters",
  "ts/no-base-to-string",
  "ts/use-unknown-in-catch",
])

/** Oxlint rules enabled only via `{ typeAware: true }` overlays, not base JSON presets. */
const OXLINT_TYPE_AWARE_ONLY_RULES = new Set([
  "typescript/no-deprecated",
  "typescript/no-unsafe-type-assertion",
  "typescript/prefer-reduce-type-parameter",
  "typescript/no-unsafe-return",
  "typescript/no-unsafe-assignment",
  "typescript/no-unsafe-argument",
  "typescript/no-unsafe-call",
  "typescript/no-unsafe-member-access",
  "typescript/no-floating-promises",
  "typescript/no-misused-promises",
  "typescript/switch-exhaustiveness-check",
  "typescript/only-throw-error",
  "typescript/prefer-promise-reject-errors",
  "typescript/no-unnecessary-type-parameters",
  "typescript/no-base-to-string",
  "typescript/restrict-template-expressions",
  "typescript/use-unknown-in-catch-callback-variable",
])

/** Handler aliases accepted for matching but not shipped as the primary Oxlint rule id. */
const OXLINT_ALIAS_RULES = new Set([
  "react-hooks/exhaustive-deps",
  "react-hooks/rules-of-hooks",
  "react/static-components",
  "sonarjs/cognitive-complexity",
  "sonarjs/no-ignored-exceptions",
  "landmines/no-silent-catch",
])

/** Handler oxlint matches that are intentionally not enabled in any shareable oxlintConfigs.* builder. */
const OXLINT_HANDLER_MATCH_NOT_SHIPPED = new Set(["typescript/explicit-module-boundary-types"])

const BiomePresetSchema = Schema.Struct({
  plugins: Schema.optional(Schema.Array(Schema.String)),
  linter: Schema.optional(
    Schema.Struct({
      enabled: Schema.optional(Schema.Boolean),
      rules: Schema.optional(
        Schema.Record(
          Schema.String,
          Schema.Record(
            Schema.String,
            Schema.Union([
              Schema.String,
              Schema.Struct({
                level: Schema.String,
                options: Schema.optional(Schema.Unknown),
              }),
            ]),
          ),
        ),
      ),
    }),
  ),
})

const OxlintJsonSchema = Schema.Struct({
  rules: Schema.Record(Schema.String, Schema.String),
})

const ManifestSchema = Schema.Struct({
  configs: Schema.Array(Schema.Record(Schema.String, Schema.String)),
  plugins: Schema.Struct({
    presets: Schema.Struct({
      "anti-slop": Schema.Array(Schema.String),
      "anti-slop-strict": Schema.Array(Schema.String),
    }),
  }),
})

const PackageJsonSchema = Schema.Struct({
  exports: Schema.Record(Schema.String, Schema.Unknown),
})

const decodeBiomePreset = Schema.decodeUnknownEffect(Schema.fromJsonString(BiomePresetSchema))
const decodeOxlintJson = Schema.decodeUnknownEffect(Schema.fromJsonString(OxlintJsonSchema))
const decodeManifest = Schema.decodeUnknownEffect(Schema.fromJsonString(ManifestSchema))
const decodePackageJson = Schema.decodeUnknownEffect(Schema.fromJsonString(PackageJsonSchema))

const sorted = (values: Iterable<string>): ReadonlyArray<string> => [...values].sort()

const stringMatches = (match: DiagnosticMatcher): ReadonlyArray<string> => {
  const entries = Array.isArray(match) ? match : [match]
  return entries.filter((entry): entry is string => Predicate.isString(entry))
}

const isBiomeCategory = (ruleId: string): boolean => ruleId.startsWith("lint/")

const flattenBiomeRules = (preset: typeof BiomePresetSchema.Type): ReadonlySet<string> => {
  const out = new Set<string>()
  const groups = preset.linter?.rules
  if (groups === undefined) {
    return out
  }
  for (const [group, rules] of Object.entries(groups)) {
    for (const [ruleName, setting] of Object.entries(rules)) {
      const level = Predicate.isString(setting) ? setting : setting.level
      if (level === "off") {
        continue
      }
      out.add(`lint/${group}/${ruleName}`)
    }
  }
  return out
}

const handlerClaims = (handlers: ReadonlyArray<DiagnosticHandler>, ruleId: string): boolean =>
  handlers.some((handler) => stringMatches(handler.match).includes(ruleId))

const sharedHandlers = (
  preset: SplintPreset,
): ReadonlyArray<{
  readonly id: string
  readonly biome: ReadonlyArray<string>
  readonly oxlint: ReadonlyArray<string>
}> =>
  preset.handlers
    .map((handler) => {
      const matches = stringMatches(handler.match)
      return {
        id: handler.id,
        biome: matches.filter(isBiomeCategory),
        oxlint: matches.filter((id) => !isBiomeCategory(id)),
      }
    })
    .filter((handler) => handler.biome.length > 0 && handler.oxlint.length > 0)

const assertBiomeOnlyHandlersEnabled = (
  handlers: ReadonlyArray<DiagnosticHandler>,
  biomeRules: ReadonlySet<string>,
  label: string,
): void => {
  for (const handler of handlers) {
    if (!BIOME_ONLY_HANDLER_IDS.has(handler.id)) {
      continue
    }
    for (const biomeRule of stringMatches(handler.match).filter(isBiomeCategory)) {
      assert.isTrue(
        biomeRules.has(biomeRule),
        `${label} biome-only ${handler.id} missing Biome rule ${biomeRule}`,
      )
    }
  }
}

const assertOxlintOnlyHandlersEnabled = (
  handlers: ReadonlyArray<DiagnosticHandler>,
  oxlintBase: ReadonlySet<string>,
  oxlintTypeAware: ReadonlySet<string>,
  label: string,
): void => {
  for (const handler of handlers) {
    if (!OXLINT_ONLY_HANDLER_IDS.has(handler.id)) {
      continue
    }
    const matches = stringMatches(handler.match)
    assert.isTrue(
      matches.every((id) => !isBiomeCategory(id)),
      `${label} ${handler.id} is allowlisted Oxlint-only but has Biome matches`,
    )
    for (const oxlintRule of matches) {
      if (OXLINT_ALIAS_RULES.has(oxlintRule) || OXLINT_HANDLER_MATCH_NOT_SHIPPED.has(oxlintRule)) {
        continue
      }
      const enabled =
        oxlintBase.has(oxlintRule) ||
        (OXLINT_TYPE_AWARE_ONLY_RULES.has(oxlintRule) && oxlintTypeAware.has(oxlintRule))
      assert.isTrue(enabled, `${label} oxlint-only ${handler.id} missing Oxlint rule ${oxlintRule}`)
    }
  }
}

const assertConfigRulesClaimed = (
  handlers: ReadonlyArray<DiagnosticHandler>,
  rules: ReadonlySet<string>,
  label: string,
): void => {
  for (const rule of rules) {
    assert.isTrue(handlerClaims(handlers, rule), `${label} rule ${rule} has no handler match`)
  }
}

describe("Biome ↔ Oxlint preset parity matrix", () => {
  it.effect("keeps architecture shared handlers enabled on both linters", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const biome = flattenBiomeRules(
        yield* decodeBiomePreset(
          yield* fs.readFileString(
            path.join(PACKAGE_ROOT_DIR, "tools/biome/architecture/preset.json"),
          ),
        ),
      )
      const oxlintBase = new Set(Object.keys(oxlintConfigs.architecture().rules))
      const oxlintTypeAware = new Set(
        Object.keys(oxlintConfigs.architecture({ typeAware: true }).rules),
      )
      const handlers = presets.architecture().handlers

      for (const handler of sharedHandlers(presets.architecture())) {
        if (BIOME_ONLY_HANDLER_IDS.has(handler.id)) {
          continue
        }
        for (const biomeRule of handler.biome) {
          assert.isTrue(biome.has(biomeRule), `${handler.id} missing Biome rule ${biomeRule}`)
        }
        for (const oxlintRule of handler.oxlint) {
          if (OXLINT_ALIAS_RULES.has(oxlintRule)) {
            continue
          }
          const enabled =
            oxlintBase.has(oxlintRule) ||
            (OXLINT_TYPE_AWARE_ONLY_RULES.has(oxlintRule) && oxlintTypeAware.has(oxlintRule))
          assert.isTrue(enabled, `${handler.id} missing Oxlint rule ${oxlintRule}`)
        }
      }

      assertBiomeOnlyHandlersEnabled(handlers, biome, "architecture")
      assertConfigRulesClaimed(handlers, biome, "architecture Biome")
      assertConfigRulesClaimed(handlers, oxlintBase, "architecture Oxlint")
      assertConfigRulesClaimed(handlers, oxlintTypeAware, "architecture Oxlint typeAware")
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect("keeps react shared handlers enabled on both linters", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const biome = flattenBiomeRules(
        yield* decodeBiomePreset(
          yield* fs.readFileString(path.join(PACKAGE_ROOT_DIR, "tools/biome/react/preset.json")),
        ),
      )
      const oxlintRules = new Set(Object.keys(oxlintConfigs.react().rules))
      const handlers = presets.react().handlers

      for (const handler of sharedHandlers(presets.react())) {
        for (const biomeRule of handler.biome) {
          assert.isTrue(biome.has(biomeRule), `${handler.id} missing Biome rule ${biomeRule}`)
        }
        for (const oxlintRule of handler.oxlint) {
          if (OXLINT_ALIAS_RULES.has(oxlintRule)) {
            continue
          }
          assert.isTrue(
            oxlintRules.has(oxlintRule),
            `${handler.id} missing Oxlint rule ${oxlintRule}`,
          )
        }
      }

      assertOxlintOnlyHandlersEnabled(handlers, oxlintRules, oxlintRules, "react")
      assertConfigRulesClaimed(handlers, biome, "react Biome")
      assertConfigRulesClaimed(handlers, oxlintRules, "react Oxlint")
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect("keeps typescript-boundary / anti-slop shared pairs and plugin names locked", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const biomeBoundary = flattenBiomeRules(
        yield* decodeBiomePreset(
          yield* fs.readFileString(
            path.join(PACKAGE_ROOT_DIR, "tools/biome/typescript-boundary/preset.json"),
          ),
        ),
      )
      const biomeAntiSlop = flattenBiomeRules(
        yield* decodeBiomePreset(
          yield* fs.readFileString(
            path.join(PACKAGE_ROOT_DIR, "tools/biome/anti-slop/preset.json"),
          ),
        ),
      )
      const manifest = yield* decodeManifest(
        yield* fs.readFileString(path.join(PACKAGE_ROOT_DIR, "biome-manifest.json")),
      )
      const oxlintBoundary = new Set(Object.keys(oxlintConfigs.typescriptBoundary().rules))
      const oxlintTypeAware = new Set(Object.keys(oxlintConfigs.typeAware().rules))
      const oxlintAntiSlop = new Set(Object.keys(oxlintConfigs.antiSlop().rules))
      const handlers = presets.typescriptBoundary().handlers

      // anti-slop's Biome native rules must stay a copy of typescript-boundary (plus plugins).
      assert.deepStrictEqual(sorted(biomeAntiSlop), sorted(biomeBoundary))

      for (const handler of sharedHandlers(presets.typescriptBoundary())) {
        if (BIOME_ONLY_HANDLER_IDS.has(handler.id)) {
          continue
        }
        for (const biomeRule of handler.biome) {
          assert.isTrue(
            biomeBoundary.has(biomeRule),
            `${handler.id} missing Biome rule ${biomeRule} in typescript-boundary`,
          )
        }
        for (const oxlintRule of handler.oxlint) {
          if (
            OXLINT_ALIAS_RULES.has(oxlintRule) ||
            OXLINT_HANDLER_MATCH_NOT_SHIPPED.has(oxlintRule)
          ) {
            continue
          }
          const enabled =
            oxlintBoundary.has(oxlintRule) ||
            (OXLINT_TYPE_AWARE_ONLY_RULES.has(oxlintRule) && oxlintTypeAware.has(oxlintRule))
          assert.isTrue(enabled, `${handler.id} missing Oxlint rule ${oxlintRule}`)
        }
      }

      assertBiomeOnlyHandlersEnabled(handlers, biomeBoundary, "typescript-boundary")
      assertOxlintOnlyHandlersEnabled(
        handlers,
        oxlintBoundary,
        oxlintTypeAware,
        "typescript-boundary",
      )
      assertConfigRulesClaimed(handlers, biomeBoundary, "typescript-boundary Biome")
      assertConfigRulesClaimed(handlers, oxlintBoundary, "typescript-boundary Oxlint")
      assertConfigRulesClaimed(handlers, oxlintTypeAware, "typescript-boundary Oxlint typeAware")

      const coreFromManifest = sorted(manifest.plugins.presets["anti-slop"])
      const coreFromOxlint = sorted(
        [...oxlintAntiSlop]
          .filter((rule) => rule.startsWith("anti-slop/"))
          .map((rule) => rule.slice("anti-slop/".length)),
      )
      assert.deepStrictEqual(coreFromManifest, coreFromOxlint)

      const coreHandlerIds = sorted(
        presets
          .antiSlop()
          .handlers.filter((handler) => handler.id.startsWith("anti-slop/"))
          .map((handler) => handler.id.slice("anti-slop/".length)),
      )
      assert.deepStrictEqual(coreHandlerIds, coreFromManifest)
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect(
    "keeps package exports aligned with biome-manifest configs and oxlint JSON presets",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const manifest = yield* decodeManifest(
          yield* fs.readFileString(path.join(PACKAGE_ROOT_DIR, "biome-manifest.json")),
        )
        const pkg = yield* decodePackageJson(
          yield* fs.readFileString(path.join(PACKAGE_ROOT_DIR, "package.json")),
        )

        const manifestConfigs = sorted(Object.keys(manifest.configs[0] ?? {}))
        const biomeExports = sorted(
          Object.keys(pkg.exports)
            .filter((key) => key.startsWith("./biome/"))
            .map((key) => key.slice("./biome/".length)),
        )
        assert.deepStrictEqual(biomeExports, manifestConfigs)

        const oxlintJsonExports = [
          "anti-slop",
          "architecture",
          "react",
          "type-aware",
          "typescript-boundary",
        ] as const
        for (const name of oxlintJsonExports) {
          assert.isTrue(
            Predicate.hasProperty(pkg.exports, `./oxlint/${name}`),
            `missing package export ./oxlint/${name}`,
          )
          yield* decodeOxlintJson(
            yield* fs.readFileString(path.join(PACKAGE_ROOT_DIR, `tools/oxlint/${name}.json`)),
          )
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  )
})
