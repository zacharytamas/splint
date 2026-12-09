#!/usr/bin/env node
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import zlib from "node:zlib"
import { Predicate } from "effect"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

const REQUIRED_PACKED_FILES = [
  "package.json",
  "README.md",
  "LICENSE",
  "CHANGELOG.md",
  "biome-manifest.json",
  "dist/cli.js",
  "dist/index.js",
  "dist/index.d.ts",
  "dist/oxlint/plugin.js",
  "dist/oxlint/plugin.d.ts",
  "dist/oxlint/configs.js",
  "dist/oxlint/configs.d.ts",
  "tools/codegraph/enrich-worker.mjs",
  "tools/biome/anti-slop/preset.json",
  "tools/biome/anti-slop/strict.json",
  "tools/biome/architecture/preset.json",
  "tools/biome/react/preset.json",
  "tools/biome/typescript-boundary/preset.json",
  "tools/oxlint/anti-slop.json",
  "tools/oxlint/architecture.json",
  "tools/oxlint/react.json",
  "tools/oxlint/type-aware.json",
  "tools/oxlint/typescript-boundary.json",
]

const FORBIDDEN_PACKED_PREFIXES = [
  "src/",
  "tests/",
  "fixtures/",
  "scripts/",
  ".changeset/",
  ".github/",
  ".githooks/",
  ".codegraph/",
]

const FORBIDDEN_PACKED_FILES = new Set([
  "tsconfig.json",
  "tsconfig.build.json",
  "vitest.config.ts",
  "biome.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "AGENTS.md",
  "RELEASING.md",
])

const assert = (condition, message) => {
  if (!condition) {
    throw new Error(message)
  }
}

const runStep = (label, command, args, options = {}) => {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? REPO_ROOT,
    encoding: "utf8",
    stdio: options.capture ? "pipe" : "inherit",
    env: options.env ?? process.env,
  })
  if (result.error) {
    throw new Error(`${label} failed to spawn (${command}): ${result.error.message}`)
  }
  if (result.status !== 0) {
    const details = options.capture
      ? [result.stdout, result.stderr].filter(Boolean).join("\n").trim()
      : ""
    throw new Error(
      `${label} exited with code ${result.status}${details.length > 0 ? `\n${details}` : ""}`,
    )
  }
  return result
}

const collectExportTargets = (value, out = []) => {
  if (Predicate.isString(value)) {
    out.push(value)
    return out
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectExportTargets(item, out)
    }
    return out
  }
  if (Predicate.isObject(value)) {
    for (const nested of Object.values(value)) {
      collectExportTargets(nested, out)
    }
  }
  return out
}

const listFilesRecursive = (dir, prefix = "") => {
  const entries = fs.readdirSync(dir, { withFileTypes: true })
  const files = []
  for (const entry of entries) {
    const rel = prefix.length > 0 ? `${prefix}/${entry.name}` : entry.name
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      files.push(...listFilesRecursive(full, rel))
    } else {
      files.push(rel)
    }
  }
  return files
}

const readTarString = (buf, start, length) => {
  const slice = buf.subarray(start, start + length)
  const nullIdx = slice.indexOf(0)
  return slice.subarray(0, nullIdx === -1 ? slice.length : nullIdx).toString("utf8")
}

const parsePaxPath = (paxText) => {
  let pos = 0
  while (pos < paxText.length) {
    const spaceIdx = paxText.indexOf(" ", pos)
    if (spaceIdx === -1) break
    const recordLen = Number.parseInt(paxText.slice(pos, spaceIdx), 10)
    if (!Number.isFinite(recordLen) || recordLen <= 0) break
    const record = paxText.slice(spaceIdx + 1, pos + recordLen).replace(/\n$/, "")
    if (record.startsWith("path=")) {
      return record.slice("path=".length)
    }
    pos += recordLen
  }
  return null
}

