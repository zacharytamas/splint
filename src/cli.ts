#!/usr/bin/env node
import fs from "node:fs"
import path from "node:path"
import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { Console, Effect, Layer, Option, Schema } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { parseExcludePatterns } from "./configLoader.js"
import { formatDoctorReport, formatDoctorReportJson, runDoctor } from "./doctor.js"
import type { SplintReport } from "./domain.js"
import { formatInitReport, formatInitReportJson, runInit } from "./init.js"
import { analyzeRepository, hydrateFromLinterJson } from "./pipeline.js"
import { countBlockingDiagnostics, filterSplintReport } from "./scoring.js"
import { BiomeService } from "./services/BiomeService.js"
import { CodeGraphService } from "./services/CodeGraphService.js"
import { GitDiffService } from "./services/GitDiffService.js"
import { LinterService, parseLinterOption } from "./services/LinterService.js"
import { OxlintService } from "./services/OxlintService.js"
import { PACKAGE_ROOT_DIR } from "./services/ProcessRunner.js"
import { ReportFormatter } from "./services/ReportFormatter.js"

const PackageVersionSchema = Schema.Struct({
  version: Schema.String,
})
const decodePackageVersion = Schema.decodeUnknownOption(Schema.fromJsonString(PackageVersionSchema))

const readPackageVersion = (): string => {
  try {
    const raw = fs.readFileSync(path.join(PACKAGE_ROOT_DIR, "package.json"), "utf8")
    const decoded = decodePackageVersion(raw)
    return Option.isSome(decoded) ? decoded.value.version : "0.0.0"
  } catch {
    return "0.0.0"
  }
}

class StdinReadError extends Schema.TaggedError<
  StdinReadError,
  { readonly brand: unique symbol }
>()("StdinReadError", {
  message: Schema.String,
}) {}

class StdinIsInteractiveError extends Schema.TaggedError<
  StdinIsInteractiveError,
  { readonly brand: unique symbol }
>()("StdinIsInteractiveError", {
  message: Schema.String,
}) {}

const ClaudeHookStdinSchema = Schema.Struct({
  stop_hook_active: Schema.optional(Schema.Boolean),
})

const decodeClaudeHookStdin = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ClaudeHookStdinSchema),
)

const readStdinText = (): Effect.Effect<string, StdinReadError | StdinIsInteractiveError> => {
  if (process.stdin.isTTY === true) {
    return Effect.fail(
      new StdinIsInteractiveError({
        message:
          "No piped input detected on stdin (stdin is an interactive terminal). `splint hydrate` reads Biome or Oxlint JSON from stdin. Example: `biome lint --reporter=json --max-diagnostics=none . | splint hydrate .` or `oxlint --format=json . | splint hydrate .`",
      }),
    )
  }
  return Effect.callback<string, StdinReadError>((resume) => {
    const chunks: Array<Buffer> = []
    const cleanup = () => {
      process.stdin.off("data", onData)
      process.stdin.off("end", onEnd)
      process.stdin.off("error", onError)
      process.stdin.pause()
    }
    const onData = (chunk: Buffer | string) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    }
    const onEnd = () => {
      cleanup()
      resume(Effect.succeed(Buffer.concat(chunks).toString("utf8")))
    }
    const onError = (cause: Error) => {
      cleanup()
      resume(
        Effect.fail(
          new StdinReadError({
            message: `Failed reading stdin: ${cause.message}`,
          }),
        ),
      )
    }
    process.stdin.on("data", onData)
    process.stdin.on("end", onEnd)
    process.stdin.on("error", onError)
    process.stdin.resume()
    return Effect.sync(cleanup)
  })
}

const isClaudeStopHookAlreadyActive = (): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    const rawOpt = yield* readStdinText().pipe(
      Effect.timeoutOption("500 millis"),
      Effect.orElseSucceed(() => Option.none<string>()),
    )
    const trimmed = Option.getOrElse(rawOpt, () => "").trim()
    if (trimmed.length === 0) {
      return false
    }
    const decoded = yield* decodeClaudeHookStdin(trimmed).pipe(Effect.orElseSucceed(() => null))
    return decoded?.stop_hook_active === true
  })

