# The thread client API

The Client API exposes thread operations and a WebSocket stream. It shares admission and output rules with the [server](server.md). Section 9 lists the rules that the Client API supersedes. Spindle implements the protocol directly from the specification.

Three server rules frame every section:

- A caller across the network is untrusted.
- The runtime redacts what it writes itself ([server rule 12](server.md)).
- A record the runtime returns is one function of the stored row and the thread's secret set at read time ([server rule 13](server.md)).

## 1. Data model

Each fact has one home.

- **`server_lease`** holds one row: the serving process's holder ID, its PID, and when it started (rule 1).
- **`threads.owner`** is the `ThreadUser.id` (`key:{name}`) of the key that created the root, or `null` for a tree created by a CLI command. One insert trigger copies a child's owner from its parent, just as `threads_root` copies `root_id` (migration `0018`). Nothing updates it.
- **`threads.tags`** is a JSON array of strings.
- **`threads.last_activity_at`** is in microseconds. It starts at `created_at`. Triggers raise it to a new message's `created_at` and to a new `run_since`, and it never decreases.
- **`api_keys.scope`** is `owner` or `admin`. Legacy keys created before scoped keys become `admin`.
- **`thread_counts`** holds exact totals for the four filter shapes of a listing (rule 18).
- **`queue.message_id`** is unique. It is set only on a client send's entry, reserving the ID that `POST messages` returned (rule 23).
- **`threads.stop_flow`** is the flow that a stop names (rule 25).
- **`threads.deleting_at`** marks a deletion, and **`threads.purged_at`** marks a tombstone (section 5). **`deletion_members`** records each deletion's set until its final transaction, and **`deletions`** records each unfinished deletion's root and owner (rule 27).

Kept in memory, each bounded by live work ([server rule 24](server.md)):

- tickets (rule 28);
- connections (rule 30);
- the `temp.watched` and `temp.frames` tables of the serving connection (rule 33);
- one redactor per streaming provider attempt (rule 37);
- one deletion lock per tree root (rule 26).

## 2. The server holds its database

1. **One lease, taken atomically.**
   - `serve` takes the lease in one `BEGIN IMMEDIATE` transaction that must find no live lease and no live holder other than itself.
   - A CLI command becomes a holder (`RunStore.acquireHolder`) in a transaction that must find no live lease held by another process.

   A server and a command that runs work therefore exclude each other, whichever starts first. Live means `processAlive(pid)` run inside the transaction. Wall-clock time never decides, matching [thread ownership](thread-ownership.md) decisions 2 and 4.
2. **Who refuses.** While a live lease exists, a second `serve` refuses, as does every command that runs work or writes recovery state: `run`, `send`, `chat`, and `recover`, with or without `--force`. Each refuses before writing and names the server's PID and start time.

   A command that writes without becoming a holder checks the lease inside its own write transaction. `status` repairs only when no live lease exists, and otherwise reports without repairing.

   These commands stay available while the lease is held: `status`, `validate`, `key add`, and `key revoke`. Key writes touch `api_keys` alone and run no work. Rule 31 applies a revocation within one poll.
3. **Only process exit frees a lease.** A lease is free once `processAlive` reports its PID gone. The next `serve` then takes it in the same transaction that checks it. Nothing force-releases a live server's lease (decision 6); an operator must kill a frozen server.

   With no lease held, `recover --force` works as [thread ownership](thread-ownership.md) decision 3 says, releasing a frozen command's runs on a database that no server holds.
4. **What the lease buys.** Every run, admission, and reported write happens in the serving process:
   - frames publish in-process (section 7);
   - stop and deletion are local;
   - in-memory tickets serve the whole API;
   - `serve` recovers lost runs before listening, so stored thread status stays current.

   Durable work and recovery remain intact for restarts and crashes.

## 3. Routes, access, and output

