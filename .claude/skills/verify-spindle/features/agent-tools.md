# Agent tools

An operator registers an agent as a named tool in the operator file. Users then list the registrations, inspect a tool's input schema, call it once from the shell with `invoke`, or expose every registration to Codex or Claude Code through `spindle mcp` over stdio.

## Sub-features

- `tools-list` prints registered aliases without loading projects.
- `tools-describe` loads the project and prints `{ name, description, inputSchema }`.
- `tools-invoke` runs the agent once and prints the answer, as text or JSON.
- `tools-mcp` serves the registrations as MCP tools: handshake, `tools/list`, `tools/call`.

## How to get to it (user POV)

- Add `[tools.<alias>]` to the operator file (`$SPINDLE_CONFIG`, or `~/.config/spindle/config.toml`).
- `spindle tools list`, `spindle tools describe <alias> --json`.
- `spindle invoke <alias> --workspace <dir> -m <message> [--json]`.
- An MCP client launching `spindle mcp --workspace <dir>`.

## Driving it with the CLI and mcp.sh

Preconditions:

- `$S/up.sh <run-id> "$PWD/packages/conformance/fixtures/step-loop/scripts/text-reply.json"` with this run id dedicated to these journeys. Edit the script choice if you need more than one model answer: `invoke` and each MCP `tools/call` each consume one response from the run's endpoint, and `text-reply.json` has exactly one. For both journeys in one run, write a script with `"repeat": true` into `$EVIDENCE` and launch with it.
- `eval "$($S/env.sh <run-id>)"`, then register the tool and make a workspace:

  ```sh
  cat >>"$SPINDLE_CONFIG" <<EOF
  [tools.verify_assistant]
  project = "$fixture"
  agent = "assistant"
  description = "Verification assistant"
  completion = "reply"
  EOF
  mkdir -p "$RUN/workspace"
  ```

- **List.** Run `node "$cli" tools list`. Exit `0`, stdout exactly `verify_assistant`.
- **Describe.** Run `node "$cli" tools describe verify_assistant --json`. Exit `0`, stdout `{"name":"verify_assistant","description":"Verification assistant","inputSchema":{"type":"object","properties":{"message":{"type":"string","pattern":"\\S"}},"required":["message"],"additionalProperties":false}}`.
- **Invoke.** Run `node "$cli" invoke verify_assistant --workspace "$RUN/workspace" -m hi --json`. Exit `0`, stdout `{"ok":true,"text":"Hello! How can I help?"}`. `evidence/model-requests.jsonl` gains one line containing `"content":"hi"`.
- **MCP.** Run `$S/mcp.sh <run-id> mcp-call "$RUN/workspace" verify_assistant '{"message":"hi"}'`. The transcript shows the `initialize` result with `"serverInfo":{"name":"spindle","version":"0.2.0"}`, a `tools/list` result containing `verify_assistant`, and a `tools/call` result `{"content":[{"type":"text","text":"Hello! How can I help?"}]}`.

## Gotchas

- `spindle mcp` refuses `tools/list` sent before it has processed `notifications/initialized` (`-32600 Initialize the MCP session before using tools.`). Piping all requests at once triggers it; `mcp.sh` waits between them.
- On macOS, `spindle mcp` with a named FIFO as stdin never sees end of input and does not exit. `mcp.sh` pipes through `cat` for that reason.
- `tools list` succeeds even when the registered project does not exist; only `describe`, `invoke`, and `mcp` load it.
- `invoke` and `mcp` read the operator file at start. Edit `$SPINDLE_CONFIG` before launching them. The server from `up.sh` loaded the file when it was empty and is unaffected.
- `completion = "session"` (the default) needs the agent to call `state.stopSession({ result })`. The step-loop `assistant` does not, so it would return `no_result`; use `completion = "reply"` with it.
