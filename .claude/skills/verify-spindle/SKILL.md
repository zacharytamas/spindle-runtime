---
name: verify-spindle
description: Drive the real Spindle runtime from this checkout to prove behavior end to end. Covers the `spindle` CLI (run, chat, send, status, init, validate, types, tools, invoke, mcp) and the HTTP/WebSocket server from `spindle serve`, all offline against a scripted model endpoint. Use when you must show that a change works in the built app rather than only in Vitest, or when you need captured evidence (transcripts, response bodies, stream frames) of a user-facing behavior.
---

# Verify Spindle

Spindle has two user surfaces. The **CLI** (`packages/runtime/dist/cli/main.js`, installed as `spindle`) is the primary one. The **server** (`spindle serve`) exposes the Thread Client API over HTTP and WebSocket. Both run fully offline: CLI commands accept `--script <file>` with canned model responses, and the server reaches a scripted OpenAI-compatible endpoint (`packages/runtime/scripts/recording-endpoint.ts`) through the fixture's `spindle_test` provider.

Every helper lives in `.claude/skills/verify-spindle/scripts/` and takes a **run id** you choose. A run owns `/tmp/spindle-verify/<run-id>/` (override the root with `SPINDLE_VERIFY_ROOT`):

- `state/`: SQLite database, encryption key, API key, operator file, pid files. Deleted at teardown.
- `evidence/`: logs, response bodies, transcripts. Kept after teardown.

Runs are isolated (own port, database, key, operator file, `XDG_CONFIG_HOME`), so several can run side by side. Never drive a server or database a run of yours did not start.

All commands below run from the repository root. `S=.claude/skills/verify-spindle/scripts`.

## Launch

1. Build once per change to `packages/runtime/src`: `pnpm install && pnpm build`. The helpers refuse a `dist` older than any source file.
2. Start the server and scripted model:

   ```sh
   S=.claude/skills/verify-spindle/scripts
   $S/up.sh <run-id> [model-script.json] [project-dir]
   ```

   Defaults are `packages/conformance/fixtures/step-loop` and its `scripts/two-tools.json`. Ready is the last line, `ready http://127.0.0.1:<port> run=/tmp/spindle-verify/<run-id>`, printed only after an authenticated `GET /agents` answers 200 on a fresh database (the server runs its own migrations). On failure `up.sh` prints the reason, tears down whatever it started, and leaves logs in `evidence/`.

3. For CLI journeys, load the run's isolated environment into your shell:

   ```sh
   eval "$($S/env.sh <run-id>)"   # exports RUN, EVIDENCE, repo, cli, fixture, key/config paths, SPINDLE_TEST_BASE_URL
   ```

   A CLI-only check (no server needed) still benefits from a run: it gives you the encryption key `--db` needs, an empty operator file, and an evidence folder.

The scripted endpoint answers request *k* with response *k* of its script for the life of the run, across every thread and process that uses it. A request past the end gets HTTP 400, and the thread ends `failed` / `step_error`. Launch with a script that has enough responses (or `"repeat": true`) for everything the run will send through the server, `invoke`, or `mcp`. CLI `run`/`send`/`chat` with `--script` do not touch the endpoint.

## Doctor

```sh
$S/doctor.sh            # build only: dist exists, is newer than src, prints version and HEAD
$S/doctor.sh <run-id>   # plus: both pids alive with this run's paths, port held by our serve pid, 401 without key, 200 with it
```

Read-only. Run it first whenever anything looks off. Any `FAIL` line means do not drive this instance.

## Drive

- **CLI:** call `node "$cli" <command> …` after `eval "$($S/env.sh <run-id>)"`. `--help` on any command lists current flags. Pipe stdin into `chat` (`printf 'hi\n' | node "$cli" chat …`); it ends at end of input.
- **HTTP:** `$S/api.sh <run-id> <label> <METHOD> <path> [json-body]` sends the run's bearer key, saves the body to `evidence/<label>.json`, appends to `evidence/http.log`, and prints the body then `status <code>`. `NO_AUTH=1` omits the key.
- **WebSocket stream:** `$S/stream.sh <run-id> <label> <thread-id> [seconds]` gets a ticket from `POST /auth/websocket-ticket`, connects to `/threads/<id>/stream?ticket=…`, and writes each frame to `evidence/<label>.jsonl`. Start it in the background, wait for `open` on its stdout, then trigger activity.
- **MCP:** `$S/mcp.sh <run-id> <label> <workspace> <tool> '<arguments-json>'` runs `spindle mcp`, performs the handshake, `tools/list`, and one `tools/call`, waiting for each response before the next request. Transcript goes to `evidence/<label>.jsonl`. Register the tool in `$SPINDLE_CONFIG` first (see `features/agent-tools.md`).

