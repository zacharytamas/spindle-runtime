# Spindle verification map

This directory is the maintained source for verifying Spindle's user-facing behavior. Read this index, then use the matching feature file as the recipe. Helpers and launch rules are in [`../SKILL.md`](../SKILL.md).

## Baseline preconditions

- `pnpm install && pnpm build` has run since the last change to `packages/runtime/src`; `$S/doctor.sh` prints `ok   build …`.
- `S=.claude/skills/verify-spindle/scripts`, and every command runs from the repository root.
- A run exists: `$S/up.sh <run-id> [script]` printed `ready …`, and `eval "$($S/env.sh <run-id>)"` has set `RUN`, `EVIDENCE`, `cli`, and `fixture` (`packages/conformance/fixtures/step-loop`, absolute).
- No `SPINDLE_ENCRYPTION_KEY` in the environment; `env.sh` unsets it and sets `SPINDLE_ENCRYPTION_KEY_FILE`.
- Drive only instances and databases this run created.

## Driving conventions

- Start each recipe from the baseline. Recipes that write to `$SPINDLE_CONFIG` or a database say so.
- Treat every command as literal. Keep quoted strings and flag spellings.
- The fixture scripts in `$fixture/scripts/` decide what the "model" says. Assert on the text they contain, such as `color is blue`.
- Thread ids are random. Capture them from output (`spindle: thread <id>` on stderr, `threadId` in HTTP bodies) instead of hard-coding.

## Proof and skip reporting

- CLI proof: the command, stdout, stderr, and exit code, saved under `$EVIDENCE`.
- HTTP proof: `evidence/http.log` from `api.sh`, plus a second read of the changed resource.
- Stream and MCP proof: the `.jsonl` transcript the helper wrote.
- Mutation proof includes a read-only second view (`status`, `GET …/messages`, a stream frame).
- Record the feature id and entry point used with every artifact.
- Report an unreachable path with the attempted command and the unmet precondition. Do not report a skipped entry point as verified through a different one.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph describing the user-visible behavior, then exactly four H2 sections in this order: `Sub-features`, `How to get to it (user POV)`, `Driving it with <harness>`, `Gotchas`. Keep implementation details out; name only user paths, commands, required state, and observable proof.

## Features

- [One-shot runs](./one-shot-run.md) covers `spindle run` with scripted responses, tool calls, tool errors, `--trace`, `--dump-requests`, two-sided agents, thread files, and subagents.
- [Durable threads](./durable-threads.md) covers `run --db`, `status`, `send`, and resuming with `chat --thread`.
- [HTTP and WebSocket server](./http-server.md) covers `spindle serve`, API keys, agent listing, thread create/read/list/stop/delete, sending messages, and the live stream.
- [Agent tools](./agent-tools.md) covers operator tool registration, `tools list`, `tools describe`, `invoke`, and `spindle mcp`.
- [Project authoring](./project-authoring.md) covers `init`, `validate`, and `types`.