const extractTgz = (tarballPath, destDir) => {
  const tarBuf = zlib.gunzipSync(fs.readFileSync(tarballPath))
  let offset = 0
  let pendingPaxPath = null
  let pendingLongName = null

  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512)
    offset += 512

    if (header.every((byte) => byte === 0)) {
      break
    }

    const rawName = readTarString(header, 0, 100)
    const rawPrefix = readTarString(header, 345, 155)
    const modeStr = readTarString(header, 100, 8).trim()
    const sizeStr = readTarString(header, 124, 12).trim()
    const typeFlag = String.fromCharCode(header[156] ?? 0)
    const mode = Number.parseInt(modeStr, 8) || 0o644
    const size = Number.parseInt(sizeStr, 8) || 0
    const content = tarBuf.subarray(offset, offset + size)
    offset += Math.ceil(size / 512) * 512

    if (typeFlag === "x") {
      pendingPaxPath = parsePaxPath(content.toString("utf8"))
      continue
    }
    if (typeFlag === "L") {
      pendingLongName = content.toString("utf8").replace(/\0+$/, "")
      continue
    }

    const entryPath =
      pendingLongName ??
      pendingPaxPath ??
      (rawPrefix.length > 0 ? `${rawPrefix}/${rawName}` : rawName)
    pendingPaxPath = null
    pendingLongName = null

    if (typeFlag === "g" || typeFlag === "5" || entryPath.length === 0) {
      continue
    }
    if (typeFlag !== "0" && typeFlag !== "\0") {
      continue
    }

    const outPath = path.resolve(destDir, entryPath)
    assert(
      outPath.startsWith(`${path.resolve(destDir)}${path.sep}`),
      `Unsafe tar entry path: ${entryPath}`,
    )
    fs.mkdirSync(path.dirname(outPath), { recursive: true })
    fs.writeFileSync(outPath, content, { mode })
  }
}