Feature recipes, with exact commands and expected output, are in [`features/README.md`](features/README.md). A proof that uses one entry point is incomplete when the feature file lists others.

## Evidence

Put everything in `$EVIDENCE` (`/tmp/spindle-verify/<run-id>/evidence/`). Redirect CLI output there: `node "$cli" … >"$EVIDENCE/<label>.out" 2>"$EVIDENCE/<label>.err"; echo $? >"$EVIDENCE/<label>.exit"`.

Proof standards:

- Drive the real user path: the built CLI, the HTTP routes, the WebSocket stream, the MCP stdio protocol. Never call internal modules, Vitest helpers, or test-only setters as proof.
- Capture the action and the resulting state: the command or request, its output and exit code or status, then a second read-only view (`status`, `GET /threads/<id>/messages`, a stream frame) that shows the stored effect.
- Check side effects: `evidence/model-requests.jsonl` holds every request body the server, `invoke`, or `mcp` sent to the model, which proves what the prompt and tools looked like. Tool effects show as `tool` messages in the thread.
- The only mock is the model. `recording-endpoint.ts` sits behind the same `openaiCompatible` provider a live endpoint would. `--script` on the CLI replaces the provider entirely, so a CLI `--script` run proves nothing about provider wiring; use the server, `invoke`, or a live model for that.
- A live model is available on request only: set `SPINDLE_TEST_BASE_URL`, `SPINDLE_TEST_API_KEY`, and `SPINDLE_TEST_MODEL` yourself (the `hello-world` and `step-loop` fixtures read them). It spends real money; keep requests few.
- Treat `--trace` and `--dump-requests` output as sensitive before sharing it.

Copy any database reading you need (for example `node "$cli" status … >"$EVIDENCE/status.out"`) before teardown: the database and key are deleted with `state/`.

## Cleanup

```sh
$S/down.sh <run-id>
```

Stops only the serve and endpoint pids this run recorded, after confirming their command lines contain this run's path, then deletes `state/`. It prints `evidence kept in …`; confirm with `ls /tmp/spindle-verify/<run-id>/evidence`. Run it after every failed attempt too. Never `pkill node` or kill by name. `mcp.sh` and `stream.sh` stop their own processes. A `spindle chat` or `run` you backgrounded yourself is yours to kill by pid.

Remove old evidence only when the user no longer needs it: `rm -rf /tmp/spindle-verify/<run-id>`.

## Helpers

| Script | Invocation | Effect |
| --- | --- | --- |
| `up.sh` | `up.sh <run-id> [script.json] [project]` | Launch scripted model + `spindle serve`, mint key, wait until usable |
| `doctor.sh` | `doctor.sh [run-id]` | Read-only health check |
| `env.sh` | `eval "$(env.sh <run-id>)"` | Export the run's isolated CLI environment |
| `api.sh` | `api.sh <run-id> <label> <METHOD> <path> [json]` | Authenticated HTTP call with evidence |
| `stream.sh` | `stream.sh <run-id> <label> <thread-id> [seconds]` | Record WebSocket frames |
| `mcp.sh` | `mcp.sh <run-id> <label> <workspace> <tool> <json>` | MCP handshake, list, one call |
| `down.sh` | `down.sh <run-id>` | Stop our processes, delete state, keep evidence |

`lib.sh` is sourced by the others and is not run directly.

## Not covered yet

- Bun: replace `node "$cli"` with `bun "$cli"` for CLI journeys; the helpers launch the server under Node only.
- `skill`, `key revoke`, `recover`, `validate --package` (needs `npm pack` and may use the network), file attachments, and package endpoints have no recipe yet.
