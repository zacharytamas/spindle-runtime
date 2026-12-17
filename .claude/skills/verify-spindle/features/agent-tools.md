# Agent tools

An operator registers an agent as a named tool in the operator file. Users then list the registrations, inspect a tool's input schema, call it once from the shell with `invoke`, or expose every registration to Codex or Claude Code through `spindle mcp` over stdio.

## Sub-features

- `tools-list` prints registered aliases without loading projects.
- `tools-describe` loads the project and prints `{ name, description, inputSchema }`.
- `tools-invoke` runs the agent once and prints the answer, as text or JSON.
- `tools-mcp` serves the registrations as MCP tools: handshake, `tools/list`, `tools/call`.

## How to get to it (user POV)

- Add `[tools.<alias>]` to the operator file (`SPINDLE_CONFIG`, or `~/.config/spindle/config.toml`).
- `spindle tools list`, `spindle tools describe <alias> --json`.
- `spindle invoke <alias> --workspace <dir> -m <message> [--json]`.
- An MCP client launching `spindle mcp --workspace <dir>`.

## Driving it with run.sh and mcp.sh

Preconditions:

- `$S/up.sh $id model .claude/skills/verify-spindle/model-scripts/text-reply-repeat.json` printed `ready mode=model …`. The repeating script answers every `invoke` and `tools/call`.
- The tool is registered in the run's operator file and a workspace exists:

  ```sh
  cat >>$R/state/spindle.toml <<EOF
  [tools.verify_assistant]
  project = "$PWD/$F"
  agent = "assistant"
  description = "Verification assistant"
  completion = "reply"
  EOF
  mkdir $R/state/workspace
  ```

- **List.** Run `$S/run.sh $id tools-list spindle tools list`. `exit 0`, stdout exactly `verify_assistant`.
- **Describe.** Run `$S/run.sh $id tools-describe spindle tools describe verify_assistant --json`. `exit 0`, stdout `{"name":"verify_assistant","description":"Verification assistant","inputSchema":{"type":"object","properties":{"message":{"type":"string","pattern":"\\S"}},"required":["message"],"additionalProperties":false}}`.
- **Invoke.** Run `$S/run.sh $id tools-invoke spindle invoke verify_assistant --workspace $R/state/workspace -m hi --json`. `exit 0`, stdout `{"ok":true,"text":"Hello! How can I help?"}`. `evidence/model-requests.jsonl` gains one line containing `"content":"hi"`.
- **MCP.** Run `$S/mcp.sh $id tools-mcp $R/state/workspace verify_assistant '{"message":"hi"}'`. Exit `0`. The transcript's `recv` messages are the `initialize` result with `"serverInfo":{"name":"spindle","version":"0.2.0"}`, a `tools/list` result containing `verify_assistant`, and a `tools/call` result `{"content":[{"type":"text","text":"Hello! How can I help?"}]}`.

## Gotchas

- `spindle mcp` refuses `tools/list` sent before the `initialize` response (`-32600 Initialize the MCP session before using tools.`). A client that writes every request at once hits it; `mcp.sh` waits for each response.
- On macOS, `spindle mcp` with a named FIFO as stdin never sees end of input and does not exit. Real clients and `mcp.sh` use ordinary pipes.
- With a script that runs out, `invoke --json` prints an `"ok":false` object and the MCP call returns `isError: true` with `failed: The invocation failed.`; `mcp.sh` then exits `1`.
- `tools list` succeeds even when the registered project does not exist; only `describe`, `invoke`, and `mcp` load it.
- `invoke` and `mcp` read the operator file at start. Edit it before launching them.
- `completion = "session"` (the default) needs the agent to call `state.stopSession({ result })`. The step-loop `assistant` does not, so it would return `no_result`; use `completion = "reply"` with it.
