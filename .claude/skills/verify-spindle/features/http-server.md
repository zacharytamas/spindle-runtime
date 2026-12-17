# HTTP and WebSocket server

`spindle serve <project> --db <file>` serves the Thread Client API: authenticated clients list agents, create threads, send messages that run on the server, read and list threads, stop a running thread, delete threads, and watch a thread's live stream over WebSocket.

## Sub-features

- `server-auth` refuses requests without a valid bearer key and accepts a key from `spindle key add`.
- `server-agents` lists creatable agents.
- `server-create` creates a thread for an agent and refuses an unknown agent.
- `server-send` queues a user message that the server runs through the model and tools.
- `server-read` returns the thread with status, and its messages in order.
- `server-list` lists the caller's threads with tags, status, and a preview.
- `server-stream` streams status, message, chunk, and tool events over WebSocket.
- `server-stop` cancels a running thread.
- `server-delete` deletes a thread so later reads answer 404.

## How to get to it (user POV)

- `spindle key add <name> --db <file>` prints an owner key once.
- `spindle serve <project> --db <file> --host 127.0.0.1 --port <n>`, then HTTP with `Authorization: Bearer <key>`:
  `GET /agents`, `POST /threads`, `GET /threads`, `GET /threads/<id>`, `POST /threads/<id>/messages`, `GET /threads/<id>/messages`, `POST /threads/<id>/stop`, `DELETE /threads/<id>`.
- `POST /auth/websocket-ticket` then a WebSocket to `/threads/<id>/stream?ticket=<ticket>`.

## Driving it with api.sh and stream.sh

Preconditions:

- `$S/up.sh $id serve` (default `two-tools.json`: two responses, enough for exactly one send) printed `ready …`, and `$S/doctor.sh $id` passes. Doctor's `API key authenticates` line already proves `server-auth` (401 without the key, 200 with it).
- `server-stop` needs a second run, `$S/up.sh $id2 serve $F/scripts/two-tools-slow.json`, described at the end.

- **Agents.** Run `$S/api.sh $id agents GET /agents`. `status 200`; body `{"agents":[…]}` includes `{"id":"assistant",…,"side_a_backing":"prompt","side_b_backing":"human"}`.
- **No key.** Run `NO_AUTH=1 $S/api.sh $id noauth GET /threads`. `status 401`, body `{"error":{"code":"unauthenticated","message":"Authentication required."}}`.
- **Create.** Run `$S/api.sh $id create POST /threads '{"agent_id":"assistant","tags":["verify"]}'`. `status 200`, body `{"threadId":"<id>","agent_id":"assistant"}`. Set `t=$(sed -E 's/.*"threadId":"([^"]+)".*/\1/' $R/evidence/create.json)`.
- **Unknown agent.** Run `$S/api.sh $id badagent POST /threads '{"agent_id":"nope"}'`. `status 404`, code `agent_not_found`.
- **Stream.** Start `$S/stream.sh $id stream $t 8 >$R/evidence/stream.stdout &` and wait until that file contains `open`.
- **Send.** Run `$S/api.sh $id send POST /threads/$t/messages '{"role":"user","content":"Save color as blue and read it back"}'`. `status 202`, body `{"status":"queued","messageId":"<uuid>"}`.
- **Read.** Repeat `$S/api.sh $id thread GET /threads/$t` until `status.state` is not `running`; it ends `idle` with `reason` `stop_on_response`. Then `$S/api.sh $id messages GET /threads/$t/messages`: `total` `5`, roles in order `user`, `assistant` (with `tool_calls` for `write_note` and `read_note`), `tool` `Saved color`, `tool` `color is blue`, `assistant` `The note says the color is blue.`.
- **Stream proof.** `wait` for `stream.sh`; it exits `0`. `evidence/stream.jsonl` holds `frame` events whose `data.type` is `thread_status` (`running`, then `idle` / `stop_on_response`), `message_data`, `message_chunk`, and `event` with `eventType` `tool_call_started` and `tool_call_done` for both tools, then `{"event":"close","code":1000}`.
- **Model side effect.** `evidence/model-requests.jsonl` has exactly 2 lines; the second contains `color is blue`.
- **List.** Run `$S/api.sh $id list GET '/threads?limit=5'`. The thread appears with `"tags":["verify"]`, `"user_id":"key:verify"`, and `"last_message_preview":"The note says the color is blue."`.
- **Delete.** Run `$S/api.sh $id delete DELETE /threads/$t`. `status 200`, `"deletedCount":1`. Then `$S/api.sh $id gone GET /threads/$t` answers `status 404`, code `thread_not_found`.
- **Stop (second run).** With `id2`/`R2` for the slow run: create a thread as above (`t2`), start `$S/stream.sh $id2 stop-stream $t2 10 >$R2/evidence/stop-stream.stdout &`, wait for `open`, and send `'{"role":"user","content":"Save and wait"}'`. When `$R2/evidence/stop-stream.jsonl` contains a `tool_call_started` event for `nap`, run `$S/api.sh $id2 stop POST /threads/$t2/stop`: `status 200`, `{"status":"stopped"}`. Repeat `GET /threads/$t2` until not `running`; it ends `idle` with `reason` `aborted_by_user`. `GET /threads/$t2/messages` shows the `nap` tool message with `tool_status` `error` and content starting `The execution was aborted before this call's result was stored.`. `$R2/evidence/model-requests.jsonl` has exactly 1 line: the second model call never happened.

## Gotchas

- `POST /threads` answers with `threadId`, not `id`. `GET /threads/<id>` nests the row under `thread`.
- The send is asynchronous (`202 queued`). Poll the thread instead of sleeping a fixed time.
- Stopping an idle thread also answers `200 {"status":"stopped"}` and changes nothing. Only a stop during a run proves cancellation.
- A stop settles when the in-flight tool returns: with `two-tools-slow.json` the thread stays `running` for up to the `nap`'s 3 s after the stop answers.
- The model script is shared by every send in the run. A second send with `two-tools.json` still answers `202`, but the endpoint refuses the model call and the thread ends `failed` / `step_error`.
- `GET /threads/<id>/stream` without a WebSocket upgrade answers `400 invalid_upgrade`. A ticket is single-use, tied to one path, and expires in 60 s; `stream.sh` fetches a fresh one each time.
- The server serves the project and build as loaded at startup. After rebuilding, `doctor.sh` fails the run; launch a new one.
