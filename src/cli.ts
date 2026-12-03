#!/usr/bin/env node
import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { Console, Effect, Layer, Option } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { analyzeRepository } from "./pipeline.js"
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
    limit: Flag.Int("limit").pipe(
      Flag.withAlias("l"),
      Flag.withDescription("Maximum number of ranked symbols to display"),
      Flag.optional,
    ),
    json: Flag.Boolean("json").pipe(
      Flag.withDescription("Emit machine-readable JSON instead of the terminal table"),
      Flag.withDefault(false),
    ),
    failOnViolations: failOnViolationsFlag,
  },
  Effect.fn("slop-graph.rank")(function* ({ dir, config, limit, json, failOnViolations }) {
    const formatter = yield* ReportFormatter
    const report = yield* analyzeRepository(dir, {
      configPath: Option.getOrUndefined(config),
    })

    const output = json
      ? formatter.formatJson(report)
      : formatter.formatLeaderboard(report, Option.getOrUndefined(limit))

    yield* Console.log(output)

    if (failOnViolations && report.totalDiagnostics > 0) {
      yield* Effect.sync(() => {
        process.exitCode = 1
      })
    }
  }),
).pipe(
  Command.withDescription(
    "Rank files and symbols by blast-radius score = violations * max(1, inboundCallerCount)",
  ),
  Command.withExamples([
    {
      command: "slop-graph rank fixtures/sample-app",
      description: "Show the blast-radius slop leaderboard for a project",
    },
    {
      command: "slop-graph rank ./src --limit 10 --json",
      description: "Emit the top 10 ranked slop hotspots as JSON",
    },
  ]),
)

const checkCommand = Command.make(
  "check",
  {
    dir: dirArg,
    config: configFlag,
    format: Flag.Literals("format", ["agent-md", "json"]).pipe(
      Flag.withAlias("f"),
      Flag.withDescription("Output format for graph-hydrated repair packets"),
      Flag.withDefault("agent-md"),
    ),
    failOnViolations: failOnViolationsFlag,
  },
  Effect.fn("slop-graph.check")(function* ({ dir, config, format, failOnViolations }) {
    const formatter = yield* ReportFormatter
    const report = yield* analyzeRepository(dir, {
      configPath: Option.getOrUndefined(config),
    })

    const output =
      format === "json" ? formatter.formatJson(report) : formatter.formatAgentMarkdown(report)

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
      command: "slop-graph check fixtures/sample-app --format agent-md",
      description: "Generate Markdown repair packets with 1-hop callers and nearby schemas",
    },
    {
      command: "slop-graph check ./src --format json --fail-on-violations",
      description:
        "Emit JSON packets and exit non-zero on violations in a pre-commit or agent hook",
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
