# The client API (M5) plan

**Not started.** `docs/design/client-api.md` holds the rules, and "note rule N" below is its rule N. "Server rule N" is a rule of `docs/design/server.md`. `docs/plans/milestones.md` says where the work stands. No adversarial review has read the note or this plan yet. Rule 2 of "Rules for the next milestones" allows one pass before the tests are written.

M5 splits into ten pull requests. Each has one structural change. Each lands from `main` after the one before it, and at most three are open at once (rule 3). M4's pull requests that grew past about 1,500 changed lines took three or more fix rounds, so each section below estimates a size. A brief whose estimate passes 1,500 lines splits before its tests are written.

| PR | What it builds | Needs | Ledger ids |
|---|---|---|---|
| M5-1 | A WebSocket spike, and the platform members it proves | | none |
| M5-2 | Owners, scoped keys, the runtime route table, and the thread read | | 19 |
| M5-3 | Agents, thread create, and thread update | M5-2 | 19 |
| M5-4 | The stream's transport: tickets, the upgrade, the snapshot, the heartbeat | M5-1, M5-2 | 19 |
| M5-5 | The thread listing | M5-3 | 8 |
| M5-6 | Message reads, file reads, and message delete | M5-2 | 19 |
| M5-7 | Send and stop | M5-2 | 16 |
| M5-8 | The durable feed: status and message frames from every process | M5-4, M5-7 | 14 |
| M5-9 | Live frames: drafts, chunks, and events | M5-8 | 18 |
| M5-10 | Thread deletion, and the end-to-end lane | M5-8 | 23 |

The 155 ids are the 149 planned and 6 partial entries that the ledger tags M5. M5-1 and M5-2 change different modules, so they may be open together. Once M5-2 lands, M5-3, M5-4, and M5-6 may be open together.

Before a pull request starts, the operator answers the note's questions it depends on:

- **M5-2** needs question 2, the default scope of a new key.
- **M5-6** needs question 3, deleting a message on a terminated thread.
- **M5-7** needs question 5, the `providerOptions` request tier.
- **M5-9** needs question 4, live frames across processes.
- **None** needs question 1, the official client: every test speaks raw HTTP and WebSocket.
- **M5-4** also waits for M5-1's spike report on Bun.

## How each pull request runs

- **The brief.** One page in `docs/plans/briefs/m5-<n>.md`. It states:
  - the note rules it builds;
  - the modules below, which are the only ones the pull request may touch;
  - the failure modes below, with a failing test for each;
  - a cap of 60 lines per function (rule 1).

  It carries the clean-room, Effect v4, platform-folder, and import rules of `CLAUDE.md`. No new responsibility goes into `execution/thread-state.ts` or `execution/assemble.ts` beyond wiring a member. `server/request.ts` keeps the order of server rule 3 and gains only the dispatch to `server/routes.ts`, so it does not become the next hotspot.
- **Tests first.** GPT-6.2 Astra writes the failing tests from the spec text and the note, and Claude Opus 5.5 builds (rule 5). In Claude Code, Astra is reached through T3's `delegate_task`. A review that runs on the session model instead is not cross-family, and the pull request body says so. Every test speaks raw HTTP and WebSocket through Spindle's own helpers: `test/server/app.ts`, `test/server/live.ts`, and a WebSocket client helper that M5-1 adds.
- **Review.** Every pull request gets a behavior audit. Findings block only under rule 4. There are at most two fix rounds. Automated bot comments are batched into fix round 1 or 2. A pull request that still fails after round 2 goes to the operator.
- **Checks.** Run one test file while iterating. Run the full check once at the end, on Node and on Bun (rule 7). Each pull request sets its own ledger entries and `DIVERGENCES.md` entries. It adds the statements with no keyword that are listed below to `requirements.extra.json`.
- **Performance** is reported and not gated (rule 6). One guard applies: the cost of a step must not grow with the length of the thread. M5-5 and M5-8 add triggers to the message write path, so each reports the step benchmark against its base.

## M5-1. A WebSocket spike, and the platform members it proves

- **Scope.** Note rules 35 to 37. First the spike: a test-only echo app, served through `HttpServerLive` on Node and on Bun. It answers each question below with a test that passes on Node, and passes on Bun or records why not. Then it lands what the answers support:
  - the `outboundBytes(request)` member of the platform module;
  - `websocket: { maxPayload }` in `HttpServerLive`;
  - TCP keepalive on an accepted socket;
  - a WebSocket client helper for tests.
