---
name: verify-spindle
description: Drive the real Spindle runtime from this checkout to prove behavior end to end. Covers the `spindle` CLI (run, chat, send, status, init, validate, types, tools, invoke, mcp) and the HTTP/WebSocket server from `spindle serve`, all offline against a scripted model endpoint. Use when you must show that a change works in the built app rather than only in Vitest, or when you need captured evidence (transcripts, response bodies, stream frames) of a user-facing behavior.
---

# Verify Spindle

Spindle has two user surfaces. The **CLI** (`packages/runtime/dist/cli/main.js`, installed as `spindle`) is the primary one. The **server** (`spindle serve`) exposes the Thread Client API over HTTP and WebSocket. Both run offline: CLI commands accept `--script <file>` with canned model responses, and the server, `invoke`, and `mcp` reach a scripted OpenAI-compatible endpoint (`packages/runtime/scripts/recording-endpoint.ts`) through the step-loop fixture's `spindle_test` provider.

Helpers live in `.claude/skills/verify-spindle/scripts/`. Every one takes a **run id** you choose: letters, digits, `_` and `-`, starting with a letter or digit. A run owns `/tmp/spindle-verify/<run-id>/`, which only your user can read:

- `state/`: databases, encryption key, API key, operator file, run record, pids. Deleted at teardown.
- `evidence/`: logs, captured commands, response bodies, transcripts. Kept after teardown.

Runs are isolated (own port, database, key, operator file, `XDG_CONFIG_HOME`, no inherited provider credentials), so several can run side by side. Never drive a server or database your run did not create. A run id is spent once used: its evidence outlives teardown, so the next attempt needs a new id.

All commands below run from the repository root with `S=.claude/skills/verify-spindle/scripts`.

## Launch

1. Build once per change to `packages/runtime/src`: `pnpm install && pnpm build`. The helpers refuse a `dist` older than any source file.
2. Start a run in the mode the journey needs:

   ```sh
   $S/up.sh <run-id> cli                      # private folder, key, empty operator file, `spindle` for run.sh. No processes.
   $S/up.sh <run-id> model [script.json]      # cli + the scripted model endpoint
   $S/up.sh <run-id> [serve] [script.json]    # model + API key + `spindle serve` of the step-loop fixture (default mode)
   ```

   The default script is `packages/conformance/fixtures/step-loop/scripts/two-tools.json`. The last line is `ready mode=<mode> run=<folder>`, plus `serve=<url>` in serve mode, printed only once the run is usable: in serve mode an authenticated `GET /agents` has answered 200 on the fresh database, whose migrations the server runs itself. On failure `up.sh` prints the reason, stops whatever it started, and keeps logs in `evidence/`.

The scripted endpoint answers request *k* with response *k* of its script for the life of the run, across every thread and process that uses it. A request past the end gets HTTP 400 and the thread ends `failed` / `step_error`. Pick a script with enough responses, or one with `"repeat": true` such as `.claude/skills/verify-spindle/model-scripts/text-reply-repeat.json`. CLI `run`, `send`, and `chat` with `--script` never touch the endpoint.

The server always serves the step-loop fixture, because its provider can only reach the run's endpoint. Do not point the helpers at another project to test it offline: other projects bring their own providers.

## Doctor

```sh
$S/doctor.sh            # build: dist exists, is newer than src, and `spindle --version` runs
$S/doctor.sh <run-id>   # plus: run is live and was launched from the current build, its processes are ours,
                        # and in serve mode the port is our server's, 401 without the key and 200 with it
```

Read-only. Run it first whenever anything looks off. Any `FAIL` line means do not drive this run; launch a new one.

## Drive

- **CLI:** `$S/run.sh <run-id> <label> spindle <command> …`. It runs from the repository root in the run's environment, where `spindle` is this checkout's build. It saves `evidence/<label>.cmd`, `.out`, `.err`, and `.exit`, prints them with `exit <code>` last, and exits with the command's code. Stdin passes through, so `printf 'hi\n' | $S/run.sh <id> chat spindle chat …` works. For shell syntax use `$S/run.sh <id> <label> bash -c '…'`; inside it `$RUN`, `$EVIDENCE`, and `$FIXTURE` are set. `--help` on any command lists current flags.
- **HTTP:** `$S/api.sh <run-id> <label> <METHOD> <path> [json-body]` sends the run's bearer key, saves the body to `evidence/<label>.json`, appends to `evidence/http.log`, and prints the body then `status <code>`. `NO_AUTH=1` omits the key.
- **WebSocket stream:** `$S/stream.sh <run-id> <label> <thread-id> [seconds]` gets a ticket from `POST /auth/websocket-ticket`, connects to `/threads/<id>/stream?ticket=…`, and appends `{event, data}` JSON lines to `evidence/<label>.jsonl`. Start it in the background, wait for `open` on its stdout, then trigger activity. It exits 1 if the socket never opens or closes abnormally.
- **MCP:** `$S/mcp.sh <run-id> <label> <workspace> <tool> '<arguments-json>'` runs `spindle mcp` and performs the handshake, `tools/list`, and one `tools/call`, writing `{direction, message}` JSON lines to `evidence/<label>.jsonl`. It exits 1 on any protocol error or an `isError` result. Register the tool first (see `features/agent-tools.md`).

Feature recipes, with exact commands and expected output, are in [`features/README.md`](features/README.md). A proof that uses one entry point is incomplete when the feature file lists others.

## Evidence

Everything lands in `/tmp/spindle-verify/<run-id>/evidence/`, readable only by your user. It holds prompts, replies, and request bodies in plain text: treat it as sensitive.

Proof standards:

- Drive the real user path: the built CLI, the HTTP routes, the WebSocket stream, the MCP stdio protocol. Never call internal modules, Vitest helpers, or test-only setters as proof.
- Capture the action and the resulting state: the command or request, its output and exit code or status, then a second view that shows the stored effect (`GET /threads/<id>/messages`, a stream frame, a later `status`).
- `spindle status` is not read-only: it first settles executions whose process is gone. When investigating a crash or recovery, capture the stored state before running it.
- Check side effects: `evidence/model-requests.jsonl` holds every request body sent to the scripted model, which proves what the prompt and tools looked like. Tool effects show as `tool` messages in the thread.
- The only mock is the model. `recording-endpoint.ts` sits behind the same `openaiCompatible` provider a live endpoint would. CLI `--script` replaces the provider entirely, so a `--script` run proves nothing about provider wiring; use the server, `invoke`, or `mcp` for that.
- Live models are outside this skill: runs strip provider credentials. Use one only when the user asks, outside the helpers, with few requests.
- Treat `--trace` and `--dump-requests` output as sensitive before sharing it.

Save any database reading you need before teardown: the database and key go with `state/`. The database seals some values (thread environment values and secret classifications) but message content is stored readable, which is why the run folder is private.

## Cleanup

```sh
$S/down.sh <run-id>
```

Stops the endpoint and server only while each still has this run's folder in its arguments and the start time recorded at launch, then deletes `state/`. It prints `evidence kept in …`. Run it after every failed attempt too. Never `pkill node` or kill by name. `run.sh`, `mcp.sh`, and `stream.sh` wait for their own processes. A process you backgrounded yourself is yours to kill by pid.

Remove old evidence only when the user no longer needs it: `rm -rf /tmp/spindle-verify/<run-id>`.

## Not covered yet

- Bun: the helpers run everything under Node.
- `skill`, `key revoke`, `recover`, `validate --package` (needs `npm pack` and may use the network), file attachments, and package endpoints have no recipe yet.