5. **Routes.** The runtime owns the routes of Client API section 2 under `{prefix}`, plus the bootstrap's `GET` and `POST` on `variables/[]` ([server rule 2](server.md)). One predicate in `server/routes.ts` decides reserved paths for both validation and dispatch. A path is reserved when either of these holds:
   - its endpoint path is `messages`, `fs`, `stop`, or `stream`, or lies beneath `messages/` or `fs/` (section 2 item 2, `specification:threads/client-api:d9e56a97`);
   - it matches a bootstrap method and pattern.

   A reserved path matches a runtime route or answers 404. A package route on a reserved path is a definition issue. `stop/x` and `stream/x` stay open to packages.
6. **One order.** Every route follows [server rule 3](server.md)'s order: path, route, caller (401), thread (404), access (403), body, handler. Every Client API route is `authenticated` (section 3.1 item 1). Step (d) treats a tombstone as missing.
7. **Scoped keys.** An `admin` key reaches every thread, and an `owner` key reaches threads whose `owner` equals its ID. `spindle key add` creates an `owner` key, and `--admin` creates an `admin` key (decision 2). One policy function serves every thread route, the stream, package endpoints' `threadAccess`, and bootstrap routes. Listings filter on the same column (section 7 item 2). A denied caller gets 403 (section 3.2).
8. **`user_id` is the owner.** The API's `user_id` is the stored owner, or `null` for an ownerless tree (section 7, `ThreadListEntry.user_id`). `state.userId` stays `null` because the Threads page's `userId` refers to the Users page, which remains a Draft (`specification:threads:ac0df6bc`).
9. **Bodies.** A route that takes a body decodes UTF-8 JSON with one Effect Schema per request type; anything else answers 400 (section 3.2 item 1). Two choices are Spindle's own:
   - unknown properties are ignored (section 1 item 3 permits extensions);
   - query counts must be decimal safe integers, or 400.
10. **Errors.** Every refusal returns `{ "error": { "code", "message" } }` with fixed text that never echoes the request (section 3.2 item 3, [server rule 12](server.md)). A route maps only its typed refusals to 400, 403, 404, 409, or 423. Anything else is a 5xx (section 3.2 item 5).
11. **Time.** Microseconds convert at the edge via one function per unit (section 3.3):
    - a thread's `created_at`, `last_activity_at`, and `last_message_at` floor to whole seconds;
    - `terminated`, a message's `created_at`, and `since` stay in microseconds;
    - an `event`'s `timestamp` is in milliseconds.

    A thread with no later activity has equal `created_at` and `last_activity_at` because both come from one stored value (section 7 item 6).
12. **Terminated threads.** Every route except send behaves on a terminated thread as on an open one (section 3.2 item 6). Deleting a message commits on a terminated thread; decision 3 amends [thread ownership](thread-ownership.md) decision 9 for that route only.
13. **Every runtime output is projected** with the thread's current secret set ([server rule 13](server.md)) in the form sent:
    - message records, the preview, tags, and agent labels;
    - draft records, and event names, keys, and values;
    - frame identifiers, and the `Content-Type` of a file.

    A value that would redact a stable identifier (a message ID or `message_id`) refuses that record: a read answers 500, and a frame is dropped with a warning. A `Content-Type` that would redact is sent as `application/octet-stream`. A file's body is sent as its stored bytes unchanged (section 14 item 1).

## 4. Creating, reading, and changing

14. **One root creation.** The CLI and `POST threads` call one operation in `execution/trigger.ts`. It validates arguments and installs owner, tags, and the request's `env` in the root's insert transaction before immediate relationships resolve, so scoped transfers see `env`. The `env` values are sealed ([server rule 31](server.md)) and typed `secret`, the default for new names ([secrets.md section 1.4 rule 2](secrets.md)). Creation runs `after_thread_created` and starts immediate children as Subagents section 3.2 requires, and starts no run of the root (section 6 item 2).
15. **The creatable set** is every local agent and each packed package's entry agents (section 5 item 6), minus any agent whose side A prompt refuses `{}` as arguments.

    The empty input is validated once at startup and stored as a definition fact: whether the side A prompt accepts `{}` ([server rule 28](server.md)). Both listing and `POST threads` read that fact. `POST threads` passes `{}` directly to rule 14's operation without validating it again. The root stores `{}`, exposes it to hooks, and renders from it like any root; it never stores the schema's parsed output, because a strict schema that transforms `{}` can refuse its own output on a second parse. An agent shown in the listing is therefore always accepted by creation, and a time-dependent refinement cannot make them disagree (section 5 item 2). `GET agents` returns the set: `title` falls back to the name, `primary` is `false` only when the definition sets `primary: false`, and each side's backing comes from the definition (section 5, `specification:agents:afee8031`).