- **The questions.**
  1. Does `HttpServerRequest.upgrade` return a working `Socket` through Bun's `node:http` and its `ws` mapping?
  2. Does a refusal answered before `upgrade` reach the client as an HTTP response with its status and body?
  3. Does `writableLength` of the request's socket grow while the peer does not read, and fall when it drains?
  4. Does a frame over `maxPayload` close the connection with 1009?
  5. Does `setKeepAlive` apply to the upgraded socket?
  6. Does a text frame arrive at the reader as a string?
  7. Does the layer's shutdown send 1001?
- **If Bun fails question 1 or 2,** the pull request lands the Node half with Bun tests marked as a known gap, and the operator chooses before M5-4 (note rule 37).
- **Ledger.** None.
- **Modules.** `platform/Platform.ts`, `platform/shared.ts`, `platform/node.ts`, `platform/bun.ts`, a new `test/platform/websocket.test.ts`, and a new `test/server/socket.ts` for the client helper.
- **Failure modes.** A slow reader's buffer goes uncounted, so the 4 MiB cap could never fire. A refused upgrade closes the socket with no HTTP response, against Client API §3.2 item 3. Bun's `ws` mapping ignores `maxPayload`.
- **Size.** About 400 lines.

## M5-2. Owners, scoped keys, the runtime route table, and the thread read

- **Scope.** Note rules 1 to 12, 15, and 16.
  - Migration `0024_owners`: `threads.owner`, with the trigger that copies a child's owner from its parent; `threads.tags`; and `api_keys.scope`, which is `admin` for existing rows.
  - `spindle key add --admin`, with the default that question 2 settles.
  - The scoped policy in `server/auth.ts`.
  - `server/routes.ts`: every runtime route, the reserved first segments, and the definition issue for a package route that begins with one.
  - The JSON body reader, query parsing, and the extended error table.
  - The timestamp converters.
  - `GET threads/{id}`.
- **Ledger.** `specification:threads/client-api:` `14da923f`, `3514aab2`, `d9e56a97`, `e2fedec8`, `a7366fa9`, `8e022256`, `9a043b83`, `b37e6cf3`, `d2250172`, `2487b55b`, `1ea80aea`, `ed8c882c`, `a3b04d2b`, `76181117`, `e0e1a6f8`, `88ebcfdb`; `infrastructure:runtime:` `1018e374`; `specification:threads/execution-state:` `1a0354bc` and `7029c151`, both partial.
  - `3514aab2` binds a client of the API, and Spindle ships none, so the audit decides whether it is `not-testable`.
  - `9a043b83` is a MAY that Spindle does not take.
  - `14da923f` is a MAY. The audit decides whether the extra error codes witness it.
- **Modules.** New: `server/routes.ts`, `server/body.ts`, `server/api/thread.ts`, `server/time.ts`, and `store/migrations/0024_owners.ts`. Changed: `server/match.ts`, `server/request.ts` (dispatch only), `server/auth.ts`, `store/keys.ts`, `cli/key.ts`, `store/schema.ts`, `store/model.ts`, `store/sqlite.ts` (the migration list), and `registry/validate.ts`.
- **Failure modes.**
  - An owner key reads another owner's thread and gets 403.
  - An anonymous request for a missing thread gets 401.
  - A credential in the query string is ignored.
  - Each of these gets 400 with fixed text and no echo: a body that is not JSON, a JSON array body, a count of `1e3`, `-1`, or `2^53`.
  - A store failure maps to 500, never to 404.
  - Every M4 key is `admin` after the migration.
  - A raw insert of a child under an owned root takes the owner.
  - A package route `messages/x.get.ts` is a definition issue.
  - A package catch-all does not serve `POST fs/a`.
  - A thread whose stored reason is `handoff`, `handler_error`, or a code no table holds reads back that code unchanged, and `spindle status` prints it raw.
  - A thread read and `state.status()` at one moment are equal.
- **Size.** About 1,200 lines.

## M5-3. Agents, thread create, and thread update

- **Scope.** Note rules 13, 14, 23, 24, and 57.
  - `GET agents`, with the creatable set and the `primary` filter.
  - `POST threads`: owner, tags, and `env` written as sealed `secret` values in one transaction, with no start.
  - `PATCH threads/{id}`.
  - `spindle validate` lists each composed relationship's required parent hooks.
