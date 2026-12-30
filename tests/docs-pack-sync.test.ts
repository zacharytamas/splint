import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem, Path, Predicate, Schema } from "effect"
import { presets } from "../src/presets/antiSlop.js"
import { PACKAGE_ROOT_DIR } from "../src/services/ProcessRunner.js"

const PackageJsonSchema = Schema.Struct({
  exports: Schema.Record(Schema.String, Schema.Unknown),
})

const decodePackageJson = Schema.decodeUnknownEffect(Schema.fromJsonString(PackageJsonSchema))

const extractQuotedStrings = (block: string): ReadonlyArray<string> =>
  [...block.matchAll(/"([^"]+)"/g)].flatMap((match) => {
    const value = match[1]
    return value === undefined ? [] : [value]
  })

const parseRequiredPackedFiles = (source: string): ReadonlyArray<string> => {
  const match = /const REQUIRED_PACKED_FILES = \[([\s\S]*?)\]/.exec(source)
  assert.isTrue(match !== null, "REQUIRED_PACKED_FILES array missing from scripts/verify-pack.mjs")
  const block = match?.[1]
  assert.isTrue(Predicate.isString(block), "REQUIRED_PACKED_FILES body missing")
  return extractQuotedStrings(block ?? "")
}

const exportTargetPath = (value: unknown): string | null => {
  if (Predicate.isString(value) && value.endsWith(".json")) {
    return value.replace(/^\.\//, "")
  }
  if (Predicate.isObject(value) && Predicate.hasProperty(value, "default")) {
    const defaultExport = value.default
    if (Predicate.isString(defaultExport) && defaultExport.endsWith(".json")) {
      return defaultExport.replace(/^\.\//, "")
    }
  }
  return null
}

describe("docs and pack inventory sync", () => {
  it.effect("lists every built-in handler id and preset factory in docs/rules.md", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const rulesDoc = yield* fs.readFileString(path.join(PACKAGE_ROOT_DIR, "docs/rules.md"))
      const handlers = presets.all().handlers
      const ids = [...new Set(handlers.map((handler) => handler.id))]

      assert.strictEqual(handlers.length, 51)
      assert.isTrue(
        rulesDoc.includes(`all ${handlers.length} built-in rule handlers`) ||
          rulesDoc.includes(`All ${handlers.length} built-in handlers`),
        `docs/rules.md must mention the live handler count (${handlers.length})`,
      )

      for (const id of ids) {
        assert.isTrue(rulesDoc.includes(`\`${id}\``), `docs/rules.md missing handler id \`${id}\``)
      }

      for (const factory of Object.keys(presets)) {
        assert.isTrue(
          rulesDoc.includes(`\`presets.${factory}()\``),
          `docs/rules.md missing \`presets.${factory}()\``,
        )
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect("keeps README preset overview and handler count aligned with presets.*", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const readme = yield* fs.readFileString(path.join(PACKAGE_ROOT_DIR, "README.md"))
      const handlerCount = presets.all().handlers.length

      assert.isTrue(
        readme.includes(`All ${handlerCount} built-in rule handlers`),
        `README.md must mention All ${handlerCount} built-in rule handlers`,
      )
      assert.isTrue(readme.includes("`presets.all()`"), "README.md missing `presets.all()`")

      for (const preset of [
        presets.typescriptBoundary(),
        presets.antiSlop(),
        presets.antiSlopStrict(),
        presets.architecture(),
        presets.react(),
      ]) {
        assert.isTrue(
          readme.includes(`\`${preset.name}\``),
          `README.md missing preset slug \`${preset.name}\``,
        )
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect("requires every published biome/oxlint JSON export in REQUIRED_PACKED_FILES", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const pkg = yield* decodePackageJson(
        yield* fs.readFileString(path.join(PACKAGE_ROOT_DIR, "package.json")),
      )
      const verifyPackSource = yield* fs.readFileString(
        path.join(PACKAGE_ROOT_DIR, "scripts/verify-pack.mjs"),
      )
      const required = new Set(parseRequiredPackedFiles(verifyPackSource))

      const jsonExportTargets: Array<string> = []
      for (const [exportPath, target] of Object.entries(pkg.exports)) {
        if (
          !(
            exportPath === "./biome" ||
            exportPath.startsWith("./biome/") ||
            exportPath.startsWith("./oxlint/")
          )
        ) {
          continue
        }
        const normalized = exportTargetPath(target)
        if (normalized !== null) {
          jsonExportTargets.push(normalized)
        }
      }

      assert.isTrue(jsonExportTargets.length > 0, "expected biome/oxlint JSON exports")
      for (const target of jsonExportTargets) {
        assert.isTrue(
          required.has(target),
          `scripts/verify-pack.mjs REQUIRED_PACKED_FILES missing published export ${target}`,
        )
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