16. **Reads.** A thread read returns the stored row, `agent` (or `null` when the definition is absent), and `status` from the stored row, which equals `state.status()` under rule 4 (section 8). Reason codes are sent unmapped, and Spindle's CLI prints every code raw. Spindle adds `handoff`, `max_total_turns`, and `handler_error`, covering the client half of `specification:threads/execution-state:1a0354bc` and `specification:threads/execution-state:7029c151`.
17. **Message reads** order by `created_at` then `seq` consistently on every read (section 11 items 3, 6, and 9). One deferred read transaction fetches the count and page. `desc` skips `offset` from the newest end and returns the page oldest first. Silent messages are omitted unless `includeSilent` is `true`, as are messages deeper than `depth` (section 11 items 4 and 5, `specification:threads/messages:79171656`).

    Two indexes serve these reads: `messages_by_time (thread_id, created_at, seq)` and the partial `messages_visible` (`WHERE silent = 0 AND depth = 0`). A page holds at most 1,000 messages. `total` counts one thread's rows, so its cost grows with thread length; no execution step reads it.
18. **Listing.** Threads order by `last_activity_at` then `id`, descending (section 7 item 3). The listing includes children with `parent` set, as Runtime section 10 leaves listing policy to the runtime.
    - Four indexes serve the four filter shapes (all, by agent, by owner, and by owner and agent), each partial on `purged_at IS NULL`, so tombstones are never scanned.
    - `thread_counts` maintains an exact total per shape. The insert trigger that sets the effective owner increments the four totals; deletes, handoffs, and tombstones update them.
    - Count and page come from one snapshot. The first page costs one seek, `limit` steps, and one lookup. Deep offsets step over `offset` entries because the spec pages by offset.
    - `status_reason` holds the reason while the state is `failed` (`ThreadListEntry`).