- **Ledger.** `specification:threads/client-api:` `7039e594`, `6cd3f1b4`, `d1689dce`, `1f9ebd0b`, `d20086c5`, `af32a454`, `b64f2c5d`, `cd4fdfcf`, `64e9475a`, `ab532b8e`, `e5f1d82b`, `11431545`, `ca9671fc`, `28e98c0a`, `d2c66a1f`, `d7aab1fa`; `infrastructure:runtime:` `ef2bea18`; `specification:agents:` `33001fe2` (partial) and `afee8031`.
- **Modules.** New: `server/api/agents.ts`. Changed: `server/api/thread.ts`, `store/ThreadStore.ts` (`createThread` takes owner and tags, and a new `setTags`), `registry/resolve.ts` (only to export the creatable set), `cli/validate.ts`, and `DIVERGENCES.md` ("Parent hooks have no composition UI").
- **Failure modes.**
  - A packed agent that is not an entry agent answers 404 on create, and `GET agents` does not list it.
  - A non-primary agent is listed with no filter, and left out with `primary=true`.
  - `primary=TRUE` is not the string `true`.
  - A create stores no queue row, and its status is idle with `since` 0.
  - An `env` value is sealed and typed `secret`, and the response never holds it.
  - An `env` member whose value is a number answers 400.
  - 101 tags answer 400.
  - `PATCH {}` answers 400.
  - `PATCH` on a terminated thread succeeds.
  - Two keys create threads, and each owns its own.
- **Size.** About 900 lines.

## M5-4. The stream's transport

- **Scope.** Note rules 38 to 43, without the feed cursor, which M5-8 adds.
  - `POST auth/websocket-ticket`, with the in-memory ticket table and its per-key cap.
  - The stream route: caller from the ticket or the bearer key, rule 3's steps, 400 for a request that is not an upgrade, and the query parameters.
  - The connection table, `--max-streams`, the snapshot, the heartbeat, and the 4 MiB output cap.
  - Closing a revoked key's connections at the control poll.
- **Ledger.** `specification:threads/client-api:` `83720726`, `653f5213`, `cb8915ae`, `76165de4`, `05456b1a`, `addf6b15`, `e9f2105f`, `88e7aab4`, `5a80f0da`, `c86417e2`, `89edd5c2`, `2f26853f`, `4cb1d1f4`, `06170ebe`, `c07bbddf`, `92083966`, `a294b6e9`; `infrastructure:runtime:` `6276e36c` and `144d6193`.
- **Modules.** New: `server/tickets.ts`, `server/stream.ts`, and `server/connections.ts`. Changed: `server/routes.ts`, `server/request.ts` (dispatch only), `cli/serve.ts` (`--max-streams` and the revocation sweep), and `store/keys.ts` (the keys revoked since a time).
- **Failure modes.**
  - **Ticket refusals.** Each answers 401, before the handshake, with an HTTP body:
    - a replayed ticket;
    - an expired one, on a test clock;
    - one presented on a path that differs only by a trailing slash, by `%2e`, or by a query;
    - one whose key was revoked between issue and upgrade.
  - **Issuance refusals.** A ticket request whose `pathname` has `..`, `%2F`, `%5c`, or `#` answers 400, and so does one that names no stream route.
  - **Revocation.** A key revoked after its upgrade loses the connection with 1008 within one poll.
  - **A ticket as a credential.** A ticket in `Authorization` gets 401 on `GET threads/{id}`.
  - **Not an upgrade.** It answers 400, but only after 401, 404, and 403.
  - **Caps.** A 33rd ticket evicts the key's oldest. A 1,025th connection gets 503.
  - **Heartbeat.** `stream_ping` gets `stream_pong` on that connection alone, and the thread's status and revision do not change. A binary frame is ignored. A 5 KiB frame closes with 1009.
  - **Snapshots.** Two connections each get their snapshot first.
  - **Slow reader.** A peer that stops reading is closed with 1013, and a run producing frames is not slowed.
- **Size.** About 1,300 lines.

## M5-5. The thread listing

- **Scope.** Note rules 11 and 17 to 19.
  - Migration `0025_listing`:
    - `threads.last_activity_at`, filled from `max(created_at, run_since, latest message)`, and its two triggers;
    - `thread_counts`, and its triggers on insert, delete, and `agent_id` update;
    - the four thread indexes;
    - `messages_by_time` and `messages_visible`.
  - `GET threads`, and the preview.
