# HTTP and WebSocket server

`spindle serve <project> --db <file>` serves the Thread Client API: authenticated clients list agents, create threads, send messages that run on the server, read and list threads, stop and delete them, and watch a thread's live stream over WebSocket.

## Sub-features

- `server-auth` refuses requests without a valid bearer key and accepts a key from `spindle key add`.
- `server-agents` lists creatable agents.
- `server-create` creates a thread for an agent and refuses an unknown agent.
- `server-send` queues a user message that the server runs through the model and tools.
- `server-read` returns the thread with status, and its messages in order.
- `server-list` lists the caller's threads with tags and status.
- `server-stop` stops a thread.
- `server-delete` deletes a thread so later reads answer 404.
- `server-stream` streams status, message, chunk, and tool events over WebSocket.

## How to get to it (user POV)

- `spindle key add <name> --db <file>` prints an owner key once.
- `spindle serve <project> --db <file> --host 127.0.0.1 --port <n>`, then HTTP with `Authorization: Bearer <key>`:
  `GET /agents`, `POST /threads`, `GET /threads`, `GET /threads/<id>`, `POST /threads/<id>/messages`, `GET /threads/<id>/messages`, `POST /threads/<id>/stop`, `DELETE /threads/<id>`.
- `POST /auth/websocket-ticket` then a WebSocket to `/threads/<id>/stream?ticket=<ticket>`.

## Driving it with api.sh and stream.sh

Preconditions:

- `$S/up.sh <run-id>` with the default `two-tools.json` script (two responses, enough for exactly one send) printed `ready …`, and `$S/doctor.sh <run-id>` passes. `doctor.sh` already proves `server-auth` (401 without the key, 200 with it).

- **Agents.** Run `$S/api.sh <run-id> agents GET /agents`. `status 200`; body `{"agents":[…]}` includes `{"id":"assistant",…,"side_a_backing":"prompt","side_b_backing":"human"}`.
- **No key.** Run `NO_AUTH=1 $S/api.sh <run-id> noauth GET /threads`. `status 401`, body `{"error":{"code":"unauthenticated","message":"Authentication required."}}`.
- **Create.** Run `$S/api.sh <run-id> create POST /threads '{"agent_id":"assistant","tags":["verify"]}'`. `status 200`, body `{"threadId":"<id>","agent_id":"assistant"}`. Set `id` from it.
- **Unknown agent.** Run `$S/api.sh <run-id> badagent POST /threads '{"agent_id":"nope"}'`. `status 404`, code `agent_not_found`.
- **Stream.** Start `$S/stream.sh <run-id> stream "$id" 8 &` and wait until it prints `open`.
- **Send.** Run `$S/api.sh <run-id> send POST "/threads/$id/messages" '{"role":"user","content":"Save color as blue and read it back"}'`. `status 202`, body `{"status":"queued","messageId":"<uuid>"}`.
- **Read.** After about 2 s run `$S/api.sh <run-id> thread GET "/threads/$id"`. `status.state` is `idle` with `reason` `stop_on_response`. Then `$S/api.sh <run-id> messages GET "/threads/$id/messages"`: `total` `5`, roles `user`, `assistant` (with `tool_calls` for `write_note` and `read_note`), `tool` `Saved color`, `tool` `color is blue`, `assistant` `The note says the color is blue.`.
- **Stream proof.** After `stream.sh` exits, `evidence/stream.jsonl` holds frames of type `thread_status` (`running`, then `idle` / `stop_on_response`), `message_data`, `message_chunk`, and `event` with `eventType` `tool_call_started` and `tool_call_done` for both tools, then `{"event":"close","code":1000}`.
- **Model side effect.** `evidence/model-requests.jsonl` has exactly 2 lines; the second contains both tool results.
- **List.** Run `$S/api.sh <run-id> list GET '/threads?limit=5'`. The thread appears with `"tags":["verify"]`, `"user_id":"key:verify"`, and a `last_message_preview`.
- **Stop.** Run `$S/api.sh <run-id> stop POST "/threads/$id/stop"`. `status 200`, body `{"status":"stopped"}`.
- **Delete.** Run `$S/api.sh <run-id> delete DELETE "/threads/$id"`. `status 200`, `"deletedCount":1`. Then `$S/api.sh <run-id> gone GET "/threads/$id"` answers `status 404`, code `thread_not_found`.

## Gotchas

- `POST /threads` answers with `threadId`, not `id`. `GET /threads/<id>` nests the row under `thread`.
- The send is asynchronous (`202 queued`). Poll `GET /threads/<id>` until `status.state` is not `running` instead of sleeping a fixed time when a script is slow.
- The model script is shared by every send in the run. A second send with `two-tools.json` still answers `202`, but the endpoint refuses the model call and the thread ends `"state":"failed"`, `"reason":"step_error"`. Launch with a longer script or one with `"repeat": true` for multi-send journeys.
- `GET /threads/<id>/stream` without a WebSocket upgrade answers `400 invalid_upgrade`. A ticket is single-use, tied to one path, and expires in 60 s; `stream.sh` fetches a fresh one each time.
- The server serves the project as loaded at startup. Relaunch the run after changing the project or rebuilding.
- `spindle serve` loads the operator file at startup; the helpers point it at the run's empty `state/spindle.toml`, so routes from the user's `~/.config/spindle/config.toml` never apply.