19. **The preview** is the newest visible message's projected content (rule 13), read through `messages_visible`. Whitespace collapses before the final screen so collapsing cannot form a classified value. The preview truncates to 200 code points at a boundary that never splits a `[redacted]` marker (section 7 item 7).
20. **Files (section 14).** `GET fs/{path}` routes on raw segments. The tail after `fs` uses the file-name decoder, which accepts `\` (allowed by `file-path.ts`) and refuses only a decoded `/` or invalid percent-encoding.
    - One read fetches the file record and content ID together.
    - The body streams with `FileStore.readChunk`, one 1 MiB chunk at a time.
    - The response sends `X-Content-Type-Options: nosniff` and `Content-Security-Policy: sandbox`.
    - It adds `Content-Disposition: attachment` when the media type's essence is `text/html`, `image/svg+xml`, or `application/xhtml+xml` (case-insensitive).
    - A directory answers 404 (section 14 item 5 leaves this to the runtime).
21. **Update** replaces `tags`, up to 100 tags of 256 code points each, and answers 400 when the body omits `tags` (section 9).
22. **Delete a message** runs `deleteMessage` at rest (section 13). An open tool call answers 409 ([thread ownership](thread-ownership.md) decision 8). Deleting sends no stream frame (section 13 item 4).
23. **Send (section 12).** Client admission uses its own type with three roles so a `system` send round-trips the queue. Its entry carries a reserved `message_id`, and the decoder accepts `system` only on an entry with that reservation. `ThreadState.queueMessage` keeps its two roles.
    - **Admission.** One transaction stores attachments, inserts the woken entry, and clears the tree's hold ([server rules 22 and 23](server.md)). The route answers 202 only after commit (section 12 items 4 to 7). An attachment the file writer would drop because its path holds a classified value fails admission with 500. The request deadline bounds recovery and the wait for the write lock ([server rule 20](server.md)), and the transaction rechecks it before commit; expiry answers 504 and admits nothing.
    - **IDs.** Under the admission's write lock, the reserved ID must not redact under the thread's current classification (rule 13), and no message or reservation may hold it; otherwise send answers 500. `messageIdTaken` checks reservations too so nothing else can take the ID. The drain stores the message under its reserved ID or not at all. Each create hook's new ID is undone before the next hook runs while its other edits apply, for client-send entries only, and the warning names the hooks without printing the ID (section 12 item 8 vs Hooks section 4.1).
    - **Delivery.** `user` and `assistant` follow Messages section 4's perspectives. A `system` message keeps its `system` role and takes the `user` perspective for routing and turn prompting, starting or yielding to the side a `user` message would.
    - **Termination.** A terminated thread answers 423.
24. **A tool's `queueMessage` is unchanged.** Its entry reserves no ID and gets no draft, and a create hook may still choose its ID because no caller was promised one.
25. **Stop.** One transaction reads the run:
    - with no run in flight, it changes nothing (section 15 item 3);
    - otherwise it sets `stop_flow` to the run's flow, guarded on `flow_id` and `running`;
    - after commit, the route cancels that flow's execution (`Execution.cancel`), never whichever run holds the thread later.

    **The effective outcome is decided first.** Every transaction that settles a flow (`settle`, `settleLost`, terminate's cascade, and startup recovery) reads `stop_flow` first. When `stop_flow` names the flow, the effective outcome is `idle` with `aborted_by_user`, regardless of what the run proposed. The transaction derives everything else from that effective outcome:
    - whether to continue with queued work (`RunStore.ts`: `settle` returns `continue` only when the effective outcome is not a stop);
    - repair and session disposition;
    - sender receipts;
    - the outcome `settle` returns and `Execution` reports.

    Stop and settlement serialize on the writer lock, so either order satisfies section 15 item 2. Settlement clears `stop_flow`. Stop holds no tree, records no message (section 15 item 5 is optional), and answers without waiting.

## 5. Deleting a thread

26. **Mark and quiesce.** A deletion holds an in-memory lock keyed by its tree's root from the mark through its final transaction, so intersecting deletions run one at a time. Its first transaction:
    - finds the deletion set (the addressed thread and its descendants via `parent_id`);
    - records the set in `deletion_members (deletion, thread)` and records the root and owner in `deletions (deletion, root, owner)`;
    - sets `deleting_at` on each thread;
    - terminates the set as `RunStore.terminate` does;
    - deletes the set's queue entries.

    From then on, the fence refuses every write to a marked thread, and `createThread` refuses a marked parent. A child create that commits before the mark joins the set because writers serialize (section 10 items 1 to 3).

    The route then waits for two steps:
    - cancelling each run in the set and waiting for its settlement (a held cancel: each run's signal aborts and settlement waits for user code to return; the control poll leaves such runs to deletion's wait even though the mark already settled their rows);
    - closing every WebSocket slot of the set (open sockets and pending handshakes, rule 29) with code 1000 and waiting for each socket's close event, because Effect's close writer returns as soon as it calls `ws.close()`.

    **Stream-route fence:**
    - After the mark commits, deletion fences every already-reserved slot of the set. An upgraded slot closes with 1000 immediately. A slot still in its handshake answers 404 before upgrade, or closes with 1000 right after upgrade. Deletion waits until each fenced slot releases after its socket's close event.
    - A handshake checks `deleting_at` during its rule 6 lookup and answers 404 when set. Any slot reserved after deletion read the slot set performs that lookup after the mark committed, so it can never open on a marked thread.

    If either wait misses the request deadline, the route answers 5xx and keeps every mark for retry (section 10 item 8).

    Because a marked thread is also terminated, the fence answers writes to it as terminated-thread writes and refuses writes a terminated thread normally allows (decision 3 and a closing handle's insert). `ThreadDeleting` answers only where no termination applies: a child create under a marked parent, and a claim of a marked row. A client send or tag update to a marked thread answers 423, and in-process code sees termination.
27. **Purge and answer.** The purge runs in batches, one thread per transaction:
    - **Tables.** Each batch deletes the member's `messages`, `files`, `kv`, `thread_env`, `queue`, `waiting_senders`, `effects`, `model_calls`, and `env_requests` (by `parent_id`) rows, plus its `subagent_waits` via `(child, entry_seq)`. A file's chunks are deleted with the last `files` row referencing their content, so copies outside the set keep their bytes. `deletion-storage.test.ts` populates every table shown by `pragma_foreign_key_list` as referencing `threads` so any newly added table fails the test until purge covers it.
    - **Kept waits.** A wait on the addressed thread stays while its `origin_flow` is the current flow of a thread outside the set, along with any answer the child committed (`blocking.ts`). Because the mark cleared every member's flow, the batch check matches what the mark saw.
    - **Final transaction.** Deletes remaining waits, `subagents` rows, and `threads` rows of the set in that order. When the addressed thread's parent lies outside the set, the addressed thread is tombstoned instead (`purged_at` is set, and its arguments, settings, classifications, and tags are cleared). The same transaction deletes the set's `deletion_members` and `deletions` rows.
    - **Unfinished deletions.** `deletions (deletion, root, owner)` (migration `0031_deletion_roots`) is written at the first mark and removed by the final transaction. When the addressed row is already gone or tombstoned, `DELETE` falls back to `deletions` so access policy reads its recorded owner and locking uses its recorded root.
    - **Deadline and response.** Each batch and the final transaction are bounded by the request deadline, and the final transaction rechecks it before committing so a late timeout leaves the record for retry (504 `endpoint_timeout`; a batch failure answers 500 `internal_error`). On commit, the route answers 200 with Client API section 10's `DeleteThreadResponse` (`success`, `threadId`, `deletedThreadIds`, and `deletedCount`). A retry reads the recorded set so threads removed by an intersecting deletion are still reported (section 10 items 5, 6, 8, and 9). After 200, every route answers 404, including the stream route without an upgrade (section 10 item 7).

## 6. The stream

28. **Tickets (section 4, [server rule 11](server.md)).** Issuance answers 400 unless `pathname` passes section 4 item 2 and names a thread's stream route. Spindle also refuses `?` and `#`.
    - A ticket is 32 random bytes held in memory with its key's hash, its `pathname`, and a 60-second monotonic expiry.
    - Each key holds at most 32 unused tickets; issuing a 33rd evicts the oldest.
    - The upgrade deletes the ticket before checking it, then compares the raw request target's path (before the WHATWG parse and without the query) against `pathname` exactly (section 4 item 5). It also checks expiry and the key. Any failure answers 401.
    - A ticket is never accepted as a bearer credential (section 4 item 9).