- **Ledger.** `specification:threads/client-api:` `03bfe8e9`, `baf2d169`, `232cf635`, `9ad8428e`, `3011d2e9`, `d66968a2`, `6a1b58e9`, `555fec05`.
- **Modules.** New: `store/listing.ts`, `server/api/threads.ts`, and `store/migrations/0025_listing.ts`. Changed: `execution/projection.ts`, to export a projector for one message, which the preview uses.
- **Failure modes.**
  - An owner key lists only its own threads, and `total` matches.
  - `total` and `hasMore` are exact at the page boundary, and after a handoff moves a thread to another agent.
  - Threads with equal `last_activity_at` list in the same order on every read.
  - `limit=5000` returns at most 1,000 entries, with `hasMore` true.
  - A silent last message is skipped by the preview.
  - A value classified after the message was stored is redacted in the preview, and the 200-code-point cut never splits a redaction marker.
  - A definition removed from the project lists with `agent.title` equal to the agent's name.
  - `EXPLAIN QUERY PLAN` over 10,000 threads shows an index for each of the four forms.
  - The step benchmark with the new triggers is reported against the base.
- **Size.** About 900 lines.

## M5-6. Message reads, file reads, and message delete

- **Scope.** Note rules 7, 20 to 22, and 27.
  - `GET messages`, ordered by `created_at` and then `seq`, in one snapshot.
  - `GET fs/{path}`: chunks streamed, the headers, and the MIME type check.
  - `DELETE messages/{id}`.
  - The change to thread-ownership decision 9, only if question 3 adopts it. Otherwise the brief records the divergence. Then the five status-table entries of M5-10 stay partial, because each one carries §3.2 item 6.
- **Ledger.** `specification:threads/client-api:` `6ee6fb3c`, `99f5854d`, `94092bde`, `5cd8dd4a`, `1c39a775`, `8f95c019`, `5d858ef9`, `feb89bde`, `7c3f9961`, `421dad93`, `b7e4c457`, `fef869c6`, `24f2a5a5`, `dc2f17e8`, `ed1f93c8`, `87e7bcf2`, `edede3a6`, `9d1546ba`; `specification:threads/messages:` `79171656` (partial).
- **Modules.** New: `server/api/messages.ts`, `server/api/files.ts`, and `store/message-pages.ts`, which keeps the time-ordered read out of `MessageStore.ts`. Changed: `store/FileStore.ts` (a read of one chunk by index) and `store/database.ts` (`authorize`, for question 3 only).
- **Failure modes.**
  - A hook-chosen, backdated `created_at` reads in time order through the API, and in `seq` order through `getMessages`.
  - `desc` with an offset selects from the newest end, and returns the page oldest first.
  - `includeSilent=TRUE` and `includeSilent=1` mean false.
  - `depth=-1` answers 400.
  - A page holding a message whose id would redact answers 500.
  - A 3 MiB file streams as three chunk reads.
  - `text/html; charset=utf-8` and `IMAGE/SVG+XML` get `attachment`.
  - A stored MIME type that holds CR or LF goes out as `application/octet-stream`.
  - A `%2F` segment answers 400. A directory answers 404.
  - Deleting a message whose calls are open answers 409.
  - Deleting a call-bearing message deletes its results.
  - A delete on a terminated thread commits, under question 3.
- **Size.** About 1,100 lines.

## M5-7. Send and stop

- **Scope.** Note rules 25, 26, and 28.
  - Migration `0026_send`: `queue.message_id` and `threads.stop_flow`.
  - `POST messages`: validation, attachments stored in the admission's transaction, and a 202 only after the commit.
  - The drain stores a queued message under its admitted id, and ignores a hook's new id with a warning.
  - `POST stop`: the local abort, and the durable request that the holder's control poll reads.
  - Settlement clears `stop_flow`.
  - The ledger edit for `specification:providers:da82bb5b` that question 5 settles.