const reportToolError = (err: { readonly _tag: string; readonly message: string }) =>
  Effect.gen(function* () {
    yield* Console.error(`Error [${err._tag}]: ${err.message}`)
    yield* Effect.sync(() => {
      process.exitCode = 2
    })
  })

const dirArg = Argument.String("dir").pipe(
  Argument.withDescription("Target repository or directory"),
  Argument.withDefault("."),
)

const splintConfigFlag = Flag.String("config").pipe(
  Flag.withDescription("Optional path to a splint.config.ts/.mjs/.js file"),
  Flag.optional,
)

const linterFlag = Flag.String("linter").pipe(
  Flag.withDescription(
    "Linter(s) to run: auto, biome, oxlint, or comma-separated (e.g. biome,oxlint)",
  ),
  Flag.withDefault("auto"),
)

const biomeConfigFlag = Flag.String("biome-config").pipe(
  Flag.withDescription("Optional path to override the target repo's biome.json"),
  Flag.optional,
)

const oxlintConfigFlag = Flag.String("oxlint-config").pipe(
  Flag.withDescription(
    "Optional path to override the target repo's .oxlintrc.json / oxlint.config.ts",
  ),
  Flag.optional,
)

const oxlintTypeAwareFlag = Flag.Boolean("oxlint-type-aware").pipe(
  Flag.withDescription("Pass --type-aware to Oxlint (requires oxlint-tsgolint)"),
  Flag.withDefault(false),
)

const fromFormatFlag = Flag.Literals("from", ["auto", "biome", "oxlint"]).pipe(
  Flag.withDescription("Input JSON format on stdin (defaults to auto-detect)"),
  Flag.withDefault("auto"),
)

const limitFlag = Flag.Int("limit").pipe(
  Flag.withAlias("l"),
  Flag.withDescription("Maximum number of top-ranked symbols to emit"),
  Flag.optional,
)

const ruleFlag = Flag.String("rule").pipe(
  Flag.withDescription("Filter diagnostics by handler ID or linter rule category"),
  Flag.optional,
)

const minCallersFlag = Flag.Int("min-callers").pipe(
  Flag.withDescription("Only include symbols with at least N production callers"),
  Flag.optional,
)

const fileFlag = Flag.String("file").pipe(
  Flag.withDescription("Only include files whose path contains this substring"),
  Flag.optional,
)

const excludeFlag = Flag.String("exclude").pipe(
  Flag.withDescription("Comma-separated or repeatable path patterns/globs to exclude"),
  Flag.atLeast(0),
)

const filesFlag = Flag.String("files").pipe(
  Flag.withDescription(
    "Comma-separated list of specific files to lint instead of the whole directory",
  ),
  Flag.optional,
)

const changedFlag = Flag.Boolean("changed").pipe(
  Flag.withDescription("Only scan git-modified and untracked files"),
  Flag.withDefault(false),
)

const diffFlag = Flag.Boolean("diff").pipe(
  Flag.withDescription(
    "Ratchet mode: only report diagnostics in enclosing symbols touched by git diff (implies --changed)",
  ),
  Flag.withDefault(false),
)

const baseFlag = Flag.String("base").pipe(
  Flag.withDescription("Git base ref for --changed / --diff (defaults to working tree vs HEAD)"),
  Flag.optional,
)

const includeTestCallersFlag = Flag.Boolean("include-test-callers").pipe(
  Flag.withDescription("Include test-file callers in blast-radius scoring (excluded by default)"),
  Flag.withDefault(false),
)

const failOnViolationsFlag = Flag.Boolean("fail-on-violations").pipe(
  Flag.withDescription("Exit with code 1 when actionable diagnostics are found"),
  Flag.withDefault(false),
)

const exitZeroFlag = Flag.Boolean("exit-zero").pipe(
  Flag.withDescription("Exit with code 0 even when actionable diagnostics are found"),
  Flag.withDefault(false),
)

