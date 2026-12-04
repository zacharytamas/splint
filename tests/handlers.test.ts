import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem, Path } from "effect"
import { loadSplintConfig, parseExcludePatterns } from "../src/configLoader.js"
import {
  type DiagnosticInput,
  defineConfig,
  defineHandler,
  deriveFallbackRuleId,
  evidence,
  matchesPathPattern,
  planDiagnostic,
  planDiagnosticEffect,
  resolveHandlers,
} from "../src/handlers.js"
import { presets } from "../src/presets/antiSlop.js"
import { parseUnifiedDiffLines, rangeOverlaps } from "../src/services/GitDiffService.js"

const sampleDiag = (overrides?: Partial<DiagnosticInput>): DiagnosticInput => ({
  filePath: "src/turn.ts",
  absolutePath: "/repo/src/turn.ts",
  line: 10,
  column: 5,
  endLine: 10,
  endColumn: 25,
  category: "lint/nursery/noUnsafeTypeAssertion",
  severity: "error",
  message: "Avoid unsafe type assertions.",
  sourceLine: "return x as Foo",
  linter: "biome",
  help: null,
  ...overrides,
})

describe("handlers, config loading, and git diff parsing", () => {
  it.effect("matches user handlers before presets and supports programmatic skip via null", () =>
    Effect.sync(() => {
      const config = defineConfig({
        presets: [presets.antiSlop()],
        handlers: [
          defineHandler({
            id: "repo/exempt-untrusted",
            match: { category: "plugin", message: "`typeof`" },
            include: ["src/untrusted.ts"],
            plan: () => null,
          }),
          defineHandler({
            id: "repo/custom-cast",
            match: "lint/nursery/noUnsafeTypeAssertion",
            weight: 5,
            plan: () => ({
              intent: "Custom repo rule",
              evidence: [evidence.symbol("src/schemas.ts", "Order")],
            }),
          }),
        ],
      })

      const handlers = resolveHandlers(config)

      const skipped = planDiagnostic(
        sampleDiag({
          filePath: "src/untrusted.ts",
          category: "plugin",
          message: "A `typeof` check narrows a representation without establishing its contract.",
        }),
        handlers,
      )
      assert.strictEqual(skipped, "skip")

      const overridden = planDiagnostic(sampleDiag(), handlers)
      assert.notStrictEqual(overridden, "skip")
      if (overridden !== "skip") {
        assert.strictEqual(overridden.handlerId, "repo/custom-cast")
        assert.strictEqual(overridden.weight, 5)
        assert.strictEqual(overridden.plan.evidence?.[0]?._tag, "Symbol")
      }

      const fallback = planDiagnostic(
        sampleDiag({
          category: "lint/style/noRestrictedImports",
          message: "Do not import node:fs directly.",
        }),
        handlers,
      )
      assert.notStrictEqual(fallback, "skip")
      if (fallback !== "skip") {
        assert.strictEqual(fallback.handlerId, "lint/style/noRestrictedImports")
        assert.strictEqual(fallback.plan.evidence?.length, 1)
        assert.strictEqual(fallback.plan.evidence?.[0]?._tag, "EnclosingSymbol")
      }
    }),
  )

  it.effect("matches path globs, directory prefixes, and parses comma-separated excludes", () =>
    Effect.sync(() => {
      assert.isTrue(matchesPathPattern("packages/runtime/scripts/probe.ts", "**/scripts/**"))
      assert.isTrue(
        matchesPathPattern("packages/runtime/scripts/probe.ts", "packages/runtime/scripts/"),
      )
      assert.isFalse(matchesPathPattern("packages/runtime/src/turn.ts", "**/scripts/**"))
      assert.deepStrictEqual(parseExcludePatterns(["a/, b/**", "c.ts"]), ["a/", "b/**", "c.ts"])
    }),
  )

  it.effect("loads a TypeScript splint.config.ts dynamically via tsImport", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "splint-cfg-test-" })

        yield* fs.writeFileString(
          path.join(dir, "splint.config.ts"),
          [
            "export default {",
            '  exclude: ["**/scripts/**"],',
            "  handlers: [",
            "    {",
            '      id: "custom/platform-import",',
            '      match: "lint/style/noRestrictedImports",',
            "      weight: 4,",
            "      plan: () => ({",
            '        intent: "Use #platform adapter",',
            '        evidence: [{ _tag: "ModuleExports", filePath: "src/platform.ts" }],',
            "      }),",
            "    },",
            "  ],",
            "}",
          ].join("\n"),
        )

        const loaded = yield* loadSplintConfig(dir)
        assert.isNotNull(loaded.configPath)
        assert.deepStrictEqual(loaded.config.exclude, ["**/scripts/**"])
        assert.strictEqual(loaded.config.handlers?.length, 1)
        assert.strictEqual(loaded.config.handlers?.[0]?.id, "custom/platform-import")
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('resolves bare `import ... from "splint"` in an external ESM repo config', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "splint-bare-import-" })

        yield* fs.writeFileString(
          path.join(dir, "package.json"),
          JSON.stringify({ type: "module" }),
        )
        yield* fs.writeFileString(
          path.join(dir, "splint.config.ts"),
          [
            'import { defineConfig, evidence, presets } from "@zacharytamas/splint"',
            "export default defineConfig({",
            "  presets: [presets.typescriptBoundary()],",
            "  handlers: [",
            "    {",
            '      id: "ext/custom",',
            '      match: "lint/style/noRestrictedImports",',
            "      plan: () => ({ evidence: [evidence.enclosingSymbol()] }),",
            "    },",
            "  ],",
            "})",
          ].join("\n"),
        )

        const loaded = yield* loadSplintConfig(dir)
        assert.strictEqual(loaded.config.handlers?.[0]?.id, "ext/custom")
        assert.strictEqual(loaded.config.presets?.[0]?.name, "typescript-boundary")
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect("rejects invalid handler matchers and wraps throwing plan() in ConfigError", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "splint-bad-cfg-" })

        yield* fs.writeFileString(
          path.join(dir, "splint.config.ts"),
          'export default { handlers: [{ id: "bad", match: 123, plan: () => ({}) }] }\n',
        )

        const badCfgTag = yield* loadSplintConfig(dir).pipe(
          Effect.match({
            onFailure: (err) => err._tag,
            onSuccess: () => "ok",
          }),
        )
        assert.strictEqual(badCfgTag, "ConfigError")

        const typoDir = yield* fs.makeTempDirectoryScoped({ prefix: "splint-typo-cfg-" })
        yield* fs.writeFileString(
          path.join(typoDir, "splint.config.ts"),
          "export default { extends: [] }\n",
        )
        const typoMsg = yield* loadSplintConfig(typoDir).pipe(
          Effect.match({
            onFailure: (err) => err.message,
            onSuccess: () => "ok",
          }),
        )
        assert.isTrue(typoMsg.includes("Unknown config key"))
        assert.isTrue(typoMsg.includes('Did you mean "presets"'))

        const throwingHandler = defineHandler({
          id: "repo/exploding-handler",
          match: "lint/nursery/noUnsafeTypeAssertion",
          plan: () => {
            throw new Error("boom")
          },
        })
        const errMsg = yield* planDiagnosticEffect(
          sampleDiag(),
          [throwingHandler],
          "splint.config.ts",
        ).pipe(
          Effect.match({
            onFailure: (err) => err.message,
            onSuccess: () => "ok",
          }),
        )
        assert.isTrue(errMsg.includes("repo/exploding-handler"))
        assert.isTrue(errMsg.includes("boom"))

        const idA = deriveFallbackRuleId("plugin", "First custom GritQL rule message")
        const idB = deriveFallbackRuleId("plugin", "Second custom GritQL rule message")
        assert.notStrictEqual(idA, idB)
        assert.isTrue(idA.startsWith("plugin/"))
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect("parses unified git diff hunks and detects enclosing symbol overlap", () =>
    Effect.sync(() => {
      const diff = [
        "diff --git a/src/turn.ts b/src/turn.ts",
        "index 1111111..2222222 100644",
        "--- a/src/turn.ts",
        "+++ b/src/turn.ts",
        "@@ -10,0 +11,3 @@ export function foo() {",
        "+const a = 1",
        "+const b = 2",
        "+const c = 3",
        "@@ -40,2 +43 @@ export function bar() {",
        "-old",
        "+new",
      ].join("\n")

      const byFile = parseUnifiedDiffLines(diff)
      const ranges = byFile.get("src/turn.ts") ?? []
      assert.deepStrictEqual(ranges, [
        { startLine: 11, endLine: 13 },
        { startLine: 43, endLine: 43 },
      ])
      assert.isTrue(rangeOverlaps(8, 20, ranges))
      assert.isFalse(rangeOverlaps(21, 39, ranges))
      assert.isTrue(rangeOverlaps(40, 50, ranges))
    }),
  )
})
