# Spindle verification map

This directory is the maintained source for verifying Spindle's user-facing behavior. Read this index, then use the matching feature file as the recipe. Helpers, modes, and launch rules are in [`../SKILL.md`](../SKILL.md).

## Baseline preconditions

- `pnpm install && pnpm build` has run since the last change to `packages/runtime/src`; `$S/doctor.sh` prints `ok   spindle v…`.
- Every command runs from the repository root, after:

  ```sh
  S=.claude/skills/verify-spindle/scripts
  F=packages/conformance/fixtures/step-loop
  id=<new run id>; R=/tmp/spindle-verify/$id
  ```

- The run was started with the mode and model script the feature file names, `up.sh` printed `ready …`, and `$S/doctor.sh $id` passes.
- Drive only runs you created.

## Driving conventions

- Start each recipe from a fresh run unless it says otherwise. Recipes that write to the operator file or a database say so.
- Treat every command as literal. Keep quoted strings and flag spellings.
- The model script decides what the "model" says. Assert on the text it contains, such as `color is blue`.
- Thread ids and times vary. Expected lines written with `<id>` or `…` match any value; compare the rest literally. Capture ids from output (`spindle: thread <id>` in `.err`, `threadId` in HTTP bodies).

## Proof and skip reporting

- CLI proof: the `.cmd`, `.out`, `.err`, and `.exit` files `run.sh` wrote for the label.
- HTTP proof: `evidence/http.log` from `api.sh`, plus a second read of the changed resource.
- Stream and MCP proof: the `.jsonl` transcript the helper wrote.
- Mutation proof includes a second view of the stored value (`GET …/messages`, a stream frame, a later `status`).
- Record the feature id and entry point used with every artifact; use the sub-feature id as the label where it fits.
- Report an unreachable path with the attempted command and the unmet precondition. Do not report a skipped entry point as verified through a different one.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph describing the user-visible behavior, then exactly four H2 sections in this order: `Sub-features`, `How to get to it (user POV)`, `Driving it with <harness>`, `Gotchas`. Keep implementation details out; name only user paths, commands, required state, and observable proof.

## Features

- [One-shot runs](./one-shot-run.md) covers `spindle run` with scripted responses, tool calls, tool errors, `--trace`, `--dump-requests`, two-sided agents, thread files, and subagents. Mode `cli`.
- [Durable threads](./durable-threads.md) covers `run --db`, `status`, `send`, and resuming with `chat --thread`. Mode `cli`.
- [HTTP and WebSocket server](./http-server.md) covers `spindle serve`, API keys, agent listing, thread create/read/list/delete, sending messages, stopping a running thread, and the live stream. Mode `serve`.
- [Agent tools](./agent-tools.md) covers operator tool registration, `tools list`, `tools describe`, `invoke`, and `spindle mcp`. Mode `model`.
- [Project authoring](./project-authoring.md) covers `init`, `validate`, and `types`. Mode `cli`.