const failOnWarningsFlag = Flag.Boolean("fail-on-warnings").pipe(
  Flag.withDescription("Treat linter warning-level diagnostics as blocking (exit 1 / block hook)"),
  Flag.withDefault(false),
)

const hookFlag = Flag.Literals("hook", ["claude"]).pipe(
  Flag.withDescription("Emit harness-specific Stop hook JSON output (e.g. --hook claude)"),
  Flag.optional,
)

const unmatchedFlag = Flag.Boolean("unmatched").pipe(
  Flag.withDescription(
    "Only show diagnostics that matched no handler and append starter splint.config.ts handler snippets (text/agent-md formats only)",
  ),
  Flag.withDefault(false),
)

const maxCharsFlag = Flag.Int("max-chars").pipe(
  Flag.filter(
    (value) => value > 0,
    (value) => `Expected a positive integer for --max-chars, received ${value}`,
  ),
  Flag.withDescription(
    "Cap Markdown output (agent-md / --hook claude) to at most N characters by packing complete top-ranked symbol packets",
  ),
  Flag.optional,
)

const quietFlag = Flag.Boolean("quiet").pipe(
  Flag.withAlias("q"),
  Flag.withDescription("Suppress interactive stderr progress messages"),
  Flag.withDefault(false),
)

const shouldUseColor = (): boolean => {
  const noColor = process.env.NO_COLOR
  return (
    process.stdout.isTTY === true &&
    (noColor === undefined || noColor === "") &&
    process.env.TERM !== "dumb"
  )
}

