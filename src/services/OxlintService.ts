import { Context, Effect, FileSystem, Layer, Path, Schema } from "effect"
import { ChildProcessSpawner } from "effect/process"
import { LintDiagnostic, LinterError } from "../domain.js"
import {
  findConfigUpwards,
  type LinterAdapter,
  resolveDiagnosticPath,
  runLinterAdapter,
} from "./LinterAdapter.js"

const OXLINT_CONFIG_CANDIDATES = [
  ".oxlintrc.json",
  ".oxlintrc.jsonc",
  "oxlint.config.ts",
  "oxlint.config.mts",
] as const

const OXLINT_LINTABLE_EXTENSIONS = new Set([
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".vue",
  ".svelte",
  ".astro",
])

const OxlintSpanSchema = Schema.Struct({
  offset: Schema.optional(Schema.Int),
  length: Schema.optional(Schema.Int),
  line: Schema.optional(Schema.Int),
  column: Schema.optional(Schema.Int),
})

const OxlintLabelSchema = Schema.Struct({
  label: Schema.optional(Schema.NullOr(Schema.String)),
  span: Schema.optional(OxlintSpanSchema),
})

export const OxlintRawDiagnosticSchema = Schema.Struct({
  message: Schema.String,
  code: Schema.optional(Schema.NullOr(Schema.String)),
  severity: Schema.String,
  filename: Schema.String,
  help: Schema.optional(Schema.NullOr(Schema.String)),
  note: Schema.optional(Schema.NullOr(Schema.String)),
  url: Schema.optional(Schema.NullOr(Schema.String)),
  labels: Schema.optional(Schema.Array(OxlintLabelSchema)),
})

export const OxlintReportSchema = Schema.Struct({
  diagnostics: Schema.Array(OxlintRawDiagnosticSchema),
  number_of_files: Schema.optional(Schema.Int),
  number_of_rules: Schema.optional(Schema.Int),
})

export type OxlintReport = (typeof OxlintReportSchema)["Type"]

const decodeOxlintJson = Schema.decodeUnknownEffect(Schema.fromJsonString(OxlintReportSchema))

export const detectOxlintConfigPath = (
  targetDir: string,
): Effect.Effect<string | null, never, FileSystem.FileSystem | Path.Path> =>
  findConfigUpwards(targetDir, OXLINT_CONFIG_CANDIDATES)

const normalizeOxlintPluginName = (plugin: string): string => {
  if (plugin === "typescript-eslint") {
    return "typescript"
  }
  if (plugin.startsWith("eslint-plugin-")) {
    const stripped = plugin.slice("eslint-plugin-".length)
    return stripped.length > 0 ? stripped : plugin
  }
  return plugin
}

/**
 * Normalizes Oxlint's `code` format across both Oxlint 1.x (`typescript(no-explicit-any)`,
 * `unicorn(no-null)`) and Oxlint 0.x (`typescript-eslint(no-explicit-any)`,
 * `eslint-plugin-unicorn(no-null)`) into slash-delimited categories (`typescript/no-explicit-any`).
 */
export const normalizeOxlintRuleCode = (code: string | null | undefined): string => {
  const trimmedCode = code?.trim() ?? ""
  if (trimmedCode.length === 0) {
    return ""
  }
  const parenMatch = /^([^(]+)\(([^)]+)\)$/.exec(trimmedCode)
  if (parenMatch !== null) {
    const rawPlugin = parenMatch[1]?.trim() ?? ""
    const ruleName = parenMatch[2]?.trim() ?? ""
    if (rawPlugin.length > 0 && ruleName.length > 0) {
      return `${normalizeOxlintPluginName(rawPlugin)}/${ruleName}`
    }
  }
  return trimmedCode
}

const isOxlintLintableFile = (filePath: string, path: Path.Path): boolean =>
  OXLINT_LINTABLE_EXTENSIONS.has(path.extname(filePath).toLowerCase())

const computeSpanEndPosition = (
  fileBytes: Uint8Array | null,
  startLine: number,
  startColumn: number,
  offset: number | undefined,
  length: number | undefined,
): { readonly endLine: number; readonly endColumn: number } => {
  const byteLength = Math.max(0, length ?? 0)
  if (byteLength === 0) {
    return { endLine: startLine, endColumn: startColumn }
  }
  if (fileBytes !== null && offset !== undefined && offset >= 0 && offset < fileBytes.length) {
    const endOffset = Math.min(fileBytes.length, offset + byteLength)
    const slice = Buffer.from(
      fileBytes.buffer,
      fileBytes.byteOffset + offset,
      endOffset - offset,
    ).toString("utf8")
    const lines = slice.split(/\r\n|\n|\r/)
    if (lines.length === 1) {
      return { endLine: startLine, endColumn: startColumn + (endOffset - offset) }
    }
    const lastLineText = lines[lines.length - 1] ?? ""
    return {
      endLine: startLine + lines.length - 1,
      endColumn: Math.max(1, Buffer.byteLength(lastLineText, "utf8") + 1),
    }
  }
  // shortcut: when the source file isn't readable (e.g. virtual test paths), approximate single-line endColumn from span length
  return { endLine: startLine, endColumn: startColumn + byteLength }
}

