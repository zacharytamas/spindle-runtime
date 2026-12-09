# The client API (M5) plan

**Not started.** `docs/design/client-api.md` holds the rules, and "rule N" below means its rule N. This plan was revised twice on 2026-12-08: after GPT-6.2 Astra's review of `95c974d1`, and after its recheck of `68694ebf`. `docs/plans/milestones.md` says where the work stands.

M5 splits into thirteen pull requests. Each has one structural change. They merge in table order, each from `main` after the one above it. That keeps migration ids applied in increasing order, which matters because Effect's migrator skips a lower id once a higher one is applied (Astra reproduced this on Node and Bun). At most three are open at a time (rule 3 of "Rules for the next milestones"). Pull requests in M4 that grew past about 1,500 changed lines took three or more fix rounds. So a brief whose estimate passes 1,500 lines splits before its tests are written.

| PR | What it builds | Migration | Ids |
|---|---|---|---|
| M5-1 | A WebSocket spike on Node and Bun, and the platform members it proves | | 0 |
| M5-2 | The server's lease on its database | `0024_server_lease` | 0 |
| M5-3 | Owners, scoped keys, reserved routes, errors, output projection, thread read | `0025_owners` | 17 |
| M5-4 | Agents, one root creation path, thread update | | 19 |
| M5-5 | Message reads, file reads, message delete | `0026_message_order` | 19 |
| M5-6 | Thread listing | `0027_listing` | 8 |
| M5-7 | Send | `0028_client_send` | 10 |
| M5-8 | Stream transport: tickets, handshake, snapshot, heartbeat, revocation | | 20 |
| M5-9 | Subscriptions, capture, filters, durable frames, and send drafts | | 15 |
| M5-10 | Stop | `0029_stop` | 5 |
| M5-11 | Live frames: provider drafts, chunks, the redactor, events | | 18 |
| M5-12 | Deletion I: mark and quiesce | `0030_deletion` | 4 |
| M5-13 | Deletion II: purge, retry, the terminated sweep, the live lane | `0031_deletion_roots` | 19 |

The ledger tags 155 entries M5. 154 of them are assigned above, each to exactly one pull request. The 155th, `specification:providers:da82bb5b`, moves to M7 by operator decision 5, and M5-3 makes that ledger edit. An entry that sums up several routes or kinds of frame is assigned to the pull request that brings its last witness. M5-1 and M5-2 may be open together.

Astra's final recheck of `d11af4e2` left five defects open after two revision rounds, and Cursor Bugbot found one more on #103. Each section below lists the ones its brief owes under "Owed". The brief settles each one as a rule, with a failing test, before the build starts. Those changes go into the note in the same pull request. Once M5-3 lands, M5-4, M5-5, and M5-7 may be open together. Each still merges after the one above it.

## How each pull request runs

- **The brief.** One page in `docs/plans/briefs/m5-<n>.md`. It names the note rules the pull request builds, the modules below as the only ones it may touch (with `store/sqlite.ts` for each migration it registers), and the witnesses below, each written as a failing test. Functions are capped at 60 lines (rule 1). The brief carries the clean-room, Effect v4, platform-folder, and import rules of `CLAUDE.md`. Two files take no new responsibility: `execution/thread-state.ts` and `execution/assemble.ts` gain at most the wiring of one member. `server/request.ts` keeps server rule 3's order and gains only the dispatch to `server/routes.ts`.
- **Tests first.** GPT-6.2 Astra writes the failing tests from the spec text and the note. Claude Opus 5.5 builds (rule 5). In Claude Code, Astra is reached through T3's `delegate_task`. A review that runs on the session model is not cross-family, and the pull request body says so. Tests speak raw HTTP and WebSocket through Spindle's own helpers. The official client is not used.
- **Review.** Every pull request gets a behavior audit. Findings block only under rule 4. There are at most two fix rounds, and bot comments are batched into them. A pull request still failing after round 2 goes to the operator.
- **Checks.** Run one test file while iterating. Run the full check once at the end, on Node and on Bun (rule 7). Each pull request sets its own ledger entries and `DIVERGENCES.md` entries, and adds its statements that carry no keyword to `requirements.extra.json`.
- **Performance** is reported and not gated (rule 6). The cost of a step must not grow with the thread's length. M5-6 and M5-9 add triggers on the message write path, so each one reports the step benchmark against its base.