const withTtyStatus = <A, E, R>(
  message: string,
  enabled: boolean,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => {
  if (!enabled || process.stderr.isTTY !== true) {
    return effect
  }
  return Effect.sync(() => {
    process.stderr.write(`splint: ${message}...`)
  }).pipe(
    Effect.andThen(effect),
    Effect.ensuring(
      Effect.sync(() => {
        process.stderr.write("\r\x1b[2K")
      }),
    ),
  )
}

const runClaudeHookMode = <E extends { readonly _tag: string; readonly message: string }, R>(
  hookLabel: string,
  runReport: Effect.Effect<SplintReport, E, R>,
  options: {
    readonly rule: string | undefined
    readonly minCallers: number | undefined
    readonly file: string | undefined
    readonly includeTestCallers: boolean
    readonly unmatched: boolean
    readonly limit: number | undefined
    readonly maxChars: number | undefined
    readonly scopedToChanges?: boolean | undefined
    readonly failOnWarnings: boolean
  },
): Effect.Effect<void, never, R | ReportFormatter> =>
  Effect.gen(function* () {
    const formatter = yield* ReportFormatter
    if (options.unmatched) {
      const summary = `${hookLabel} skipped: \`--unmatched\` is a handler-discovery flag and cannot be combined with \`--hook claude\`.`
      yield* Console.error(summary)
      yield* Console.log(formatter.formatClaudeHookNotice(summary))
      return
    }
    const maybeReport = yield* runReport.pipe(
      Effect.catch((err) =>
        Effect.gen(function* () {
          const summary = `${hookLabel} skipped due to ${err._tag}: ${err.message}`
          yield* Console.error(summary)
          yield* Console.log(formatter.formatClaudeHookNotice(summary))
          return null
        }),
      ),
    )
    if (maybeReport === null) {
      return
    }
    const report = filterSplintReport(maybeReport, {
      rule: options.rule,
      minCallers: options.minCallers,
      file: options.file,
      includeTestCallers: options.includeTestCallers,
    })
    yield* emitClaudeHookReport(report, {
      limit: options.limit,
      maxChars: options.maxChars,
      scopedToChanges: options.scopedToChanges,
      failOnWarnings: options.failOnWarnings,
    })
  })

const emitReport = Effect.fnUntraced(function* (
  report: SplintReport,
  options: {
    readonly format: "leaderboard" | "agent-md" | "json"
    readonly limit: number | undefined
    readonly maxChars?: number | undefined
    readonly unmatched: boolean
  },
): Effect.fn.Return<void, never, ReportFormatter> {
  const formatter = yield* ReportFormatter
  yield* Effect.forEach(formatter.formatUnresolvedWarnings(report), Console.error, {
    discard: true,
  })
  let output: string
  if (options.format === "json") {
    output = formatter.formatJson(report, options.limit)
  } else if (options.format === "leaderboard") {
    output = formatter.formatLeaderboard(report, options.limit, { color: shouldUseColor() })
    if (options.unmatched) {
      const scaffolding = formatter.formatUnmatchedScaffolding(report)
      if (scaffolding.length > 0) {
        output = `${output}\n\n${scaffolding}`
      }
    }
  } else {
    const scaffolding = options.unmatched ? formatter.formatUnmatchedScaffolding(report) : ""
    if (scaffolding.length === 0) {
      output = formatter.formatAgentMarkdown(report, options.limit, { maxChars: options.maxChars })
    } else if (options.maxChars === undefined) {
      const body = formatter.formatAgentMarkdown(report, options.limit)
      output = `${body}\n\n${scaffolding}`
    } else {
      const separator = "\n\n"
      const remainingForBody = options.maxChars - scaffolding.length - separator.length
      if (remainingForBody > 0) {
        const body = formatter.formatAgentMarkdown(report, options.limit, {
          maxChars: remainingForBody,
        })
        output = `${body}${separator}${scaffolding}`
      } else {
        const omittedNotice = `> **Unmatched handler scaffolding omitted to fit \`--max-chars ${options.maxChars}\`:** re-run with \`--unmatched\` and a higher \`--max-chars\` (or without \`--max-chars\`) to inspect starter handler snippets.`
        const remainingWithNotice = options.maxChars - omittedNotice.length - separator.length
        if (remainingWithNotice > 0) {
          const body = formatter.formatAgentMarkdown(report, options.limit, {
            maxChars: remainingWithNotice,
          })
          output = `${body}${separator}${omittedNotice}`
        } else {
          output = formatter.formatAgentMarkdown(report, options.limit, {
            maxChars: options.maxChars,
          })
        }
      }
    }
  }
  yield* Console.log(output)
})

const emitClaudeHookReport = Effect.fnUntraced(function* (
  report: SplintReport,
  options: {
    readonly limit: number | undefined
    readonly maxChars?: number | undefined
    readonly scopedToChanges?: boolean | undefined
    readonly failOnWarnings: boolean
  },
): Effect.fn.Return<void, never, ReportFormatter> {
  const formatter = yield* ReportFormatter
  yield* Effect.forEach(formatter.formatUnresolvedWarnings(report), Console.error, {
    discard: true,
  })
  const hookJson = formatter.formatClaudeHook(report, options.limit, {
    scopedToChanges: options.scopedToChanges,
    failOnWarnings: options.failOnWarnings,
    maxChars: options.maxChars,
  })
  if (hookJson.length > 0) {
    yield* Console.log(hookJson)
  }
})

const rootCommand = Command.make("splint").pipe(
  Command.withDescription(
    "Rule-aware linter diagnostic hydration CLI (Biome, Oxlint) backed by CodeGraph for coding agents",
  ),
)

const rankCommand = Command.make(
  "rank",
  {
    dir: dirArg,
    config: splintConfigFlag,
    linter: linterFlag,
    biomeConfig: biomeConfigFlag,
    oxlintConfig: oxlintConfigFlag,
    oxlintTypeAware: oxlintTypeAwareFlag,
    limit: limitFlag,
    rule: ruleFlag,
    minCallers: minCallersFlag,
    file: fileFlag,
    exclude: excludeFlag,
    files: filesFlag,
    changed: changedFlag,
    diff: diffFlag,
    base: baseFlag,
    includeTestCallers: includeTestCallersFlag,
    unmatched: unmatchedFlag,
    quiet: quietFlag,
    json: Flag.Boolean("json").pipe(
      Flag.withDescription("Emit machine-readable JSON instead of the terminal table"),
      Flag.withDefault(false),
    ),
    failOnViolations: failOnViolationsFlag,
    failOnWarnings: failOnWarningsFlag,
  },
  Effect.fn("splint.rank")(function* ({
    dir,
    config,
    linter,
    biomeConfig,
    oxlintConfig,
    oxlintTypeAware,
    limit,
    rule,
    minCallers,
    file,
    exclude,
    files,
    changed,
    diff,
    base,
    includeTestCallers,
    unmatched,
    quiet,
    json,
    failOnViolations,
    failOnWarnings,
  }) {
    const excludePatterns = parseExcludePatterns(exclude)
    const explicitFiles = Option.map(files, (raw) => parseExcludePatterns([raw]))

    const parsedLinters = yield* parseLinterOption(linter).pipe(
      Effect.catch((err) => reportToolError(err).pipe(Effect.as(null))),
    )
    if (parsedLinters === null) {
      return
    }

    const rawReport = yield* withTtyStatus(
      "analyzing & indexing",
      !quiet && !json,
      analyzeRepository(dir, {
        splintConfigPath: Option.getOrUndefined(config),
        linters: parsedLinters === "auto" ? undefined : parsedLinters.map((name) => ({ name })),
        biomeConfigPath: Option.getOrUndefined(biomeConfig),
        oxlintConfigPath: Option.getOrUndefined(oxlintConfig),
        oxlintTypeAware,
        files: Option.getOrUndefined(explicitFiles),
        changed,
        diff,
        baseRef: Option.getOrUndefined(base),
        exclude: excludePatterns,
        includeTestCallers,
      }),
    ).pipe(Effect.catch((err) => reportToolError(err).pipe(Effect.as(null))))
    if (rawReport === null) {
      return
    }

    const report = filterSplintReport(rawReport, {
      rule: Option.getOrUndefined(rule),
      minCallers: Option.getOrUndefined(minCallers),
      file: Option.getOrUndefined(file),
      includeTestCallers,
      unmatchedOnly: unmatched,
    })

    yield* emitReport(report, {
      format: json ? "json" : "leaderboard",
      limit: Option.getOrUndefined(limit),
      unmatched,
    })

    if (failOnViolations && countBlockingDiagnostics(report, failOnWarnings) > 0) {
      yield* Effect.sync(() => {
        process.exitCode = 1
      })
    }
  }),
).pipe(
  Command.withDescription(
    "Rank symbols by weighted blast radius using the target repo's linter config(s) and splint.config.ts",
  ),
  Command.withExamples([
    {
      command: "splint rank fixtures/sample-app",
      description: "Show the blast-radius leaderboard for a project",
    },
    {
      command: "splint rank . --changed --diff --limit 10",
      description: "Rank only diagnostics in symbols touched by your current git diff",
    },
  ]),
)

const checkCommand = Command.make(
  "check",
  {
    dir: dirArg,
    config: splintConfigFlag,
    linter: linterFlag,
    biomeConfig: biomeConfigFlag,
    oxlintConfig: oxlintConfigFlag,
    oxlintTypeAware: oxlintTypeAwareFlag,
    limit: limitFlag,
    rule: ruleFlag,
    minCallers: minCallersFlag,
    file: fileFlag,
    exclude: excludeFlag,
    files: filesFlag,
    changed: changedFlag,
    diff: diffFlag,
    base: baseFlag,
    includeTestCallers: includeTestCallersFlag,
    unmatched: unmatchedFlag,
    maxChars: maxCharsFlag,
    quiet: quietFlag,
    format: Flag.Literals("format", ["agent-md", "json"]).pipe(
      Flag.withAlias("f"),
      Flag.withDescription("Output format for hydrated repair packets"),
      Flag.withDefault("agent-md"),
    ),
    hook: hookFlag,
    exitZero: exitZeroFlag,
    failOnWarnings: failOnWarningsFlag,
  },
  Effect.fn("splint.check")(function* ({
    dir,
    config,
    linter,
    biomeConfig,
    oxlintConfig,
    oxlintTypeAware,
    limit,
    rule,
    minCallers,
    file,
    exclude,
    files,
    changed,
    diff,
    base,
    includeTestCallers,
    unmatched,
    maxChars,
    quiet,
    format,
    hook,
    exitZero,
    failOnWarnings,
  }) {
    const formatter = yield* ReportFormatter
    const hookMode = Option.getOrUndefined(hook)

    if (hookMode === "claude") {
      const alreadyActive = yield* isClaudeStopHookAlreadyActive()
      if (alreadyActive) {
        yield* Console.log(
          formatter.formatClaudeHookNotice(
            "Splint Stop hook already ran once on this turn; allowing completion to avoid a hook loop.",
          ),
        )
        return
      }
    }

    const excludePatterns = parseExcludePatterns(exclude)
    const explicitFiles = Option.map(files, (raw) => parseExcludePatterns([raw]))

    const runAnalysis = parseLinterOption(linter).pipe(
      Effect.flatMap((parsedLinters) =>
        analyzeRepository(dir, {
          splintConfigPath: Option.getOrUndefined(config),
          linters: parsedLinters === "auto" ? undefined : parsedLinters.map((name) => ({ name })),
          biomeConfigPath: Option.getOrUndefined(biomeConfig),
          oxlintConfigPath: Option.getOrUndefined(oxlintConfig),
          oxlintTypeAware,
          files: Option.getOrUndefined(explicitFiles),
          changed,
          diff,
          baseRef: Option.getOrUndefined(base),
          exclude: excludePatterns,
          includeTestCallers,
        }),
      ),
    )

    if (hookMode === "claude") {
      yield* runClaudeHookMode("Splint Stop hook", runAnalysis, {
        rule: Option.getOrUndefined(rule),
        minCallers: Option.getOrUndefined(minCallers),
        file: Option.getOrUndefined(file),
        includeTestCallers,
        unmatched,
        limit: Option.getOrUndefined(limit),
        maxChars: Option.getOrUndefined(maxChars),
        scopedToChanges: changed || diff,
        failOnWarnings,
      })
      return
    }

    const rawReport = yield* withTtyStatus(
      "analyzing & hydrating",
      !quiet && format !== "json",
      runAnalysis,
    ).pipe(Effect.catch((err) => reportToolError(err).pipe(Effect.as(null))))
    if (rawReport === null) {
      return
    }
    const report = filterSplintReport(rawReport, {
      rule: Option.getOrUndefined(rule),
      minCallers: Option.getOrUndefined(minCallers),
      file: Option.getOrUndefined(file),
      includeTestCallers,
      unmatchedOnly: unmatched,
    })

    yield* emitReport(report, {
      format,
      limit: Option.getOrUndefined(limit),
      maxChars: Option.getOrUndefined(maxChars),
      unmatched,
    })

    if (!exitZero && countBlockingDiagnostics(report, failOnWarnings) > 0) {
      yield* Effect.sync(() => {
        process.exitCode = 1
      })
    }
  }),
).pipe(
  Command.withDescription(
    "Emit rule-hydrated repair packets for coding agents or end-of-turn Stop hooks",
  ),
  Command.withExamples([
    {
      command: "splint check . --changed --diff --hook claude",
      description: "Run as a Claude Code Stop hook blocking only on violations in touched symbols",
    },
    {
      command: "splint check fixtures/sample-app --format agent-md --limit 5",
      description: "Generate Markdown repair packets for the top 5 hotspots",
    },
  ]),
)

const hydrateCommand = Command.make(
  "hydrate",
  {
    dir: dirArg,
    config: splintConfigFlag,
    from: fromFormatFlag,
    limit: limitFlag,
    rule: ruleFlag,
    minCallers: minCallersFlag,
    file: fileFlag,
    exclude: excludeFlag,
    includeTestCallers: includeTestCallersFlag,
    unmatched: unmatchedFlag,
    maxChars: maxCharsFlag,
    quiet: quietFlag,
    format: Flag.Literals("format", ["agent-md", "json"]).pipe(
      Flag.withAlias("f"),
      Flag.withDescription("Output format for hydrated repair packets"),
      Flag.withDefault("agent-md"),
    ),
    hook: hookFlag,
    exitZero: exitZeroFlag,
    failOnWarnings: failOnWarningsFlag,
  },
  Effect.fn("splint.hydrate")(function* ({
    dir,
    config,
    from,
    limit,
    rule,
    minCallers,
    file,
    exclude,
    includeTestCallers,
    unmatched,
    maxChars,
    quiet,
    format,
    hook,
    exitZero,
    failOnWarnings,
  }) {
    const formatter = yield* ReportFormatter
    const hookMode = Option.getOrUndefined(hook)

    const reportHydrateError = Effect.fnUntraced(function* (err: {
      readonly _tag: string
      readonly message: string
    }) {
      if (hookMode === "claude") {
        const summary = `Splint hydrate hook skipped due to ${err._tag}: ${err.message}`
        yield* Console.error(summary)
        yield* Console.log(formatter.formatClaudeHookNotice(summary))
        return
      }
      yield* reportToolError(err)
    })

    const rawJson = yield* readStdinText().pipe(
      Effect.catch((err) => reportHydrateError(err).pipe(Effect.as(null))),
    )
    if (rawJson === null) {
      return
    }
    const excludePatterns = parseExcludePatterns(exclude)

    const runHydrate = hydrateFromLinterJson(dir, rawJson, {
      splintConfigPath: Option.getOrUndefined(config),
      format: from,
      exclude: excludePatterns,
      includeTestCallers,
    })

    if (hookMode === "claude") {
      yield* runClaudeHookMode("Splint hydrate hook", runHydrate, {
        rule: Option.getOrUndefined(rule),
        minCallers: Option.getOrUndefined(minCallers),
        file: Option.getOrUndefined(file),
        includeTestCallers,
        unmatched,
        limit: Option.getOrUndefined(limit),
        maxChars: Option.getOrUndefined(maxChars),
        failOnWarnings,
      })
      return
    }

    const rawReport = yield* withTtyStatus(
      "hydrating diagnostics",
      !quiet && format !== "json",
      runHydrate,
    ).pipe(Effect.catch((err) => reportToolError(err).pipe(Effect.as(null))))
    if (rawReport === null) {
      return
    }
    const report = filterSplintReport(rawReport, {
      rule: Option.getOrUndefined(rule),
      minCallers: Option.getOrUndefined(minCallers),
      file: Option.getOrUndefined(file),
      includeTestCallers,
      unmatchedOnly: unmatched,
    })

    yield* emitReport(report, {
      format,
      limit: Option.getOrUndefined(limit),
      maxChars: Option.getOrUndefined(maxChars),
      unmatched,
    })

    if (!exitZero && countBlockingDiagnostics(report, failOnWarnings) > 0) {
      yield* Effect.sync(() => {
        process.exitCode = 1
      })
    }
  }),
).pipe(
  Command.withDescription(
    "Read Biome or Oxlint JSON diagnostics from stdin and hydrate them into repair packets",
  ),
  Command.withExamples([
    {
      command: "biome lint --reporter=json --max-diagnostics=none . | splint hydrate .",
      description: "Pipe Biome JSON diagnostics directly into Splint hydration",
    },
    {
      command: "oxlint --format=json . | splint hydrate .",
      description: "Pipe Oxlint JSON diagnostics directly into Splint hydration",
    },
  ]),
)

const doctorCommand = Command.make(
  "doctor",
  {
    dir: dirArg,
    config: splintConfigFlag,
    linter: linterFlag,
    biomeConfig: biomeConfigFlag,
    oxlintConfig: oxlintConfigFlag,
    oxlintTypeAware: oxlintTypeAwareFlag,
    json: Flag.Boolean("json").pipe(
      Flag.withDescription("Emit machine-readable JSON instead of the diagnostic summary"),
      Flag.withDefault(false),
    ),
  },
  Effect.fn("splint.cli.doctor")(function* ({
    dir,
    config,
    linter,
    biomeConfig,
    oxlintConfig,
    oxlintTypeAware,
    json,
  }) {
    const parsedLinters = yield* parseLinterOption(linter).pipe(
      Effect.catch((err) => reportToolError(err).pipe(Effect.as(null))),
    )
    if (parsedLinters === null) {
      return
    }

    const report = yield* runDoctor(dir, {
      splintConfigPath: Option.getOrUndefined(config),
      linters: parsedLinters === "auto" ? undefined : parsedLinters.map((name) => ({ name })),
      biomeConfigPath: Option.getOrUndefined(biomeConfig),
      oxlintConfigPath: Option.getOrUndefined(oxlintConfig),
      oxlintTypeAware,
    })

    const output = json ? formatDoctorReportJson(report) : formatDoctorReport(report)
    yield* Console.log(output)

    if (!report.ok) {
      yield* Effect.sync(() => {
        process.exitCode = 1
      })
    }
  }),
).pipe(
  Command.withDescription(
    "Inspect Splint config, handler ID collisions, detected linters/binaries, and CodeGraph index health",
  ),
  Command.withExamples([
    {
      command: "splint doctor .",
      description: "Verify Splint configuration, linter binaries, and CodeGraph health",
    },
    {
      command: "splint doctor fixtures/sample-app --json",
      description: "Emit machine-readable environment diagnostics",
    },
  ]),
)

const initCommand = Command.make(
  "init",
  {
    dir: dirArg,
    preset: Flag.Literals("preset", ["typescript-boundary", "anti-slop", "anti-slop-strict"]).pipe(
      Flag.withDescription("Built-in handler preset to include in splint.config.ts"),
      Flag.withDefault("anti-slop"),
    ),
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDescription("Preview files and next steps without writing to disk"),
      Flag.withDefault(false),
    ),
    force: Flag.Boolean("force").pipe(
      Flag.withDescription("Overwrite an existing splint.config.* file"),
      Flag.withDefault(false),
    ),
    claudeHook: Flag.Boolean("claude-hook").pipe(
      Flag.withDescription("Also wire a ratchet-mode Stop hook into .claude/settings.json"),
      Flag.withDefault(false),
    ),
    json: Flag.Boolean("json").pipe(
      Flag.withDescription("Emit machine-readable JSON instead of the setup summary"),
      Flag.withDefault(false),
    ),
  },
  Effect.fn("splint.cli.init")(function* ({ dir, preset, dryRun, force, claudeHook, json }) {
    const report = yield* runInit(dir, {
      preset,
      dryRun,
      force,
      claudeHook,
    }).pipe(Effect.catch((err) => reportToolError(err).pipe(Effect.as(null))))
    if (report === null) {
      return
    }
    const output = json ? formatInitReportJson(report) : formatInitReport(report)
    yield* Console.log(output)
  }),
).pipe(
  Command.withDescription(
    "Scaffold splint.config.ts (or .mts) and optionally configure a Claude Code Stop hook",
  ),
  Command.withExamples([
    {
      command: "splint init .",
      description: "Create splint.config.ts and print tailored Biome/Oxlint setup steps",
    },
    {
      command: "splint init . --preset anti-slop --claude-hook",
      description: "Create splint.config.ts and merge the Stop hook into .claude/settings.json",
    },
  ]),
)

const AdapterLayer = Layer.mergeAll(BiomeService.layer, OxlintService.layer).pipe(
  Layer.provideMerge(NodeServices.layer),
)

const AppLayer = Layer.mergeAll(
  LinterService.layer,
  CodeGraphService.layer,
  GitDiffService.layer,
  ReportFormatter.layer,
).pipe(Layer.provideMerge(AdapterLayer))

const cli = rootCommand.pipe(
  Command.withSubcommands([rankCommand, checkCommand, hydrateCommand, doctorCommand, initCommand]),
  Command.run({
    version: readPackageVersion(),
  }),
  Effect.provide(AppLayer),
)

NodeRuntime.runMain(cli)