- **Ledger.** `specification:threads/client-api:` `1d85bce4`, `8ab33159`, `e268a214`, `de04092f`, `4567764e`, `4aa88156`, `4c848cde`, `2eb0a98d`, `4a694666`, `c147b37c`, `bef0bff6`, `9d152e8d`, `1daf26ce`, `cc0a9b81`; `infrastructure:runtime:` `1ead943d`; `specification:providers:` `da82bb5b`. Under the recommended answer to question 5, `da82bb5b` is retagged to M7 and stays planned. `9d152e8d` is a MAY that Spindle does not take.
- **Modules.** New: `server/api/send.ts`, `server/api/stop.ts`, and `store/migrations/0026_send.ts`. Changed:
  - `execution/ThreadSupervisor.ts`: a send that admits and returns, and the poll's read of `stop_flow`. Wiring only.
  - `store/database.ts`: the queue insert writes `message_id`.
  - `store/RunStore.ts`: `release` clears `stop_flow`, and `owned` returns it.
  - `execution/drain.ts` and `execution/messages.ts`: the admitted id.
- **Failure modes.**
  - A failure injected between the queue insert and the commit returns no 202 and delivers nothing.
  - Invalid base64 answers 400 and stores no file.
  - An injected file-store failure answers 5xx and leaves no queue row.
  - Whitespace-only content with no attachments answers 400.
  - A terminated thread answers 423.
  - A send clears the tree's hold.
  - A hook that renames a queued message is ignored, with a warning that names neither id's content.
  - A stop with no run writes nothing: the row, the revision, and the feed are unchanged.
  - A local run stops with `aborted_by_user`.
  - A run held by a second real process stops at that process's poll.
  - A `stop_flow` left from an earlier run does not stop the next one.
  - The 202 arrives before the run that the message starts has settled.
- **Size.** About 1,200 lines.

## M5-8. The durable feed

- **Scope.** Note rules 40 (the cursor), 44 to 46, 51 (for `message_data`), 52 (for durable frames), and 53.
  - Migration `0027_feed`: the `feed` table, its triggers, and an index on `at`.
  - The tail fiber in `serve`.
  - Pruning in every process's control poll.
  - The 1013 close when the tail is behind.
  - `thread_status` and `message_data` frames, including queued drafts and failed deliveries.
  - The `includeSilent` filter.
- **Ledger.** `specification:threads/client-api:` `f6c28f2c`, `d5f22ead`, `a1216d28`, `6fcdbb1d`, `7e381f67`, `f46bce0b`, `4f3c02b1`, `51d6adb6`, `619c19d7`; `infrastructure:runtime:` `39a42f3c` and `af14c82f`; `specification:threads/execution-state:` `bc901e39`, `0b742b09`, and `ff3ed10f` (partial). `4f3c02b1` binds a client, and the audit decides whether it is `not-testable`.
- **Modules.** New: `store/feed.ts`, `server/feed-tail.ts`, and `store/migrations/0027_feed.ts`. Changed: `server/stream.ts` (the cursor), `server/connections.ts` (filters), and `execution/ThreadSupervisor.ts` (one prune call in the poll).
- **Failure modes.**
  - A second real process, a CLI command, writes a message, and the server's connection receives its `message_data`.
  - `running`, `idle`, `running` within one tail interval produce three frames, each with its own status.
  - A message updated twice produces two frames, both holding the latest record.
  - A message deleted before the tail reads its row produces nothing.
  - A tail paused past 30 seconds closes every connection with 1013.
  - A `message_data` frame deep-equals a read of the same message at the same moment.
  - A silent message is not sent without `includeSilent`.
  - A queued message's draft is `pending` under the id the 202 returned, then `completed` under the same id.
  - A failed delivery's draft ends `failed`.
  - A message delete sends no frame.
  - Feed rows older than 30 seconds are gone after a poll.
  - The step benchmark with the feed triggers is reported against the base.
- **Size.** About 1,300 lines.

## M5-9. Live frames

- **Scope.** Note rules 6 (the event timestamp), 47 to 51, and 52 (for live frames).
  - The `LiveFrames` service, with its no-op default and `serve`'s layer.
  - The provisional assistant id, taken at the first delta.
  - Drafts, `message_chunk`, and `reasoning_chunk` from `applyChunk`.
  - The online redactor.
  - The `failed` end of a draft.
  - `state.emit`, with its JSON check and redaction.
  - The `tool_call_started` and `tool_call_done` events.
  - The `reasoning` and `depth` filters.
