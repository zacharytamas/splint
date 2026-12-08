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
          assert.strictEqual(loaded.config.presets?.[0]?.name, "anti-slop")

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

          // --claude-hook preserves existing keys and hooks in .claude/settings.json and is idempotent
          yield* fs.makeDirectory(path.join(esmDir, ".claude"), { recursive: true })
          const settingsPath = path.join(esmDir, ".claude", "settings.json")
          yield* fs.writeFileString(
            settingsPath,
            JSON.stringify(
              {
                permissions: { allow: ["Read"] },
                hooks: {
                  PreToolUse: [{ hooks: [{ type: "command", command: "echo pre" }] }],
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

          // Formatter & JSON round-trip
          const text = formatInitReport(withHook)
          assert.isTrue(text.includes("SPLINT INIT"))
          assert.isTrue(text.includes("Next steps:"))
          const decoded = yield* decodeInitJson(formatInitReportJson(withHook))
          assert.strictEqual(decoded.packageManager, "pnpm")

          // 2. CommonJS repo without `"type": "module"` creates splint.config.mts
          const cjsDir = yield* fs.makeTempDirectoryScoped({ prefix: "splint-init-cjs-" })
          yield* fs.makeDirectory(path.join(cjsDir, ".git"), { recursive: true })
          yield* fs.writeFileString(
            path.join(cjsDir, "package.json"),
            JSON.stringify({ name: "cjs-app" }, null, 2),
          )
          const cjsReport = yield* runInit(cjsDir, { preset: "typescript-boundary" }).pipe(
            Effect.provide(esmLayer),
          )
          assert.strictEqual(cjsReport.files[0]?.path, path.join(cjsDir, "splint.config.mts"))
          const loadedCjs = yield* loadSplintConfig(cjsDir)
          assert.strictEqual(loadedCjs.configPath, path.join(cjsDir, "splint.config.mts"))
          assert.strictEqual(loadedCjs.config.presets?.[0]?.name, "typescript-boundary")
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  )
})
