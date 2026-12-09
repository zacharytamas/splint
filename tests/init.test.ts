import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem, Layer, Path, Schema } from "effect"
import { loadSplintConfig } from "../src/configLoader.js"
import { formatInitReport, formatInitReportJson, InitReport, runInit } from "../src/init.js"
import { LinterService } from "../src/services/LinterService.js"

const decodeInitJson = Schema.decodeUnknownEffect(Schema.fromJsonString(InitReport))

describe("splint init", () => {
  it.effect(
    "scaffolds loadable splint.config.ts for ESM repos, .mts for CJS repos, supports dry-run/force, and safely merges .claude/settings.json",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path

          // 1. ESM repo with pnpm-lock.yaml
          const esmDir = yield* fs.makeTempDirectoryScoped({ prefix: "splint-init-esm-" })
          yield* fs.makeDirectory(path.join(esmDir, ".git"), { recursive: true })
          yield* fs.writeFileString(
            path.join(esmDir, "package.json"),
            JSON.stringify({ name: "esm-app", type: "module" }, null, 2),
          )
          yield* fs.writeFileString(path.join(esmDir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n")

          const esmLayer = LinterService.layerMock([], ["biome"]).pipe(
            Layer.provideMerge(NodeServices.layer),
          )

          // Dry run writes nothing
          const dryReport = yield* runInit(esmDir, { dryRun: true, claudeHook: true }).pipe(
            Effect.provide(esmLayer),
          )
          assert.strictEqual(dryReport.dryRun, true)
          assert.strictEqual(dryReport.packageManager, "pnpm")
          assert.strictEqual(dryReport.files[0]?.action, "would-create")
          assert.strictEqual(dryReport.files[1]?.action, "would-create")
          assert.isFalse(yield* fs.exists(path.join(esmDir, "splint.config.ts")))
          assert.isFalse(yield* fs.exists(path.join(esmDir, ".claude", "settings.json")))

          // Real init creates loadable splint.config.ts
          const created = yield* runInit(esmDir, { preset: "anti-slop" }).pipe(
            Effect.provide(esmLayer),
          )
          assert.strictEqual(created.files[0]?.action, "created")
          assert.strictEqual(created.files[0]?.path, path.join(esmDir, "splint.config.ts"))
          const loaded = yield* loadSplintConfig(esmDir)
          assert.strictEqual(loaded.configPath, path.join(esmDir, "splint.config.ts"))
          assert.strictEqual(loaded.config.presets?.[0]?.name, "all")

          // Second run without --force skips existing config
          const skipped = yield* runInit(esmDir).pipe(Effect.provide(esmLayer))
          assert.strictEqual(skipped.files[0]?.action, "skipped-exists")

          // --force overwrites with chosen preset
          const overwritten = yield* runInit(esmDir, {
            preset: "anti-slop-strict",
            force: true,
          }).pipe(Effect.provide(esmLayer))
          assert.strictEqual(overwritten.files[0]?.action, "overwritten")
          const contentAfterForce = yield* fs.readFileString(path.join(esmDir, "splint.config.ts"))
          assert.isTrue(contentAfterForce.includes("presets.antiSlopStrict()"))
          assert.isFalse(contentAfterForce.includes("\n  presets:"))

          // --claude-hook preserves existing keys, PreToolUse hooks, AND prompt-type Stop hooks (no `command` field)
          yield* fs.makeDirectory(path.join(esmDir, ".claude"), { recursive: true })
          const settingsPath = path.join(esmDir, ".claude", "settings.json")
          yield* fs.writeFileString(
            settingsPath,
            JSON.stringify(
              {
                permissions: { allow: ["Read"] },
                hooks: {
                  PreToolUse: [{ hooks: [{ type: "command", command: "echo pre" }] }],
                  Stop: [
                    { hooks: [{ type: "prompt", prompt: "Check git diff before finishing." }] },
                  ],
                },
              },
              null,
              2,
            ),
          )

          const withHook = yield* runInit(esmDir, { claudeHook: true }).pipe(
            Effect.provide(esmLayer),
          )
          const hookFile = withHook.files.find((f) => f.path === settingsPath)
          assert.strictEqual(hookFile?.action, "updated")
          const mergedRaw = yield* fs.readFileString(settingsPath)
          assert.isTrue(mergedRaw.includes('"permissions"'))
          assert.isTrue(mergedRaw.includes('"PreToolUse"'))
          assert.isTrue(mergedRaw.includes('"type": "prompt"'))
          assert.isTrue(mergedRaw.includes("Check git diff before finishing."))
          assert.isTrue(
            mergedRaw.includes("pnpm exec splint check . --changed --diff --hook claude"),
          )

          // Idempotent on re-run
          const hookAgain = yield* runInit(esmDir, { claudeHook: true }).pipe(
            Effect.provide(esmLayer),
          )
          assert.strictEqual(
            hookAgain.files.find((f) => f.path === settingsPath)?.action,
            "already-configured",
          )

          // Distinguishes JSON syntax errors from settings structure mismatches
          const badJsonDir = yield* fs.makeTempDirectoryScoped({ prefix: "splint-init-badjson-" })
          yield* fs.makeDirectory(path.join(badJsonDir, ".claude"), { recursive: true })
          yield* fs.writeFileString(path.join(badJsonDir, ".claude", "settings.json"), "{not json")
          const syntaxErr = yield* runInit(badJsonDir, { claudeHook: true }).pipe(
            Effect.provide(esmLayer),
            Effect.match({ onFailure: (err) => err.message, onSuccess: () => "" }),
          )
          assert.isTrue(syntaxErr.includes("Invalid JSON syntax"))

          yield* fs.writeFileString(
            path.join(badJsonDir, ".claude", "settings.json"),
            JSON.stringify({ hooks: { Stop: "not-an-array" } }),
          )
          const schemaErr = yield* runInit(badJsonDir, { claudeHook: true }).pipe(
            Effect.provide(esmLayer),
            Effect.match({ onFailure: (err) => err.message, onSuccess: () => "" }),
          )
          assert.isTrue(schemaErr.includes("Unexpected settings structure"))

          // Formatter & JSON round-trip
          const text = formatInitReport(withHook)
          assert.isTrue(text.includes("SPLINT INIT"))
          assert.isTrue(text.includes("Next steps:"))
          const decoded = yield* decodeInitJson(formatInitReportJson(withHook))
          assert.strictEqual(decoded.packageManager, "pnpm")

          // 2. CommonJS repo without `"type": "module"` creates splint.config.mts & uses matching Oxlint helper when no linter detected
          const cjsDir = yield* fs.makeTempDirectoryScoped({ prefix: "splint-init-cjs-" })
          yield* fs.makeDirectory(path.join(cjsDir, ".git"), { recursive: true })
          yield* fs.writeFileString(
            path.join(cjsDir, "package.json"),
            JSON.stringify({ name: "cjs-app" }, null, 2),
          )
          const noLinterLayer = LinterService.layerMock([], []).pipe(
            Layer.provideMerge(NodeServices.layer),
          )
          const cjsReport = yield* runInit(cjsDir, { preset: "typescript-boundary" }).pipe(
            Effect.provide(noLinterLayer),
          )
          assert.strictEqual(cjsReport.files[0]?.path, path.join(cjsDir, "splint.config.mts"))
          assert.isTrue(
            cjsReport.nextSteps.some((step) => step.includes("oxlintConfigs.typescriptBoundary()")),
          )
          const loadedCjs = yield* loadSplintConfig(cjsDir)
          assert.strictEqual(loadedCjs.configPath, path.join(cjsDir, "splint.config.mts"))
          assert.strictEqual(loadedCjs.config.presets?.[0]?.name, "all")

          // 3. Monorepo subdir skips when ancestor config exists and writes .claude/settings.json at git root
          const monoPkgDir = path.join(esmDir, "packages", "api")
          yield* fs.makeDirectory(monoPkgDir, { recursive: true })
          const monoReport = yield* runInit(monoPkgDir, { claudeHook: true }).pipe(
            Effect.provide(esmLayer),
          )
          assert.strictEqual(monoReport.files[0]?.action, "skipped-exists")
          assert.strictEqual(monoReport.files[0]?.path, path.join(esmDir, "splint.config.ts"))
          assert.isTrue(monoReport.files[0]?.note?.includes("Inherited from ancestor") === true)
          assert.strictEqual(
            monoReport.files[1]?.path,
            path.join(esmDir, ".claude", "settings.json"),
          )
          assert.strictEqual(monoReport.files[1]?.action, "already-configured")

          // 4. Monorepo subdir with NO root config targets that package path in the root .claude/settings.json hook
          const monoNoRootDir = yield* fs.makeTempDirectoryScoped({
            prefix: "splint-init-monorepo-pkg-",
          })
          yield* fs.makeDirectory(path.join(monoNoRootDir, ".git"), { recursive: true })
          yield* fs.writeFileString(
            path.join(monoNoRootDir, "pnpm-lock.yaml"),
            "lockfileVersion: '9.0'\n",
          )
          const isolatedPkgDir = path.join(monoNoRootDir, "packages", "api")
          yield* fs.makeDirectory(isolatedPkgDir, { recursive: true })
          yield* fs.writeFileString(
            path.join(isolatedPkgDir, "package.json"),
            JSON.stringify({ name: "@mono/api", type: "module" }, null, 2),
          )
          const pkgInitReport = yield* runInit(isolatedPkgDir, { claudeHook: true }).pipe(
            Effect.provide(esmLayer),
          )
          assert.strictEqual(pkgInitReport.files[0]?.action, "created")
          assert.strictEqual(
            pkgInitReport.files[0]?.path,
            path.join(isolatedPkgDir, "splint.config.ts"),
          )
          const monoSettingsPath = path.join(monoNoRootDir, ".claude", "settings.json")
          assert.strictEqual(pkgInitReport.files[1]?.path, monoSettingsPath)
          assert.strictEqual(pkgInitReport.files[1]?.action, "created")
          const monoSettingsRaw = yield* fs.readFileString(monoSettingsPath)
          assert.isTrue(
            monoSettingsRaw.includes(
              "pnpm exec splint check packages/api --changed --diff --hook claude",
            ),
          )

          // Re-running init on a second sibling package (`packages/web`) adds a second hook instead of reporting already-configured
          const siblingPkgDir = path.join(monoNoRootDir, "packages", "web")
          yield* fs.makeDirectory(siblingPkgDir, { recursive: true })
          yield* fs.writeFileString(
            path.join(siblingPkgDir, "package.json"),
            JSON.stringify({ name: "@mono/web", type: "module" }, null, 2),
          )
          const siblingReport = yield* runInit(siblingPkgDir, { claudeHook: true }).pipe(
            Effect.provide(esmLayer),
          )
          assert.strictEqual(siblingReport.files[1]?.action, "updated")
          const multiPkgSettingsRaw = yield* fs.readFileString(monoSettingsPath)
          assert.isTrue(
            multiPkgSettingsRaw.includes(
              "pnpm exec splint check packages/api --changed --diff --hook claude",
            ),
          )
          assert.isTrue(
            multiPkgSettingsRaw.includes(
              "pnpm exec splint check packages/web --changed --diff --hook claude",
            ),
          )

          // 5. Initializing a nested subdir (`packages/api/src`) that inherits an intermediate package config
          // targets the inherited config's directory (`packages/api`), not `.`.
          yield* fs.remove(monoSettingsPath)
          const nestedSrcDir = path.join(isolatedPkgDir, "src")
          yield* fs.makeDirectory(nestedSrcDir, { recursive: true })
          const nestedReport = yield* runInit(nestedSrcDir, { claudeHook: true }).pipe(
            Effect.provide(esmLayer),
          )
          assert.strictEqual(nestedReport.files[0]?.action, "skipped-exists")
          assert.strictEqual(
            nestedReport.files[0]?.path,
            path.join(isolatedPkgDir, "splint.config.ts"),
          )
          const nestedSettingsRaw = yield* fs.readFileString(monoSettingsPath)
          assert.isTrue(
            nestedSettingsRaw.includes(
              "pnpm exec splint check packages/api --changed --diff --hook claude",
            ),
          )

          // 6. Shell-escapes package paths containing shell metacharacters or quotes
          yield* fs.remove(monoSettingsPath)
          const specialPkgDir = path.join(monoNoRootDir, "packages", "app(web)'s $dir")
          yield* fs.makeDirectory(specialPkgDir, { recursive: true })
          yield* fs.writeFileString(
            path.join(specialPkgDir, "package.json"),
            JSON.stringify({ name: "special-pkg", type: "module" }, null, 2),
          )
          yield* runInit(specialPkgDir, { claudeHook: true }).pipe(Effect.provide(esmLayer))
          const specialSettingsRaw = yield* fs.readFileString(monoSettingsPath)
          assert.isTrue(
            specialSettingsRaw.includes(
              "pnpm exec splint check 'packages/app(web)'\\\\''s $dir' --changed --diff --hook claude",
            ),
          )
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  )
})