## M5-1. The WebSocket spike

- **Scope.** Rule 32. Spike first, with an echo app served through `HttpServerLive` on Node and on Bun. Astra's probes already showed four things: an upgrade, a text frame read as a string, a JSON 401 sent before the handshake, and 1001 at shutdown. The spike proves the rest: `writableLength` grows while the peer stops reading, and falls as it drains; `maxPayload` closes the connection with 1009; keepalive applies to the upgraded socket; the serving connection is never reopened, which rule 33's `TEMP` objects need. Then it lands `outboundBytes(request)`, the `websocket` option, keepalive, and a test client helper.
- **Modules.** `platform/Platform.ts`, `platform/shared.ts`, `platform/node.ts`, `platform/bun.ts`, `test/platform/websocket.test.ts`, and `test/server/socket.ts`.
- **If a question fails on Bun,** the Node half lands and the operator decides before M5-8.
- **Size.** About 400 lines.

## M5-2. The server's lease

- **Scope.** Rules 1 to 4, and migration `0024_server_lease`. `serve` takes the lease, against the `holders` table. `acquireHolder` refuses while another process holds a live lease. `run`, `send`, `chat`, and `recover`, with or without `--force`, refuse with the server's pid. `status` checks the lease inside its repair transaction, and repairs only when no live lease exists. Only a dead pid frees a lease. `serve` recovers lost runs before it listens.
- **Modules.** `store/lease.ts` (new), `store/RunStore.ts` (`acquireHolder`), `store/migrations/0024_server_lease.ts`, `store/sqlite.ts`, `cli/serve.ts`, `cli/shared.ts`, and `cli/status.ts`.
- **Witnesses.** Two real `serve` processes start at once, and exactly one serves. `serve` refuses while a live `send` holds a run. `send` refuses while a live server holds the lease. A killed server's lease is taken over by the next `serve`. `recover --force` refuses while a live server holds the lease. With no lease held, it settles a frozen command's run as today. A server that starts while `status` is repairing makes that repair refuse in its own transaction. `key revoke` succeeds while a server runs. A server started over a crashed run reports `execution_lost` before its first request.
- **Size.** About 700 lines.

## M5-3. Owners, routes, errors, projection, and thread read

- **Scope.** Rules 5 to 13 and 16, and migration `0025_owners`: `threads.owner`, with the single insert trigger; `threads.tags`; `api_keys.scope`, with every existing key set to `admin`; and `threads.deleting_at` and `threads.purged_at`, which later pull requests set, added here because rule 6's lookup reads `purged_at`. Also `spindle key add --admin`; the reserved-path predicate, used at validation and at dispatch; the body reader, the error table, and the time converters; the output projector for tags, labels, identifiers, and MIME types; `GET threads/{id}`; and the ledger edit that moves `da82bb5b` to M7.
- **Ledger.** `specification:threads/client-api:` `14da923f`, `3514aab2`, `d9e56a97`, `e2fedec8`, `a7366fa9`, `8e022256`, `9a043b83`, `b37e6cf3`, `d2250172`, `2487b55b`, `ed8c882c`, `76181117`, `e0e1a6f8`, `88ebcfdb`. `infrastructure:runtime:` `1018e374`. `specification:threads/execution-state:` `1a0354bc` and `7029c151` (partial). The audit decides whether `3514aab2`, a client's duty, is `not-testable`. It also decides whether the MAYs `14da923f` and `9a043b83` are witnessed.
- **Modules.** New: `server/routes.ts`, `server/body.ts`, `server/time.ts`, `server/api/thread.ts`, and `store/migrations/0025_owners.ts`. Changed: `server/match.ts`, `server/request.ts`, `server/auth.ts`, `execution/projection.ts`, `store/keys.ts`, `cli/key.ts`, `store/schema.ts`, `store/model.ts`, `store/sqlite.ts`, `registry/validate.ts`, and `packages/conformance/ledger.json`.
- **Witnesses.** An owner key gets 403 on another owner's thread. A child inserted raw under an owned root takes its owner. `user_id` reads as the owner, and as null for a CLI tree. A package route `stop/x` loads and serves. `messages/x` is a definition issue. A catch-all does not serve `POST fs/a`. A tag equal to a classified value reads back redacted. A stored reason `handoff`, or an unknown one, reads back unchanged, and `spindle status` prints it raw. A store failure answers 500, never 404.
- **Size.** About 1,300 lines.