const normalizeRelative = (target) => target.replace(/^\.\//, "")

const pnpmBin = process.platform === "win32" ? "pnpm.cmd" : "pnpm"

const localBin = (name) =>
  path.join(REPO_ROOT, "node_modules", ".bin", process.platform === "win32" ? `${name}.cmd` : name)

const main = () => {
  const pkgRaw = fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")
  const pkg = JSON.parse(pkgRaw)
  assert(
    Predicate.isObject(pkg) && Predicate.isString(pkg.name) && Predicate.isString(pkg.version),
    "Invalid root package.json",
  )

  const builtCli = path.join(REPO_ROOT, "dist", "cli.js")
  assert(
    fs.existsSync(builtCli),
    "Missing dist/cli.js — run `pnpm build` before `pnpm verify:pack`.",
  )

  console.log("1/5 Running publint --strict...")
  runStep("publint", localBin("publint"), ["--strict"])

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "splint-verify-pack-"))
  try {
    console.log("2/5 Packing npm tarball...")
    runStep(
      "pnpm pack",
      pnpmBin,
      ["--config.ignore-scripts=true", "pack", "--pack-destination", tmpDir],
      { capture: true },
    )

    const tarballs = fs.readdirSync(tmpDir).filter((name) => name.endsWith(".tgz"))
    assert(
      tarballs.length === 1,
      `Expected 1 packed tarball in ${tmpDir}, found ${tarballs.length}`,
    )
    const tarballPath = path.join(tmpDir, tarballs[0])
    const tarballSizeKb = (fs.statSync(tarballPath).size / 1024).toFixed(1)

    console.log(`3/5 Running @arethetypeswrong/cli on ${tarballs[0]} (${tarballSizeKb} kB)...`)
    runStep("attw", localBin("attw"), [tarballPath, "--profile", "esm-only"])

    console.log("4/5 Auditing packed tarball contents, exports, and linter presets...")
    const extractDir = path.join(tmpDir, "extracted")
    fs.mkdirSync(extractDir, { recursive: true })
    extractTgz(tarballPath, extractDir)

    const packedRoot = path.join(extractDir, "package")
    assert(fs.existsSync(packedRoot), "Extracted tarball did not contain a `package/` directory")

    const packedFiles = listFilesRecursive(packedRoot).sort()
    const packedSet = new Set(packedFiles)

    for (const required of REQUIRED_PACKED_FILES) {
      assert(packedSet.has(required), `Required file missing from npm tarball: ${required}`)
    }

    for (const file of packedFiles) {
      assert(!FORBIDDEN_PACKED_FILES.has(file), `Internal file leaked into npm tarball: ${file}`)
      for (const prefix of FORBIDDEN_PACKED_PREFIXES) {
        assert(!file.startsWith(prefix), `Internal directory file leaked into npm tarball: ${file}`)
      }
    }

    const packedPkg = JSON.parse(fs.readFileSync(path.join(packedRoot, "package.json"), "utf8"))
    const exportTargets = collectExportTargets(packedPkg.exports)
    for (const target of exportTargets) {
      const normalized = normalizeRelative(target)
      assert(
        packedSet.has(normalized),
        `package.json export target missing from tarball: ${target}`,
      )
    }

    const binTargets = collectExportTargets(packedPkg.bin)
    for (const target of binTargets) {
      const normalized = normalizeRelative(target)
      assert(packedSet.has(normalized), `package.json bin target missing from tarball: ${target}`)
    }

    const cliPath = path.join(packedRoot, "dist", "cli.js")
    const cliSource = fs.readFileSync(cliPath, "utf8")
    assert(cliSource.startsWith("#!/usr/bin/env node\n"), "dist/cli.js is missing node shebang")
    if (process.platform !== "win32") {
      const mode = fs.statSync(cliPath).mode
      assert((mode & 0o111) !== 0, "dist/cli.js is not executable inside packed tarball")
    }

    const biomeManifest = JSON.parse(
      fs.readFileSync(path.join(packedRoot, "biome-manifest.json"), "utf8"),
    )
    for (const configGroup of biomeManifest.configs ?? []) {
      for (const target of Object.values(configGroup)) {
        const normalized = normalizeRelative(String(target))
        assert(
          packedSet.has(normalized),
          `biome-manifest.json config target missing from tarball: ${target}`,
        )
      }
    }
    for (const ruleGroup of biomeManifest.plugins?.rules ?? []) {
      for (const target of Object.values(ruleGroup)) {
        const normalized = normalizeRelative(String(target))
        assert(
          packedSet.has(normalized),
          `biome-manifest.json plugin rule missing from tarball: ${target}`,
        )
      }
    }

    console.log("5/5 Running isolated consumer smoke test against packed tarball...")
    const consumerDir = path.join(tmpDir, "consumer")
    const consumerNodeModules = path.join(consumerDir, "node_modules")
    const installedScopeDir = path.join(consumerNodeModules, "@zacharytamas")
    const installedPkgDir = path.join(installedScopeDir, "splint")

    fs.mkdirSync(installedScopeDir, { recursive: true })
    fs.writeFileSync(
      path.join(consumerDir, "package.json"),
      JSON.stringify({ name: "splint-consumer-smoke", private: true, type: "module" }, null, 2),
    )
    fs.cpSync(packedRoot, installedPkgDir, { recursive: true })

    // Link workspace runtime dependencies into the isolated consumer so imports & CLI work offline.
    const workspaceNodeModules = path.join(REPO_ROOT, "node_modules")
    for (const entry of fs.readdirSync(workspaceNodeModules)) {
      if (entry === "@zacharytamas") {
        continue
      }
      fs.symlinkSync(path.join(workspaceNodeModules, entry), path.join(consumerNodeModules, entry))
    }

    const installedCli = path.join(installedPkgDir, "dist", "cli.js")
    const versionOut = runStep("CLI --version", process.execPath, [installedCli, "--version"], {
      cwd: consumerDir,
      capture: true,
    })
    assert(
      versionOut.stdout.trim() === `splint v${pkg.version}`,
      `Expected CLI --version "splint v${pkg.version}", got "${versionOut.stdout.trim()}"`,
    )

    const helpOut = runStep("CLI --help", process.execPath, [installedCli, "--help"], {
      cwd: consumerDir,
      capture: true,
    })
    for (const subcommand of ["check", "rank", "doctor", "init"]) {
      assert(
        helpOut.stdout.includes(subcommand),
        `Expected CLI --help output to include subcommand "${subcommand}"`,
      )
    }

    const smokeScript = path.join(consumerDir, "smoke.mjs")
    fs.writeFileSync(
      smokeScript,
      [
        'import assert from "node:assert/strict"',
        'import * as root from "@zacharytamas/splint"',
        'import pluginDefault, { antiSlopPlugin } from "@zacharytamas/splint/oxlint/plugin"',
        'import { oxlintConfigs } from "@zacharytamas/splint/oxlint/configs"',
        'import biomeManifest from "@zacharytamas/splint/biome" with { type: "json" }',
        'import biomeAntiSlop from "@zacharytamas/splint/biome/anti-slop" with { type: "json" }',
        'import biomeArch from "@zacharytamas/splint/biome/architecture" with { type: "json" }',
        'import biomeReact from "@zacharytamas/splint/biome/react" with { type: "json" }',
        'import oxlintAntiSlop from "@zacharytamas/splint/oxlint/anti-slop" with { type: "json" }',
        'import oxlintArch from "@zacharytamas/splint/oxlint/architecture" with { type: "json" }',
        'import oxlintReact from "@zacharytamas/splint/oxlint/react" with { type: "json" }',
        "",
        'assert.equal(typeof root.defineConfig, "function")',
        'assert.equal(typeof root.evidence?.enclosingSymbol, "function")',
        'assert.equal(typeof root.evidence?.fileImporters, "function")',
        'assert.equal(typeof root.presets?.antiSlop, "function")',
        'assert.equal(typeof root.presets?.architecture, "function")',
        'assert.equal(typeof root.presets?.react, "function")',
        'assert.equal(antiSlopPlugin.meta.name, "anti-slop")',
        "assert.equal(pluginDefault, antiSlopPlugin)",
        "assert.ok(Object.keys(antiSlopPlugin.rules).length >= 6)",
        "const cfg = oxlintConfigs.antiSlop({ typeAware: true })",
        "assert.equal(cfg.options?.typeAware, true)",
        "const archCfg = oxlintConfigs.architecture({ typeAware: true })",
        'assert.equal(archCfg.rules["typescript/no-deprecated"], "error")',
        "const reactCfg = oxlintConfigs.react()",
        'assert.equal(reactCfg.rules["react/set-state-in-effect"], "error")',
        "assert.equal(biomeManifest.version, 1)",
        "assert.ok(Array.isArray(biomeAntiSlop.plugins))",
        'assert.equal(biomeArch.linter?.rules?.suspicious?.noImportCycles, "error")',
        'assert.equal(biomeReact.linter?.rules?.correctness?.useExhaustiveDependencies, "error")',
        "assert.ok(Array.isArray(oxlintAntiSlop.jsPlugins))",
        'assert.equal(oxlintArch.rules?.["import/no-cycle"], "error")',
        'assert.equal(oxlintReact.rules?.["react/exhaustive-deps"], "error")',
      ].join("\n"),
    )

    runStep("ESM consumer import smoke test", process.execPath, [smokeScript], {
      cwd: consumerDir,
      capture: true,
    })

    console.log(
      `✅ Package verification passed for ${pkg.name}@${pkg.version} (${packedFiles.length} files, ${tarballSizeKb} kB tarball).`,
    )
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

main()
