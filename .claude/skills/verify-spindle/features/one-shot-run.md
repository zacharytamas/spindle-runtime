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
- The same without `--script` for a live provider (needs provider credentials; outside this skill).

## Driving it with run.sh

Preconditions:

- `$S/up.sh $id cli` printed `ready mode=cli …`.

- **Tools.** Run `$S/run.sh $id run-tools spindle run assistant --dir $F --script $F/scripts/two-tools.json -m "Save color as blue and read it back"`. `exit 0`. stdout contains `[tool call] write_note {"key":"color","value":"blue"}`, `[tool result] read_note success: color is blue`, and `The note says the color is blue.`. stderr ends with `spindle: idle (stop_on_response) after 2 steps, thread <id>`.
- **Tool error.** Run `$S/run.sh $id run-tool-error spindle run assistant --dir $F --script $F/scripts/tool-error.json -m x`. `exit 0`. stdout contains `[tool result] explode error: Tool explode threw: The explode tool failed on purpose` followed by `The tool failed, so I will answer without it.`.
- **Trace.** Run `$S/run.sh $id run-trace spindle run assistant --dir $F --script $F/scripts/text-reply.json --trace -m hi`. Output includes lines starting `step 1 assemble`, a line `step 1 call             script claude-haiku-5-5 attempt 1` (the fixture's default model id; `--script` answers it), and `step 1 tools            none`.
- **Dump requests.** Run `$S/run.sh $id run-dump spindle run assistant --dir $F --script $F/scripts/text-reply.json --dump-requests -m hi`. Output includes a JSON body whose `"messages"` hold the system prompt `You are a test assistant. Use the tools when the user asks you to.` and the user message `hi`, and whose `"tools"` array includes `write_note`.
- **Two sides.** Run `$S/run.sh $id run-sides spindle run pair --dir packages/conformance/fixtures/sides --script packages/conformance/fixtures/sides/scripts/pair.json -m "Start review"`. stdout shows `from A` then `from B`; stderr ends `spindle: idle (max_session_turns) after 2 steps, thread <id>`.
- **Files.** Run `$S/run.sh $id run-files spindle run assistant --dir packages/conformance/fixtures/files --script packages/conformance/fixtures/files/scripts/write_read.json -m "Write and read a file"`. The `write_read` result shows `"path":"/notes/a.txt"` and `"text":"hello"`.
- **Subagents.** Run `$S/run.sh $id run-subagents spindle run lead --dir packages/conformance/fixtures/subagents --script packages/conformance/fixtures/subagents/scripts/01-spawn.json -m "Research tides"`. stdout shows the `subagent_create` call with `"name":"r1"`, a success result with `"status":"running"`, and lines prefixed `[r1] Tidal reply.`.

## Gotchas

- `--script` replaces the provider entirely. A `--script` run proves execution, tools, and output, never provider wiring or routing.
- Without `--db` the thread is gone when the command exits; `status` cannot see it.
- The subagent run keeps printing after the `spindle: idle …` line: on 2026-12-17 stdout ended with `[r1] Tidal reply.` twice, then `Lead settled.` again. Record what you see; whether the doubled child line is intended has not been checked against the spec.
- `--trace` and `--dump-requests` can show secrets from the project or environment. Review before sharing.
- Other scripts in `$F/scripts/` (`never-stops.json`, `sleep.json`, `two-tools-slow.json`) are for limits and timing and can run long.