## M5-4. Agents, one root creation path, thread update

- **Scope.** Rules 14, 15, and 21. `GET agents`, with the creatable set and its startup fact for `{}` arguments. One creation operation for the CLI and for `POST threads`: owner, tags, and sealed `env` written before the immediate children, plus `after_thread_created` and the immediate starts. `PATCH threads/{id}`.
- **Ledger.** `specification:threads/client-api:` `7039e594`, `6cd3f1b4`, `d1689dce`, `1f9ebd0b`, `d20086c5`, `af32a454`, `b64f2c5d`, `cd4fdfcf`, `64e9475a`, `ab532b8e`, `e5f1d82b`, `11431545`, `ca9671fc`, `28e98c0a`, `d2c66a1f`, `d7aab1fa`. `infrastructure:runtime:` `ef2bea18`. `specification:agents:` `33001fe2` (partial) and `afee8031`. For `33001fe2`, the audit records the activation witnesses and the absence of a composition UI accurately. It adds no `validate` output.
- **Modules.** `server/api/agents.ts` (new), `server/api/thread.ts`, `server/routes.ts`, `execution/trigger.ts`, `execution/definition-facts.ts`, `store/ThreadStore.ts`, `registry/resolve.ts`, `cli/run.ts`, and `DIVERGENCES.md`.
- **Witnesses.** An agent whose prompt requires arguments is not listed. Every listed id creates. A packed agent that is not an entry agent answers 404. An immediate child with `scopedEnv` receives a value from the create's `env`. `after_thread_created` runs once. The root has no run: its status is idle, with `since` 0. The CLI's `spindle run` takes the same path. `PATCH {}` answers 400. `PATCH` works on a terminated thread.
- **Owed (B9, regressed in round 2).** The root stores, shows hooks, and renders the `{}` the caller supplied. The cached startup result only decides whether `{}` is accepted. The root never receives its parsed output. On both runtimes, a strict schema that transforms `{}` rejected its own output on the second parse.
- **Size.** About 1,100 lines.

## M5-5. Message reads, file reads, message delete

- **Scope.** Rules 12, 17, 20, and 22, and migration `0026_message_order`, which adds `messages_by_time` and `messages_visible`. It also covers: the file-name decoder for the `fs` tail; a store read that takes a file's record and its content id together; streaming the body with `FileStore.readChunk`; decision 3 in `authorize`.
- **Ledger.** `specification:threads/client-api:` `6ee6fb3c`, `99f5854d`, `94092bde`, `5cd8dd4a`, `1c39a775`, `8f95c019`, `5d858ef9`, `feb89bde`, `7c3f9961`, `421dad93`, `b7e4c457`, `fef869c6`, `24f2a5a5`, `dc2f17e8`, `ed1f93c8`, `87e7bcf2`, `edede3a6`, `9d1546ba`. `specification:threads/messages:` `79171656` (partial).
- **Modules.** `server/api/messages.ts` (new), `server/api/files.ts` (new), `server/routes.ts`, `store/message-pages.ts` (new), `store/migrations/0026_message_order.ts`, `store/sqlite.ts`, `store/FileStore.ts`, and `store/database.ts`.
- **Witnesses.** A hook-backdated `created_at` reads in time order. `desc` with an offset returns the page oldest first. `includeSilent=TRUE` reads as false. A file named `a\b` is served at `a%5Cb`. `%2F` answers 400. `text/html; charset=utf-8` is sent as an attachment. A MIME type holding a classified value is sent as `application/octet-stream`. A file's bytes come back unchanged. Deleting an open call answers 409. A delete commits on a terminated thread.
- **Size.** About 1,100 lines.

## M5-6. Thread listing

