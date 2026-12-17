# One-shot runs

`spindle run <agent> -m <message>` loads a project, starts a thread in memory, runs the agent until it settles, prints each assistant reply and tool call, and reports the final status and thread id on stderr.

## Sub-features

- `run-tools` executes real tools that a model response requests and feeds their results back.
- `run-tool-error` reports a throwing tool as an error result and keeps the run going.
- `run-trace` prints each execution step with `--trace`.
- `run-dump` prints the provider request bodies with `--dump-requests`.
- `run-sides` runs a two-prompt agent until `maxSessionTurns`.
- `run-files` writes and reads a per-thread file.
- `run-subagents` spawns a child thread and prints its output prefixed with its name.

## How to get to it (user POV)

- `spindle run <agent> --dir <project> --script <responses.json> -m <message>` for offline runs.
- The same without `--script` for a live provider (needs provider env; not part of the offline baseline).

## Driving it with the CLI

Preconditions:

- Baseline from the index. No server is needed; `eval "$($S/env.sh <run-id>)"` is enough.

- **Tools.** Run `node "$cli" run assistant --dir "$fixture" --script "$fixture/scripts/two-tools.json" -m "Save color as blue and read it back" >"$EVIDENCE/run-tools.out" 2>"$EVIDENCE/run-tools.err"; echo $?`. Exit `0`. stdout contains `[tool call] write_note {"key":"color","value":"blue"}`, `[tool result] read_note success: color is blue`, and `The note says the color is blue.`. stderr ends with `spindle: idle (stop_on_response) after 2 steps, thread <id>`.
- **Tool error.** Run `node "$cli" run assistant --dir "$fixture" --script "$fixture/scripts/tool-error.json" -m x`. Exit `0`. stdout contains `[tool result] explode error: Tool explode threw: The explode tool failed on purpose` followed by `The tool failed, so I will answer without it.`.
- **Trace.** Add `--trace` to the text-reply run: `node "$cli" run assistant --dir "$fixture" --script "$fixture/scripts/text-reply.json" --trace -m hi`. Output includes lines starting `step 1 assemble`, `step 1 call             script scripted attempt 1`, and `step 1 tools            none`.
- **Dump requests.** Add `--dump-requests` to the same run. Output includes a JSON body with `"messages"` holding the system prompt `You are a test assistant. Use the tools when the user asks you to.` and the user message `hi`, and a `"tools"` array including `write_note`.
- **Two sides.** Run `node "$cli" run pair --dir packages/conformance/fixtures/sides --script packages/conformance/fixtures/sides/scripts/pair.json -m "Start review"`. stdout shows `from A` then `from B`; stderr ends `idle (max_session_turns) after 2 steps`.
- **Files.** Run `node "$cli" run assistant --dir packages/conformance/fixtures/files --script packages/conformance/fixtures/files/scripts/write_read.json -m "Write and read a file"`. The `write_read` result shows `"path":"/notes/a.txt"` and `"text":"hello"`.
- **Subagents.** Run `node "$cli" run lead --dir packages/conformance/fixtures/subagents --script packages/conformance/fixtures/subagents/scripts/01-spawn.json -m "Research tides"`. stdout shows the `subagent_create` call with `"name":"r1"`, a success result with `"status":"running"`, and lines prefixed `[r1] Tidal reply.`.

## Gotchas

- `--script` replaces the provider entirely. A `--script` run proves execution, tools, and output, never provider wiring or routing.
- Without `--db` the thread is gone when the command exits; `status` cannot see it.
- The subagent run keeps printing after the `spindle: idle …` line: on 2026-12-17 the output was `[r1] Tidal reply.` twice, then `Lead settled.` again. Record what you see; whether the doubled child line is intended has not been checked against the spec.
- `--trace` and `--dump-requests` can show secrets from the project or environment. Review before sharing.
- Other scripts in `$fixture/scripts/` (`never-stops.json`, `sleep.json`, `two-tools-slow.json`) are for limits and timing and can run long.