export const normalizeOxlintReport = Effect.fn("OxlintService.normalizeOxlintReport")(function* (
  report: OxlintReport,
  targetDir: string,
  options?: { readonly inputBaseDir?: string | undefined },
): Effect.fn.Return<ReadonlyArray<LintDiagnostic>, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const resolvedTarget = path.resolve(targetDir)
  const resolvedInputBase =
    options?.inputBaseDir !== undefined ? path.resolve(options.inputBaseDir) : resolvedTarget

  const fileByteCache = new Map<string, Uint8Array | null>()
  const readFileBytesCached = Effect.fnUntraced(function* (absPath: string) {
    if (fileByteCache.has(absPath)) {
      return fileByteCache.get(absPath) ?? null
    }
    const bytes = yield* fs.readFile(absPath).pipe(Effect.orElseSucceed(() => null))
    fileByteCache.set(absPath, bytes)
    return bytes
  })

  const diagnostics: Array<LintDiagnostic> = []

  for (const raw of report.diagnostics) {
    // Filter out code-less diagnostics (such as parser/syntax errors) to match BiomeService's lint-only contract.
    const category = normalizeOxlintRuleCode(raw.code)
    if (category.length === 0) {
      continue
    }

    if (raw.filename.length === 0) {
      continue
    }

    const { absolutePath, relativePath } = yield* resolveDiagnosticPath(
      raw.filename,
      resolvedTarget,
      resolvedInputBase,
    )
    const primarySpan = raw.labels?.[0]?.span
    const startLine = Math.max(1, primarySpan?.line ?? 1)
    const startColumn = Math.max(1, primarySpan?.column ?? 1)
    const fileBytes =
      primarySpan?.offset !== undefined && (primarySpan.length ?? 0) > 0
        ? yield* readFileBytesCached(absolutePath)
        : null
    const { endLine, endColumn } = computeSpanEndPosition(
      fileBytes,
      startLine,
      startColumn,
      primarySpan?.offset,
      primarySpan?.length,
    )

    const rawHint = raw.help ?? raw.note ?? null
    const helpText = rawHint !== null && rawHint.trim().length > 0 ? rawHint.trim() : null

    diagnostics.push(
      new LintDiagnostic({
        filePath: relativePath,
        absolutePath,
        line: startLine,
        column: startColumn,
        endLine,
        endColumn,
        ruleId: category,
        category,
        severity: raw.severity,
        message: raw.message,
        sourceLine: null,
        linter: "oxlint",
        help: helpText,
      }),
    )
  }

  return diagnostics
})

export const parseOxlintReportJson = Effect.fn("OxlintService.parseOxlintReportJson")(function* (
  rawJson: string,
  targetDir: string,
  options?: { readonly inputBaseDir?: string | undefined },
): Effect.fn.Return<ReadonlyArray<LintDiagnostic>, LinterError, FileSystem.FileSystem | Path.Path> {
  const trimmed = rawJson.trim()
  if (trimmed.length === 0) {
    return []
  }

  const report = yield* decodeOxlintJson(trimmed).pipe(
    Effect.mapError(
      (parseErr) =>
        new LinterError({
          linter: "oxlint",
          message: `Failed to decode Oxlint JSON report: ${parseErr.message}`,
          exitCode: null,
          stderr: "",
        }),
    ),
  )

  return yield* normalizeOxlintReport(report, targetDir, options)
})

export const oxlintAdapter: LinterAdapter = {
  kind: "oxlint",
  displayName: "Oxlint",
  binaryName: "oxlint",
  configCandidates: OXLINT_CONFIG_CANDIDATES,
  buildArgs: (target, files, path) => {
    let targets: Array<string> = ["."]
    if (files !== undefined) {
      const lintable = files.filter((filePath) => isOxlintLintableFile(filePath, path))
      if (lintable.length === 0) {
        return null
      }
      targets = lintable
    }

    const args: Array<string> = ["--format=json"]
    if (target.configPath !== undefined) {
      args.push("--config", path.resolve(target.configPath))
    }
    if (target.typeAware === true) {
      args.push("--type-aware")
    }
    args.push(...targets)
    return args
  },
  parseJson: parseOxlintReportJson,
}

export interface OxlintCheckOptions {
  readonly oxlintConfigPath?: string | undefined
  readonly typeAware?: boolean | undefined
  readonly files?: ReadonlyArray<string> | undefined
}

export class OxlintService extends Context.Service<
  OxlintService,
  {
    readonly check: (
      targetDir: string,
      options?: OxlintCheckOptions,
    ) => Effect.Effect<ReadonlyArray<LintDiagnostic>, LinterError>
    readonly parseJson: (
      rawJson: string,
      targetDir: string,
      options?: { readonly inputBaseDir?: string | undefined },
    ) => Effect.Effect<ReadonlyArray<LintDiagnostic>, LinterError>
  }
>()("splint/services/OxlintService") {
  static readonly layer: Layer.Layer<
    OxlintService,
    never,
    ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
  > = Layer.effect(
    OxlintService,
    Effect.gen(function* () {
      const path = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const fs = yield* FileSystem.FileSystem

      const provideEnv = <A, E>(
        eff: Effect.Effect<
          A,
          E,
          ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
        >,
      ): Effect.Effect<A, E> =>
        eff.pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
        )

      return OxlintService.of({
        check: (targetDir, options) =>
          provideEnv(
            runLinterAdapter(
              oxlintAdapter,
              targetDir,
              {
                name: "oxlint",
                configPath: options?.oxlintConfigPath,
                typeAware: options?.typeAware,
              },
              options?.files,
            ),
          ),
        parseJson: (rawJson, targetDir, options) =>
          provideEnv(parseOxlintReportJson(rawJson, targetDir, options)),
      })
    }),
  )

  static readonly layerMock = (
    diagnostics: ReadonlyArray<LintDiagnostic>,
  ): Layer.Layer<OxlintService> =>
    Layer.succeed(
      OxlintService,
      OxlintService.of({
        check: () => Effect.succeed(diagnostics),
        parseJson: () => Effect.succeed(diagnostics),
      }),
    )
}