- **Scope.** Rules 18 and 19, and migration `0027_listing`: `last_activity_at` and its triggers; `thread_counts`, with four totals per change; the four partial indexes, which skip the rows whose `purged_at` (from `0025`) is set. Also `GET threads` and the preview.
- **Ledger.** `specification:threads/client-api:` `03bfe8e9`, `baf2d169`, `232cf635`, `9ad8428e`, `3011d2e9`, `d66968a2`, `6a1b58e9`, `555fec05`.
- **Modules.** `store/listing.ts` (new), `server/api/threads.ts` (new), `server/routes.ts`, `store/migrations/0027_listing.ts`, `store/sqlite.ts`, and `execution/projection.ts`.
- **Witnesses.** Astra's probe, inverted: the count and the first page take the same number of SQLite VM steps at 100 threads as at 10,000, with a run of tombstones in the range. Totals are exact after an inherited owner, a null owner, a handoff, and a delete. Whitespace collapsed in the preview cannot form a classified value. The 200-code-point cut never splits `[redacted]`. An admin listing sees every owner. An owner listing sees its own threads only.
- **Size.** About 900 lines.

## M5-7. Send

- **Scope.** Rules 23 and 24, and migration `0028_client_send`, which adds the unique `queue.message_id`. A three-role client admission, and a decoder that accepts `system` only when an entry has a reservation. The reservation checked by `messageIdTaken`. The drain stores under the reserved id. A hook's new id is ignored for those entries only. Attachments stored in the admission's transaction, and a 202 only after commit.
- **Ledger.** `specification:threads/client-api:` `1d85bce4`, `8ab33159`, `e268a214`, `de04092f`, `4567764e`, `4aa88156`, `4c848cde`, `2eb0a98d`, `1ea80aea`. `infrastructure:runtime:` `1ead943d`.
- **Modules.** `server/api/send.ts` (new), `server/routes.ts`, `store/model.ts` (the queue type), `execution/admission.ts`, `execution/ThreadSupervisor.ts` (wiring), `execution/drain.ts`, `execution/messages.ts`, `store/database.ts`, `store/schema.ts`, `store/MessageStore.ts`, `store/migrations/0028_client_send.ts`, and `store/sqlite.ts`.
- **Witnesses.** A send in each of the three roles is accepted, survives a restart, and drains under its 202 id. A pre-migration queue row still decodes. A tool's `queueMessage` with `system` is still refused. A hook that renames a reserved id is ignored with a warning, and a hook that renames a tool's entry is kept. A failure injected before commit returns no 202 and stores nothing. Invalid base64 answers 400. A terminated thread answers 423.
- **Size.** About 1,000 lines.

## M5-8. Stream transport

- **Scope.** Rules 28, 29, 31, and 32. Tickets, compared against the raw target path. The handshake checks, run before the reader is acquired. The reserved slot, and `--max-streams`. The first frame, a snapshot of the stored status, with no subscription yet. The heartbeat. The poll's recheck of key hashes. The output bound that counts the next frame.
- **Ledger.** `specification:threads/client-api:` `83720726`, `653f5213`, `cb8915ae`, `76165de4`, `05456b1a`, `addf6b15`, `e9f2105f`, `88e7aab4`, `5a80f0da`, `c86417e2`, `89edd5c2`, `2f26853f`, `4cb1d1f4`, `06170ebe`, `c07bbddf`, `92083966`, `a294b6e9`, `a3b04d2b`. `infrastructure:runtime:` `6276e36c` and `144d6193`.
- **Modules.** `server/tickets.ts` (new), `server/stream.ts` (new), `server/connections.ts` (new), `server/routes.ts`, `cli/serve.ts`, and `store/keys.ts`.
- **Witnesses.** An upgrade with `?ticket=…&depth=1&reasoning=1` succeeds. A path differing by a trailing slash or by `%2e` answers 401. Issuing a ticket for a `..` path answers 400. `Upgrade: h2c` answers 400 with the JSON body. A bad `Sec-WebSocket-Key`, a bad version, and a malformed `Sec-WebSocket-Protocol` each answer 400 with the JSON body, not the `ws` package's. With 1,025 concurrent upgrades, pending handshakes included, the extra one answers 503. A 5 MiB frame goes out on an empty buffer. A slow reader is closed with 1013 below 4 MiB plus one frame. A key revoked after its upgrade closes the connection with 1008 within one poll, under a test clock moved backwards.
- **Size.** About 1,300 lines.