29. **The handshake.**
    - Rule 6's steps run first, and a non-WebSocket request answers 400 (section 16 item 1).
    - Spindle runs every check that `ws` 8.23 runs under Spindle's options: method `GET`, `Upgrade: websocket`, `Sec-WebSocket-Key` format, `Sec-WebSocket-Version` 8 or 13, and `Sec-WebSocket-Protocol` syntax. `perMessageDeflate` is off so `ws` never parses extensions.
    - `ws` therefore never writes its own refusal, and every refusal is Spindle's JSON error body (section 3.2 item 3). A test pins one malformed header for each check against the installed `ws`.
    - A slot (`--max-streams`, 1,024 by default) is reserved synchronously with its thread ID before any asynchronous check. Past the limit, the upgrade answers 503. A slot counts as open from reservation until socket close, including pending handshakes.
    - The handshake completes when the route acquires the socket reader (`NodeHttpServer.makeUpgradeHandler` in `@effect/platform-node`), which runs last.
30. **One registration boundary.**
    - Before accepting the upgrade, the connection registers with the hub in an opening state, adding its thread to `temp.watched` so every change committed after 101 is captured. Watching updates under the hub lock from currently held connections so a concurrent close and open on the same thread cannot unwatch it. Closing the last connection unwatches the thread and drops uncollected frames.
    - The same step reads the thread's secret set once so a store that cannot project still answers 500 before the upgrade (rule 29).
    - After the handshake, the hub runs one transaction on the serving connection between drains. It drains `temp.frames` to every registered connection (including the opening one) and reads the thread's status and `deleting_at`. Because no other write can interleave, this transaction is the connection's exact boundary.
    - A status captured before the boundary is already reflected in the status read and leaves the opening connection's buffer. A message captured since registration stays because the snapshot does not carry messages. Every change committed after the boundary is captured normally.
    - The connection sends the status as its first frame (section 16.2 item 1), then its buffer in order, then every later drain. Changes older than registration are history the stream does not carry (section 16.2 item 9).
    - If `deleting_at` is set or the thread is gone, the connection closes immediately with 1000. A store failure at the boundary closes with 1011.