- **Ledger.** `specification:threads/client-api:` `ec74a201`, `84e9d49d`, `8907e008`, `e482b1ab`, `c3567c46`, `a467d50b`, `50378f53`, `e735b5ce`, `593ff806`; `infrastructure:runtime:` `07d79ad5`, `f88cd91d`, `51d9e7cd`; `specification:hooks:` `cf1fb96d` and `eaca9825`; `specification:threads:` `682ba8c5`, `3568b54d`, `b1cf2198`; `specification:threads/messages:` `2d964c36` (partial).
- **Modules.** New: `execution/live.ts`, `execution/chunk-redactor.ts`, and `execution/emit.ts`. Changed:
  - `execution/call.ts`: the delta sink in `applyChunk`.
  - `execution/prompt-tool.ts` and `execution/messages.ts`: the provisional id.
  - `execution/tool-lifecycle.ts`: the two events.
  - `execution/thread-state.ts`: the wiring of `emit` only.
  - `server/connections.ts`: the live layer.
  - `cli/serve.ts`: providing that layer.
- **Failure modes.**
  - **Redaction.**
    - A secret split across three deltas never appears in the concatenated chunk text.
    - A value classified mid-stream is redacted from later bytes.
    - A held tail is flushed, redacted, when the response is stored.
  - **Filters.**
    - Reasoning chunks never reach a connection that did not opt in.
    - Frames deeper than the connection's `depth` are not sent, for all three kinds.
    - A nested prompt's chunks carry depth 1.
    - Status and event frames reach every connection, whatever its depth.
  - **Draft endings.** Each of these ends the draft `failed`:
    - a provider failure mid-stream;
    - an abort mid-stream;
    - a create hook that renames the response, which is then stored under the new id.
  - **Events.**
    - `emit` with a BigInt or a cycle throws `InvalidArguments`.
    - `emit('x')` sends `data: null`.
    - An emit at rest from an endpoint reaches the stream.
    - `tool_call_started` is sent before the hook runs.
  - **Producers.** A slow connection does not slow the run. A CLI process with no connections does no extra work.
- **Size.** About 1,400 lines. If the brief's estimate passes 1,500, events split out as M5-9b.

## M5-10. Thread deletion, and the end-to-end lane

- **Scope.** Note rules 29 to 34.
  - Migration `0028_deletion`: `deleting_at`, `purged_at`, and the count trigger for a tombstone.
  - The mark transaction, with `ThreadDeleting` in the fence and in `createThread`.
  - The local abort.
  - Closing this process's connections, and other processes' connections through the feed's deletion row.
  - The purge: one thread per transaction, deepest first.
  - The tombstone for an addressed child.
  - The 200 and its body.
  - 404 for a deleted or tombstoned thread on every route.
  - A test that sweeps every route on a terminated thread.
  - The live lane.
