# Agent hooks and CI

This guide covers running Splint automatically at the end of an agent turn, inside agent instructions, in pull request checks, and over piped stdin JSON.

## Claude Code `Stop` hook

Wire Splint as a Claude Code `Stop` hook so errors in changed symbols block turn completion until the agent repairs the boundary. Using `--changed --diff` keeps the check scoped to symbols touched in the current git diff, so unrelated legacy debt does not interrupt the turn.

Run `splint init` with `--claude-hook` to merge the hook safely into `.claude/settings.json` without overwriting existing permissions or hooks:

```bash
pnpm exec splint init . --claude-hook
```

In a monorepo subdirectory, `splint init` locates the repository root `.claude/settings.json` and targets your package path automatically.

If you prefer manual setup, add this entry to `.claude/settings.json`:

```json
{
  "hooks": {
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "pnpm exec splint check . --changed --diff --hook claude --limit 5"
          }
        ]
      }
    ]
  }
}
```

How `--hook claude` behaves:

- **Clean or warning-only turns** print nothing and exit `0` immediately. When your linter reports zero diagnostics on changed files, CodeGraph is skipped completely.
- **Error-level violations in touched symbols** emit Claude Code's `{"decision": "block", "reason": "<repair packets>"}` JSON so the agent fixes them before ending the turn. Pass `--fail-on-warnings` if you want linter warnings to block too.
- **Loop protection** reads Claude Code's stdin payload and allows turn completion when `stop_hook_active` is `true`.
- **Fail-open error handling** emits a visible `systemMessage` and `stderr` note instead of crashing the session if a git, linter, or CodeGraph error occurs.

## `AGENTS.md` and `CLAUDE.md` snippet

For coding agents that do not use Claude Code hooks (or as an explicit instruction alongside hooks), add this rule to `AGENTS.md` or `CLAUDE.md`:

```markdown
## Lint and boundary hygiene

Before finishing a turn, run `pnpm exec splint check . --changed --diff --format agent-md --limit 5`.
Fix the underlying type boundary rather than evading rules with casts (`as T`), widened types (`Record<string, unknown>`), or inline ignore comments.
```

## Other agent tools, CI, and pre-commit

For Codex, Cursor, pre-commit hooks, or local scripts, run `splint check` in Markdown mode:

```bash
pnpm exec splint check . --changed --diff --format agent-md --limit 5
```

`splint check` exits `1` when error-level diagnostics remain and `2` on tool or config errors. Pass `--exit-zero` if a workflow needs repair packets on stdout without a failing exit code.

### GitHub Actions pull request diff check

Check only symbols changed in a pull request against its base branch:

```yaml
- name: Splint PR diff check
  run: pnpm exec splint check . --diff --base "origin/${{ github.base_ref }}" --format agent-md --limit 10
```

## Piping linter JSON via `--stdin`

If your editor, CI job, or wrapper script already runs Biome or Oxlint, pipe its JSON output into `splint check --stdin`:

```bash
pnpm exec biome lint --reporter=json --max-diagnostics=none . \
  | pnpm exec splint check --stdin .

pnpm exec oxlint --format=json . \
  | pnpm exec splint check --stdin .
```

Splint auto-detects whether the piped JSON came from Biome or Oxlint by default. Pass `--from biome` or `--from oxlint` to specify the input format explicitly (passing `--from` implies `--stdin`).

`--stdin` and `--from` cannot be combined with `--changed`, `--diff`, or `--files` because those flags control which files Splint passes to the linter runner.
