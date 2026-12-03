#!/usr/bin/env node
import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { Console, Effect, Layer, Option } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { parseExcludePatterns } from "./config.js"
import { analyzeRepository } from "./pipeline.js"
import { filterSlopReport } from "./scoring.js"
import { BiomeService } from "./services/BiomeService.js"
import { CodeGraphService } from "./services/CodeGraphService.js"
import { ReportFormatter } from "./services/ReportFormatter.js"

const dirArg = Argument.String("dir").pipe(
  Argument.withDescription("Target TypeScript directory to scan"),
  Argument.withDefault("."),
)

const configFlag = Flag.String("config").pipe(
  Flag.withDescription("Optional path to a custom Biome configuration file"),
  Flag.optional,
)

const limitFlag = Flag.Int("limit").pipe(
  Flag.withAlias("l"),
  Flag.withDescription("Maximum number of top-ranked symbols to emit"),
  Flag.optional,
)

const ruleFlag = Flag.String("rule").pipe(
  Flag.withDescription("Filter diagnostics to a rule ID or short name (e.g. no-unknown-returns)"),
  Flag.optional,
)

const minCallersFlag = Flag.Int("min-callers").pipe(
  Flag.withDescription("Only include symbols with at least N inbound callers"),
  Flag.optional,
)

const fileFlag = Flag.String("file").pipe(
  Flag.withDescription("Only include files whose path contains this substring (e.g. src/routes/)"),
  Flag.optional,
)

const excludeFlag = Flag.String("exclude").pipe(
  Flag.withDescription(
    "Exclude files matching path substring or glob pattern (comma-separated or repeatable)",
  ),
  Flag.atLeast(0),
)

const includeTestCallersFlag = Flag.Boolean("include-test-callers").pipe(
  Flag.withDescription("Include test-file callers in blast-radius scoring (excluded by default)"),
  Flag.withDefault(false),
)

const failOnViolationsFlag = Flag.Boolean("fail-on-violations").pipe(
  Flag.withDescription(
    "Exit with code 1 when anti-slop violations are found (useful for hooks/CI)",
  ),
  Flag.withDefault(false),
)

const rootCommand = Command.make("slop-graph").pipe(
  Command.withDescription(
    "Graph-Guided Anti-Slop Auto-Healer combining biome-anti-slop diagnostics with codegraph blast-radius context",
  ),
)

const rankCommand = Command.make(
  "rank",
  {
    dir: dirArg,
    config: configFlag,
    limit: limitFlag,
    rule: ruleFlag,
    minCallers: minCallersFlag,
    file: fileFlag,
    exclude: excludeFlag,
    includeTestCallers: includeTestCallersFlag,
    json: Flag.Boolean("json").pipe(
      Flag.withDescription("Emit machine-readable JSON instead of the terminal table"),
      Flag.withDefault(false),
    ),
    failOnViolations: failOnViolationsFlag,
  },
  Effect.fn("slop-graph.rank")(function* ({
    dir,
    config,
    limit,
    rule,
    minCallers,
    file,
    exclude,
    includeTestCallers,
    json,
    failOnViolations,
  }) {
    const formatter = yield* ReportFormatter
    const rawReport = yield* analyzeRepository(dir, {
      configPath: Option.getOrUndefined(config),
      includeTestCallers,
      exclude: parseExcludePatterns(exclude),
    })
    const report = filterSlopReport(rawReport, {
      rule: Option.getOrUndefined(rule),
      minCallers: Option.getOrUndefined(minCallers),
      file: Option.getOrUndefined(file),
      includeTestCallers,
    })

    const maxSymbols = Option.getOrUndefined(limit)
    const output = json
      ? formatter.formatJson(report, maxSymbols)
      : formatter.formatLeaderboard(report, maxSymbols)

    yield* Console.log(output)

    if (failOnViolations && report.totalDiagnostics > 0) {
      yield* Effect.sync(() => {
        process.exitCode = 1
      })
    }
  }),
).pipe(
  Command.withDescription(
    "Rank files and symbols by weighted blast-radius score (severity-weighted, diminishing repeats × caller reach × symbol kind)",
  ),
  Command.withExamples([
    {
      command: "slop-graph rank fixtures/sample-app",
      description: "Show the blast-radius slop leaderboard for a project",
    },
    {
      command: "slop-graph rank ./src --limit 10 --min-callers 1",
      description: "Show the top 10 load-bearing slop hotspots with at least 1 caller",
    },
  ]),
)

const checkCommand = Command.make(
  "check",
  {
    dir: dirArg,
    config: configFlag,
    limit: limitFlag,
    rule: ruleFlag,
    minCallers: minCallersFlag,
    file: fileFlag,
    exclude: excludeFlag,
    includeTestCallers: includeTestCallersFlag,
    format: Flag.Literals("format", ["agent-md", "json"]).pipe(
      Flag.withAlias("f"),
      Flag.withDescription("Output format for graph-hydrated repair packets"),
      Flag.withDefault("agent-md"),
    ),
    failOnViolations: failOnViolationsFlag,
  },
  Effect.fn("slop-graph.check")(function* ({
    dir,
    config,
    limit,
    rule,
    minCallers,
    file,
    exclude,
    includeTestCallers,
    format,
    failOnViolations,
  }) {
    const formatter = yield* ReportFormatter
    const rawReport = yield* analyzeRepository(dir, {
      configPath: Option.getOrUndefined(config),
      includeTestCallers,
      exclude: parseExcludePatterns(exclude),
    })
    const report = filterSlopReport(rawReport, {
      rule: Option.getOrUndefined(rule),
      minCallers: Option.getOrUndefined(minCallers),
      file: Option.getOrUndefined(file),
      includeTestCallers,
    })

    const maxSymbols = Option.getOrUndefined(limit)
    const output =
      format === "json"
        ? formatter.formatJson(report, maxSymbols)
        : formatter.formatAgentMarkdown(report, maxSymbols)

    yield* Console.log(output)

    if (failOnViolations && report.totalDiagnostics > 0) {
      yield* Effect.sync(() => {
        process.exitCode = 1
      })
    }
  }),
).pipe(
  Command.withDescription(
    "Emit graph-hydrated anti-slop repair packets for coding agents or post-edit hooks",
  ),
  Command.withExamples([
    {
      command: "slop-graph check fixtures/sample-app --format agent-md --limit 10",
      description: "Generate Markdown repair packets for the top 10 blast-radius hotspots",
    },
    {
      command: "slop-graph check ./src --rule no-unknown-returns --min-callers 1 --limit 5",
      description: "Focus on the top 5 load-bearing unknown-return violations",
    },
  ]),
)

const AppLayer = Layer.mergeAll(
  BiomeService.layer,
  CodeGraphService.layer,
  ReportFormatter.layer,
).pipe(Layer.provideMerge(NodeServices.layer))

const cli = rootCommand.pipe(
  Command.withSubcommands([rankCommand, checkCommand]),
  Command.run({
    version: "0.1.0",
  }),
  Effect.provide(AppLayer),
)

NodeRuntime.runMain(cli)