- **Ledger.** `specification:threads/client-api:` `0d171793`, `a6f77933`, `b1e4959b`, `ed42eb87`, `d2541211`, `2a2f9fd1`, `94aefc38`, `cbc7f792`, `1add4340`, `125360de`, `c4bb5bc7`, `3aea4143`, `abe0349f`, `8e35c14c`, `b88f2dde`, `fb290bf7`, `b7a6d058`, `f0bf1cf3`, `c2f310b3`; `infrastructure:runtime:` `2e5c4cd4`, `6ec74e8f`, `e797a756`, `af9b4b76`.
- **Modules.** New: `store/deletion.ts`, `server/api/delete.ts`, and `store/migrations/0028_deletion.ts`. Changed: `store/database.ts` (`authorize`), `store/ThreadStore.ts` (`createThread`, and `getThread` for tombstones), `store/FileStore.ts` (deleting a thread's files), `server/connections.ts`, and `server/feed-tail.ts`.
- **Failure modes.**
  - **Concurrent work.**
    - A delete arrives while the parent runs here and a child runs in a second real process.
    - A child create races the mark: it is in the set or it is refused.
  - **Repeatability.** A failure injected after each of the purge's transactions answers 500, and a repeat completes.
  - **After deletion.**
    - A deleted root answers 404 on every route, the stream route without an upgrade included.
    - An addressed child stays as a tombstone. Its parent's `state.children` still shows it, terminated, and its parent's history reads as before.
    - A file that a thread outside the set shares by copy survives.
    - The set's queued messages and effects are gone.
  - **Streams.** This process's connections close with 1000 before the 200. A second server closes its connections within one tail interval.
  - **Listing.** Counts drop.
- **Live lane.** Boot `spindle serve` on Node and on Bun against a fixture project with a scripted provider. Make an owner key and an admin key. Then exercise every route: list agents; create a thread; send a message; stream it through a ticket, reading the snapshot, a draft, its chunks, and the stored record; read messages; read a file; stop a run; list threads with each key; delete the thread. The pull request description records the frames and statuses.
- **Size.** About 1,400 lines.

## Proposed `DIVERGENCES.md` entries

Each pull request adds its own entries. None is added now.

1. **A queued message keeps the id it was admitted with** (M5-7). Client API §12 item 8 requires `messageId` to be the stored id. Hooks §4.1 says the hook's returned object is inserted. For a queued message, Spindle ignores the hook's new id (note rule 26).
2. **A message is stored once it is complete** (M5-9). A record with `status: 'pending'` exists only on the stream, as a draft of a queued or generating message. A read never returns one. This extends "Queued input is not a message until the drain stores it" (note rules 46 and 48).
3. **Live frames reach the connections of the process that runs the thread** (M5-9, if question 4 accepts it). Chunks, reasoning chunks, and events of a run in a CLI process do not reach a server's connections. Tagged to M7.
4. **`user_id` is null, and the owner is the creating key** (M5-2). The Users page is a Draft (note rule 9).
5. **Runtime routes are exact and win** (M5-2). Update the entry: an endpoint path whose first segment is reserved belongs to the runtime, and a package route that begins with one is a definition issue (note rule 2).
6. **Parent hooks have no composition UI** (M5-3). Update the entry: `spindle validate` discloses each required hook (note rule 57).
7. **Limits that Spindle sets** (M5-2 to M5-8, each its own). Add these:
   - 1,000 entries per page, read as a cap;
   - 100 tags of 256 code points;
   - 32 unused tickets per key, each living 60 seconds;
   - a client frame of 4 KiB;
   - 1,024 connections per process;
   - a 4 MiB output buffer;
   - 30 seconds of feed retention.
8. **A directory under `fs/` answers 404** (M5-6). This is a reading of §14 item 5.
9. **The request tier of `providerOptions`** (M5-7, if question 5 retags it). The Client API carries no request options, and the tier waits for M7's model configuration.

## Statements with no keyword, found while reading

Each one goes into `requirements.extra.json` with the pull request that covers it.

- **M5-3.**
  - Client API §5 item 6: the creatable set holds only a packed package's entry agents, and a non-primary agent is in it.
  - §6: `env` holds thread-level environment values.
- **M5-4.**
  - §4 item 3: a client presents a ticket as the query parameter `ticket`.
  - §16.1 item 2: `thread_status` carries the thread's run status.
- **M5-5.**
  - §7: the query parameters. `limit` defaults to 50, `offset` defaults to 0, and `agent_id` restricts the listing to one agent.
  - §7 item 7: `last_message_preview` is a plain-text excerpt of a recent message, or null.
  - §7 item 9: `status` is the run state only, not a `ThreadStatus`.
- **M5-6.**
  - §11: the query parameters. `limit` defaults to 100, `offset` to 0, and `order` to `desc`, newest backwards. Any `includeSilent` other than `true` is false. `depth` defaults to 0.
  - §14: `{path}` is the file's path without its leading `/`, with each segment percent-encoded, and an `AttachmentRef`'s `path` is such a path.
- **M5-7.**
  - §15 item 1: a stop request has no body.
- **M5-8.**
  - §13 item 4: a message deletion has no stream frame.
  - §16.2 item 9: delivery is at most once, with no history and no acknowledgements.
- **M5-9.**
  - §3.3: the unit of each timestamp.
  - §16: the stream's query parameters `depth`, `includeSilent`, and `reasoning`.
  - §16.1 items 5 to 7: what `message_chunk`, `reasoning_chunk`, and `event` carry, and that `data` is null when `emit` passes none.
  - §16.2 item 11: `message_data` is authoritative and supersedes the chunks.
  - §16.2 item 12: the opt-in governs only `reasoning_chunk`, and a reasoning fragment is not stored.
  - Threads §5.1: events are delivered at most once to every client connected to the thread stream, as an `event` frame.
- **M5-10.**
  - §10: the deletion set is the addressed thread and every descendant.

## Closing M5

A cleanup pull request takes the follow-up items worth doing (rule 4). These are M3b items 1 to 8 and the open M4 items, which carry into M5, plus whatever M5's reviews add. The close updates `docs/plans/milestones.md`, adds M5's cost to `docs/plans/history.md`, and checks that no M5-tagged entry is left planned.