31. **Heartbeat, revocation, and close.**
    - The reader answers `stream_ping` with `stream_pong` on that connection and ignores every other client frame, running no thread work (section 16.3).
    - `maxPayload` is 4 KiB; a larger client frame closes the connection with 1009.
    - Each control poll rechecks every key hash held by an open connection or live ticket against `api_keys`, closes revoked keys' connections with 1008, and drops their tickets. The checked set is bounded and reads no wall clock.
    - Shutdown closes open connections with 1001.
32. **Bounded output.** Effect's WebSocket writer calls `ws.send` and returns immediately (`effect/socket/Socket.js`). Spindle therefore writes a frame of `n` bytes only when `outboundBytes() + n <= 4 MiB` or when nothing is pending; otherwise the connection closes with 1013. A buffer never holds more than 4 MiB plus one frame. `outboundBytes(request)` is a `#platform` helper reading `bufferedAmount` from the upgraded request's `ws` WebSocket, which works on both Node and Bun (whereas Bun's `node:http` socket keeps `writableLength` at 0).

    The [WebSocket tests](../../packages/runtime/test/platform/websocket.test.ts) check upgrades, text frames, JSON 401 before the handshake, 1001 on shutdown, `bufferedAmount`, and `maxPayload`. They also verify that idle connections survive HTTP timeouts and that Node and Bun 1.5.0 enable TCP keepalive on the upgraded socket.

## 7. Frames

33. **Capture in the transaction.** At startup, `serve` creates `TEMP` triggers on its single connection (`store/sqlite.ts`). With `temp_store = MEMORY`, they copy into `temp.frames` for watched threads only:
    - message inserts and updates;
    - run status changes;
    - client-send queue inserts and failed deliveries.

    Payloads are captured at event time so later updates or deletes cannot alter earlier frames. Rollbacks remove their own rows, so only committed changes are captured and nothing touches disk.
34. **One hub fiber delivers in commit order.** The `marked` wrapper in `store/database.ts` wakes the hub after each outer transaction commits, with a 100 ms timer backstop.
    - The hub drains `temp.frames` in `seq` order, projects each record as a read would at that change (rule 13), and writes it through each connection's filters.
    - A captured run status becomes `thread_status` (section 16.2 item 2).
    - A message insert or update becomes `message_data` (section 16.2 item 3).
    - A client send becomes a draft under its reserved ID (section 12 item 9, rule 36).
35. **Filters.** One predicate per connection filters frames:
    - `depth` for `message_data`, `message_chunk`, and `reasoning_chunk` (section 16.2 item 6);
    - `includeSilent` for `message_data` (section 16.2 item 7);
    - `reasoning` opt-in for `reasoning_chunk` (section 16.2 item 5).

    `thread_status` and `event` frames pass unfiltered (section 16.2 item 8). Each frame serializes once as a JSON text frame.
36. **Drafts.** A draft is a `pending` record sent before its message is stored. There are two kinds: a client send's draft under its reserved ID (rule 34), and a provider attempt's draft.
    - **Who receives one.** A connection receives a draft only when the stored record cannot be hidden from it. That holds when the connection set `includeSilent`, or when the project defines no `before_create_message` hook (a definition fact read once at startup). A create hook is the only writer that can make a stored record silent, and because a handoff or queued agent entry can switch agents before a send drains, the current agent's hooks alone do not decide it. *Two-way door:* low undo cost; revisit if handoff reach becomes a definition fact.
    - **How each ends.** Every draft ID a connection received ends on that connection, either with the stored record under that ID or with the draft sent again as `failed` (on failed delivery, failed or retried attempt, abort, or a create hook storing the message under another ID).
    - **Provider attempts.** `execution/live.ts`'s `LiveFrames` service is a no-op by default, and `serve`'s layer writes to connections. Each provider attempt opens a draft in `execution/call.ts` under its provisional ID. Its role comes from `responseMessage` (`execution/response.ts`), so side B's draft is `user`. Its depth and parent come from the write context that `commitMessage` merges (`execution/messages.ts`).
    - **Chunks.** Deltas emit as `message_chunk` or `reasoning_chunk` to connections admitted by filters (section 16.2 items 15 and 16). Storage flushes the redactor before commit so the stored record follows every chunk. Reasoning fragments are never stored (section 16.2 item 12).
37. **The online redactor** implements [server rule 15](server.md). One runs per attempt and channel with the same literal, JSON-escaped, and sanitized forms as `execution/redact.ts`.

    **Versioned effective classification.** Two numbers track classification changes:
    - **A process epoch** that increments before SQL runs on any write that can change what a thread's rows classify: sealing (every environment and classification write, [server rule 32](server.md)) and `setAgent` (which reclassifies existing rows by declared name, `ThreadStore.ts` and `SubagentStore.ts`);
    - **A count on the run's live set** that increments on every addition, such as `instanceEnv()` (`thread-state.ts`).

    A connection that opens during a message screens the released text of its chunks again, so it never shows more than an earlier connection saw. When a value is classified after its start left, its rest leaves as a marker. That chunk says so, and a connection that has not yet sent some of the message's text sends one marker for all of it. The stored record that ends the message holds the full text.

    Before releasing text, the redactor compares both numbers with the last version it screened under. If either changed, it reloads the run's set and compares again after reload. Reload waits for any in-flight transaction because the store has one connection, and text releases only when the version held steady across reload. Every byte is therefore screened against every classification that took effect before it left.
38. **Events.** `state.emit` stays synchronous and returns `void` (Threads section 1.2.2):
    - it checks the type and verifies that `data` serializes as JSON (with `undefined` becoming `null`), throwing synchronously on bad arguments (Threads section 5.2);
    - it enqueues the event with its authority;
    - the hub screens the event at delivery with the thread's set for a plain handle (`specification:threads:b1cf2198`), or with its chain's full set for a relayed handle ([subagents rule C36](subagents.md)), dropping the event if the chain has ended.

    In `relayed-gate.ts`, `emit` uses a synchronous path like `queueTool`: it checks the in-memory chain, takes its arguments, and enqueues the chain without entering the async taking branch.

    The hub's `pushEvent` delivers `event` frames to every connection on the thread, and opening connections buffer them behind their snapshot. `tool_call_started` (`{ id, name, progress }`) and `tool_call_done` (`{ id, name, status }`) emit from `tool-lifecycle.ts` whenever the thread is watched, whether or not a hook is installed (Hooks sections 5.1 and 5.5).
39. **Order.** A message's frames arrive in order: draft, then chunks, then stored or failed record (section 16.2 item 4). Durable frames follow commit order. A `state.emit` event goes out after the rows that committed before it and before the rows that committed after it. Live frames write synchronously before their message commits.

## 8. Readings and statements carried in

- **Pending records** exist only on the stream as drafts (rule 36). Spindle stores a message once it is complete. This extends "Queued input is not a message until the drain stores it" in [DIVERGENCES.md](../../packages/conformance/DIVERGENCES.md) and covers `specification:threads/messages:2d964c36`.
- **A draft's end.** Client API section 16.2 items 10 and 11 make `message_data` replace a draft. Spindle guarantees every draft sent ends with a record for its ID (rule 36).
- **Message order.** The Client API orders by `created_at` (section 11). Internal history and `getMessages` keep `seq` ([message-invariants rule 5](message-invariants.md)).
- **Required parent hooks** (Agents section 6, `specification:agents:33001fe2`). Composing activates them, as tests verify. The disclosure clause binds a composition UI, which Spindle does not ship, so the ledger entry stays partial.
- **Client duties** (`specification:threads/client-api:3514aab2`, `specification:threads/client-api:4f3c02b1`) bind client implementations, and Spindle ships none; they are marked `not-testable` in the ledger.
- **Status without polling** (`specification:threads/execution-state:ff3ed10f`) comes from rules 30 and 34. **Silent messages in ordinary lists** (`specification:threads/messages:79171656`) comes from rules 17 and 35.

## 9. Changes to earlier notes

- **Server rules 1, 21, 22, 23, and 40.** A server no longer shares its database with commands that run work (rules 1 to 4). Durable work, takeover, and the stop hold remain for restarts and serverless CLI use.
- **Server rule 2.** Reserved paths are exactly rule 5's set.
- **Server rule 9.** Access policy reads the key's scope (rule 7).
- **Server rule 11.** A ticket's thread is the one its path names, and revocation closes streams with 1008 (rules 28 and 31).
- **Server rules 6 and 20.** The request deadline ends when a WebSocket upgrade is accepted.
- **Server section 14, "Endpoint authentication statuses".** A denied caller gets 403.
- **Message-invariants rule 2.** A client send keeps its reserved ID (rule 23).
- **Thread-ownership decision 9.** Message deletes commit on a terminated thread through the Client API route (decision 3).
- **Thread-ownership decision 3.** `recover`, with or without `--force`, refuses while a live server holds the lease (decision 6).

## 10. Decisions

<a id="the-operators-2026-12-08"></a>

### Operator decisions (2026-12-08)

1. **The server holds its database exclusively** (rules 1 to 4). Key writes stay allowed, the lease is taken in one `BEGIN IMMEDIATE` transaction against `holders`, and expiry uses the process probe alone (decision 6).
2. **New keys reach only the threads they create.** `--admin` grants database-wide access, and legacy keys migrate as `admin`.
3. **A client message delete commits on a terminated thread.** Updates and value writes stay refused.
4. **The official client is not used.** Clean-room constraint.
5. **`specification:providers:da82bb5b` belongs with model configuration.** Providers section 2.1 calls `request.providerOptions` "Runtime overrides", and the Client API send shape (section 12) has no such field. See [models and runtime services rule 9](models-and-the-rest.md).
6. **Nothing force-releases a live server's lease** (two-way door, rules 2 and 3). Only `processAlive` frees a lease, and no command settles runs or writes recovery state while a live server holds one. This removes three hazards: a frozen server resuming after a forced release, a recovery write on another connection invisible to frame capture, and stale tickets from a displaced server. The cost is that an operator must kill a hung server by PID (and a recycled PID holds the lease until that process exits). *Reopen if:* a hung server must be recovered without killing it.

### Decided by this note

Each choice below is a two-way door.

- **Frames come from `TEMP` triggers and one hub.** Complete, event-time, and never written to disk. *Undo cost:* low. *Reopen if:* serving moves off a single connection.
- **Drafts are not stored.** Storing drafts would add a write per step and a recovery case. *Undo cost:* high. *Reopen if:* the spec makes reads return generating messages.
- **Stop arbitrates in settlement** and does not hold the tree. *Undo cost:* low.
- **A deleted child stays as a tombstone** while its parent lives. *Undo cost:* low.
- **No cursor and no CORS; file responses send `Content-Security-Policy: sandbox`.** *Undo cost:* low.
- **Limits.** Pages of 1,000; 100 tags; 32 tickets per key; client frames of 4 KiB; 1,024 connections; 4 MiB output buffer; 100 ms hub backstop. *Undo cost:* trivial.