## M5-9. Subscriptions, capture, filters, and durable frames

- **Scope.** Rules 30, 33 to 35, and 39 for durable frames. The `TEMP` triggers and `temp.watched`. The hub fiber, and its wake from the `marked` wrapper. The registration boundary. The filter predicate for every kind of frame. `thread_status`, `message_data`, and a client send's draft under rule 36: who receives it, and how it ends.
- **Ledger.** `specification:threads/client-api:` `1daf26ce`, `f6c28f2c`, `d5f22ead`, `a1216d28`, `6fcdbb1d`, `7e381f67`, `f46bce0b`, `4f3c02b1`, `51d6adb6`, `619c19d7`. `infrastructure:runtime:` `39a42f3c` and `af14c82f`. `specification:threads/execution-state:` `bc901e39`, `0b742b09`, and `ff3ed10f` (partial).
- **Modules.** `store/capture.ts` (new), `server/hub.ts` (new), `store/database.ts` (the wake), `server/stream.ts`, `server/connections.ts`, and `cli/serve.ts`.
- **Witnesses.** An insert then a delete in one drain still sends the insert. Two updates send two frames, each with its own content. A send's draft is `pending` under its 202 id, then `completed`. A message created while a connection is opening arrives after its status frame, and so does an event emitted then. A status change committed before the boundary is not sent again after the status. A rolled-back write sends nothing. A thread nobody watches captures nothing. A silent message is held from connections without `includeSilent`. With a create hook on the thread, a send's draft reaches only `includeSilent` connections. A frame deep-equals a read at the same change. A message delete sends nothing.
- **Owed (B6).** Capture for a connection starts when its upgrade is accepted, not at the boundary transaction. On both runtimes, a message committed between the 101 and the boundary produced no frame for a first subscriber. Live text released from the buffer passes rule 37's version check.
- **Owed (B14).** A client send's draft reaches an ordinary subscriber only if no agent that could store it has a create hook. Its agent at admission does not settle that, because a handoff can change it before the drain.
- **Owed (B18).** The event witness tests buffering at the hub with a synthetic event. M5-11 tests the real `emit` path.
- **Size.** About 1,200 lines.

## M5-10. Stop

- **Scope.** Rule 25, and migration `0029_stop`: `stop_flow`, the arbitration in settlement, and a cancel bound to the flow.
- **Ledger.** `specification:threads/client-api:` `4a694666`, `c147b37c`, `bef0bff6`, `9d152e8d`, `cc0a9b81`. `9d152e8d` is a MAY that Spindle does not take.
- **Modules.** `server/api/stop.ts` (new), `server/routes.ts`, `store/RunStore.ts` (every settlement path), `execution/Execution.ts` (the reported outcome), `execution/ThreadSupervisor.ts` (flow-bound abort), `store/migrations/0029_stop.ts`, and `store/sqlite.ts`.
- **Witnesses.** A stop committed just before a normal end that has queued work settles `aborted_by_user`, and the run does not continue. Its sender receipt and the outcome `Execution` reports both say `aborted_by_user`. A stopped run that is lost to a crash recovers as `aborted_by_user`. A stop read before a successor starts does not cancel the successor. A stop with no run writes nothing and sends no frame.
- **Size.** About 500 lines.

## M5-11. Live frames

- **Scope.** Rules 36 to 39. `LiveFrames`, with a draft per provider attempt, its role taken from `responseMessage`. The eligibility of a draft given a create hook. `message_chunk` and `reasoning_chunk`. The redactor under the classification version. A synchronous `emit`, relayed included. Tool events from the lifecycle.
- **Ledger.** `specification:threads/client-api:` `ec74a201`, `84e9d49d`, `8907e008`, `e482b1ab`, `c3567c46`, `a467d50b`, `50378f53`, `e735b5ce`, `593ff806`. `infrastructure:runtime:` `07d79ad5`, `f88cd91d`, `51d9e7cd`. `specification:hooks:` `cf1fb96d` and `eaca9825`. `specification:threads:` `682ba8c5`, `3568b54d`, `b1cf2198`. `specification:threads/messages:` `2d964c36` (partial).
- **Modules.** New: `execution/live.ts`, `execution/chunk-redactor.ts`, and `execution/emit.ts`. Changed: `execution/call.ts`, `execution/prompt-tool.ts`, `execution/messages.ts`, `execution/tool-lifecycle.ts`, `execution/relayed-gate.ts`, `execution/thread-state.ts` (wiring `emit`), `store/sealed.ts` and `store/ThreadStore.ts` (the epoch), `execution/env.ts` (the live set's count), `server/connections.ts`, and `cli/serve.ts`.
- **Witnesses.** A side B draft has role `user`. A rejected attempt that is retried ends its draft `failed`, and the retry opens a new one. A hooked prompt's draft reaches only `includeSilent` connections. A create hook that renames the response ends that draft `failed` for them. A nested prompt's draft has the stored record's depth. A secret split across three deltas never shows. A value classified between two deltas is redacted from the next one, whether by `setEnv`, by a handoff that reclassifies rows, or by `instanceEnv()`. Tool events arrive with no hook installed. A relayed `emit` returns `undefined` synchronously, throws synchronously on a bad argument, and has the parent's secret redacted at delivery. `emit` of a BigInt throws.
- **Brief note (B2).** No single function adds to the live secret set. Astra saw the set grow through `recordSecret`, through a backing set learning a value, and through a direct addition to a backing set. So the version reads the effective set's size, not a counter on `recordSecret`.
- **Size.** About 1,400 lines. Events split out as M5-11b if the brief's estimate passes 1,500.

## M5-12. Deletion I: mark and quiesce

- **Scope.** Rule 26, and migration `0030_deletion` for `deletion_members`. The deletion lock per tree root. The mark transaction, which records the members. `ThreadDeleting`, in `authorize` and `createThread`. The flow-bound cancel of every run in the set, then waiting for each settlement. Closing every slot of the set with 1000, pending handshakes included, then waiting for each close event. A missed deadline keeps the marks and fails. All of this is a supervisor operation, with no route yet.
- **Ledger.** `specification:threads/client-api:` `cbc7f792`, `1add4340`, `125360de`, `c4bb5bc7`.
- **Modules.** `store/deletion.ts` (new), `store/database.ts`, `store/ThreadStore.ts`, `execution/ThreadSupervisor.ts`, `server/connections.ts`, `store/migrations/0030_deletion.ts`, and `store/sqlite.ts`.
- **Witnesses.** A child create racing the mark lands in the set, or is refused. An external injection into a marked thread is refused. A run whose tool never settles leaves the operation timed out, with every mark still in place. So does a peer that never answers the close frame. A handshake pending at the mark closes with 1000. Two intersecting deletions run one after the other.
- **Owed (B1).** The mark fences new handshakes on the set, and deletion waits for every slot admitted before the mark. As written, a slot reserved after deletion finished waiting can pass its lookup before the purge and open after the 200.
- **Size.** About 800 lines.

## M5-13. Deletion II: purge, retry, the terminated sweep, the live lane

- **Scope.** Rule 27. Content batches, then one final transaction that deletes the rows, or tombstones an addressed child. Waits that an outside parent owns are kept. `DELETE threads/{id}`. A test that runs every route on a terminated thread.
- **Ledger.** `specification:threads/client-api:` `3aea4143`, `abe0349f`, `8e35c14c`, `b88f2dde`, `fb290bf7`, `c2f310b3`, `0d171793`, `a6f77933`, `b1e4959b`, `ed42eb87`, `d2541211`, `2a2f9fd1`, `94aefc38`, `b7a6d058`, `f0bf1cf3`. `infrastructure:runtime:` `2e5c4cd4`, `6ec74e8f`, `e797a756`, `af9b4b76`.
- **Modules.** `server/api/delete.ts` (new), `server/routes.ts`, `server/request.ts`, `server/auth.ts`, `store/deletion.ts`, `execution/deletion.ts`, `execution/ThreadSupervisor.ts`, `store/migrations/0031_deletion_roots.ts` (B10), and `store/sqlite.ts`.
- **Witnesses.** A failure injected after each batch answers 500, and a retry returns the full original set. Astra's probe, inverted: an ancestor marks P, C, and G and fails, a delete of C then removes G, and the ancestor's retry still reports P, C, and G. An outside parent's blocking call keeps the answer its deleted child committed. A tombstoned child answers 404 on every route, and stays in its parent's `children`. A file shared by copy with a thread outside the set survives.
- **Owed (B10).** An unfinished deletion's root stays addressable until its retry completes. That holds even when an ancestor's deletion removes it. In Astra's reverse-order probe, child C marks C and G and fails, parent P then completes, and C's retry got 404 before it could read its recorded members.
- **Owed (Bugbot, #103).** Rule 27 names the tables it purges, and the list misses some. `env_requests.parent_id` and `subagent_waits.child` reference `threads` without a cascade, and foreign keys are on. So deleting a thread that has an env request, or a wait on a non-addressed child, fails on the final delete. The purge takes every row that references a thread of the set, found from the schema's foreign keys. A test reads `pragma foreign_key_list` for every table and fails on any table that references `threads` and that the purge does not cover. A wait's origin is decided when the mark is taken, while flows are still current. A wait is kept only when its `origin_flow` is the current flow of a thread outside the set. Such a wait can only name the addressed thread, which is tombstoned rather than deleted. The purge deletes waits through the `(child, entry_seq)` index.
- **Live lane.** Boot `spindle serve` on Node and on Bun with a scripted provider, an owner key, and an admin key. The lane runs in this order: list agents and create a thread; take a ticket and connect, and read the snapshot; send, and read the draft, the chunks, and the stored record; patch the tags, read messages and a file, and delete a message; stop a run; list threads with each key; delete the thread, and see the close with 1000.
- **Size.** About 1,300 lines.

## Proposed `DIVERGENCES.md` entries

Each pull request adds its own entry. None is added now.

1. **A client send keeps its reserved id** (M5-7). Client API §12 item 8 against Hooks §4.1.
2. **A `system` send starts the turn a `user` message would** (M5-7). `queueMessage` has only two perspectives.
3. **A message is stored once it is complete** (M5-9 and M5-11). Drafts exist only on the stream. This extends "Queued input is not a message until the drain stores it".
4. **`user_id` is the owner, and `userId` stays null** (M5-3).
5. **Runtime routes are exact and win** (M5-3). The reserved paths are exactly §2 item 2's, plus the bootstrap's pairs.
6. **Parent hooks have no composition UI** (M5-4). Restated with the audit's finding.
7. **A directory under `fs/` answers 404** (M5-5).
8. **The request tier of `providerOptions` waits for M7** (M5-3).
9. **Limits that Spindle sets** (each pull request, its own): pages, tags, tickets, frames, connections, and the output buffer.

## Statements with no keyword, found while reading

Each one goes into `requirements.extra.json` with the pull request that covers it.

- **M5-4.** Client API §5 item 6: the creatable set. §6: `env` holds thread-level environment values.
- **M5-5.** §11: the query parameters. §14: how `{path}` is spelled.
- **M5-6.** §7: the query parameters. §7 item 7: the preview. §7 item 9: `status` is the run state only.
- **M5-8.** §4 item 3: the `ticket` query parameter. §16.1 item 2: what `thread_status` carries.
- **M5-9.** §13 item 4: a message deletion has no frame. §16.2 item 9: delivery is at most once.
- **M5-10.** §15 item 1: a stop request has no body.
- **M5-11.** §3.3: the timestamp units. §16: the stream's query parameters. §16.1 items 5 to 7. §16.2 items 11 and 12. Threads §5.1: events are delivered at most once, as `event` frames.
- **M5-13.** §10: the deletion set.

## Closing M5

A cleanup pull request takes the follow-up items worth doing: M3b items 1 to 8, the open M4 items, and whatever M5's reviews add. It updates `docs/plans/milestones.md`, adds M5's cost to `docs/plans/history.md`, and checks that no entry still tagged M5 is planned.
