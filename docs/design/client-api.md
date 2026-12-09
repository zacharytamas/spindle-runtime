**Status.** Revised for milestone M5 on 2026-12-08, in two rounds. GPT-6.2 Astra's review of `95c974d1` found 18 blocking findings (B1 to B18) and 4 notes, and its recheck of `68694ebf` left 14 of them open. The operator's decisions and the lead's are in section 10.

It reads Standard Agent Specification 0.2.0 (`f462a67`), `@standardagents/spec` 0.45.13, and `effect` and `@effect/platform-node` 4.1.5 as installed. It settles the M5 items of `docs/plans/milestones.md`: the Client API page, and the 29 statements on other pages that wait for it.

It builds on `docs/design/server.md`, whose rules it cites as "server rule N". Section 9 lists what this note changes in earlier notes. `docs/plans/m5-client-api.md` is the build plan.

# The thread client API

M5 serves the routes and the WebSocket stream of the Client API page (Client API §2). The official client is not used: `@standardagents/client` falls under the clean-room rule. Every test speaks raw HTTP and WebSocket through Spindle's own helpers.

Three M4 rules frame every section:

- A caller across the network is untrusted.
- The runtime redacts what it writes itself (server rule 12).
- A record the runtime returns is one function of the stored row and of the thread's secret set when it is read (server rule 13).

## 1. Data model

Each fact has one home.

- **`server_lease`** is one row: the serving process's holder id, its pid, and when it started (rule 1).
- **`threads.owner`** is the `ThreadUser.id` (`key:{name}`) of the key that created the root. It is null for a tree that a CLI command created. One insert trigger copies a child's owner from its parent, as `threads_root` copies `root_id` (migration 0018). Nothing updates it.
- **`threads.tags`** is a JSON array of strings.
- **`threads.last_activity_at`** is in microseconds. It starts at `created_at`. Triggers raise it to a new message's `created_at` and to a new `run_since`, and it never falls.
- **`api_keys.scope`** is `owner` or `admin`. Every key that M4 made becomes `admin`.
- **`thread_counts`** holds exact totals for the four filter shapes of a listing (rule 18).
- **`queue.message_id`** is unique. It is set only on a client send's entry, which reserves the id that `POST messages` returned (rule 23).
- **`threads.stop_flow`** is the flow that a stop names (rule 25).
- **`threads.deleting_at`** marks a deletion, and **`threads.purged_at`** marks a tombstone (section 5). Both arrive with the owner columns, before their first reader. **`deletion_members`** records each deletion's set until its final transaction (rule 27).

Kept in memory, each bounded by what is live (server rule 24):

- tickets (rule 28);
- connections (rule 30);
- the `temp.watched` and `temp.frames` tables of the serving connection (rule 33);
- one redactor per provider attempt that is streaming (rule 37);
- one deletion lock per tree root (rule 26).

## 2. The server holds its database

1. **One lease, taken atomically.**
   - `serve` takes the lease in one `BEGIN IMMEDIATE` transaction. That transaction must find no live lease and no live holder other than itself.
   - A command becomes a holder (`RunStore.acquireHolder`) in a transaction that must find no live lease held by another process.

   So a server and a command that runs work exclude each other, whichever starts first. Live means `processAlive(pid)`, run inside the transaction. Time never decides, as with runs (thread-ownership M1-6, decisions 2 and 4).
2. **Who refuses.** While a live lease exists, a second `serve` refuses, and so does every command that would run work or write recovery state: `run`, `send`, `chat`, and `recover`, with or without `--force`. Each refuses before it writes, and names the server's pid and start time.

   A command that writes without becoming a holder checks the lease inside its own write transaction. `status` is one: it repairs only when no live lease exists, and otherwise reports without repairing.

   These stay available while the lease is held: `status`, `validate`, `key add`, and `key revoke`. A key write touches `api_keys` alone and runs no work. Rule 31 applies a revocation within one poll.
3. **Only death frees a lease.** A lease is free once `processAlive` says its pid is gone. The next `serve` then takes it, in the same transaction that checks it. Nothing releases a live server's lease (decision 6). A frozen server is the operator's to kill.

   With no lease held, `recover --force` works as M1-6 decision 3 says. It still releases a frozen command's runs on a database that no server holds.
4. **What the lease buys.** Every run, admission, and reported write happens in the serving process. Its effects:
   - Frames are an in-process publish (section 7).
   - Stop and deletion are local.
   - Tickets in memory serve the whole API.
   - `serve` recovers lost runs before it listens, so a thread's stored status is its status from then on.

   M4's durable work and recovery stay, for restarts and crashes.

## 3. Routes, access, and output

5. **Routes.** The runtime owns the routes of Client API §2 under `{prefix}`, and the bootstrap's `GET` and `POST variables/[]` (server rule 2). One predicate in `server/routes.ts` decides a reserved path, and validation and dispatch both use it. A path is reserved when either of these holds:
   - Its endpoint path is exactly `messages`, `fs`, `stop`, or `stream`, or it lies beneath `messages/` or `fs/` (§2 item 2, `specification:threads/client-api:d9e56a97`).
   - It matches a bootstrap method and pattern.

   A reserved path matches a runtime route or answers 404. A package route on a reserved path is a definition issue. `stop/x` and `stream/x` stay open to packages.
6. **One order.** Every route keeps server rule 3's order: path, route, caller (401), thread (404), access (403), body, handler. Every Client API route is `authenticated` (§3.1 item 1). Step (d) treats a tombstone as missing.
7. **Scoped keys.** An `admin` key reaches every thread, and an `owner` key reaches the threads whose `owner` is its id. `spindle key add` makes an `owner` key, and `--admin` makes an administrative one (decision 2). One policy function serves every thread route, the stream, package endpoints' `threadAccess`, and the bootstrap. A listing filters on the same column (§7 item 2). A denied caller gets 403, as §3.2's table says.
8. **`user_id` is the owner.** The API's `user_id` is the stored owner, or null for an ownerless tree (§7, `ThreadListEntry.user_id`: "owner; null when the thread has none"). `state.userId` stays null: the Threads page's `userId` is the thread's user, and the Users page is a Draft (`specification:threads:ac0df6bc` stays with Later).
9. **Bodies.** A route that takes a body decodes it as UTF-8 JSON with one Effect Schema per request type, and anything else answers 400 (§3.2 item 1). Two choices are Spindle's own:
   - An unknown member is ignored. §1 item 3 only permits extensions.
   - A query count is a decimal safe integer, or 400.
10. **Errors.** Every refusal has the body `{ "error": { "code", "message" } }`, with fixed text that never echoes the request (§3.2 item 3, server rule 12). A route maps only its typed refusals to 400, 403, 404, 409, or 423. Anything else is a 5xx (§3.2 item 5).
11. **Time.** Microseconds are converted at the edge, by one function per unit (§3.3):
    - a thread's `created_at`, `last_activity_at`, and `last_message_at` are floored to whole seconds;
    - `terminated`, a message's `created_at`, and `since` stay in microseconds;
    - an `event`'s `timestamp` is in milliseconds.

    A thread with no later activity has equal `created_at` and `last_activity_at`, because both are one stored value (§7 item 6).
12. **Terminated threads.** Every route except send behaves on a terminated thread as on an open one (§3.2 item 6). Deleting a message commits on a terminated thread: decision 3 amends thread-ownership M1-6 decision 9 for that route only.
13. **Every runtime output is projected** with the thread's current secret set (server rule 13), in the form it is sent:
    - message records, the preview, tags, and agent labels;
    - draft records, and event names, keys, and values;
    - frame identifiers, and the `Content-Type` of a file.

    A value that would redact a stable identifier (a message id, `message_id`) refuses that record. A read answers 500, and a frame is dropped with a warning. A `Content-Type` that would redact is sent as `application/octet-stream`. A file's body is its stored bytes, unchanged (§14 item 1).

## 4. Creating, reading, and changing

14. **One root creation** (B9). The CLI and `POST threads` call one operation in `execution/trigger.ts`. It validates arguments, and installs owner, tags, and the request's `env` in the root's insert transaction, before immediate relationships resolve. So scoped transfers see the `env`. The `env` is sealed (server rule 31) and typed `secret`, the default for a new name (secrets.md §1.4 rule 2). The operation runs `after_thread_created` and starts immediate children as Subagents §3.2 requires. It starts no run of the root (§6 item 2).
15. **The creatable set** is every local agent and each packed package's entry agents (§5 item 6), less any agent whose side A prompt refuses `{}` as arguments.

    The empty input is validated once, at startup, and kept as a definition fact: whether the side A prompt accepts `{}` (server rule 28). That result decides acceptance alone. The listing reads it, and `POST threads` checks it and passes rule 14's operation the `{}` the caller supplied, which the operation does not validate again. The root stores that `{}`, shows it to hooks, and renders from it as any root renders. It never receives the schema's parsed output, because a strict schema that transforms `{}` refuses its own output on a second parse (B9, settled in M5-4). So an agent the listing shows is one that creation accepts, and a refinement that depends on time cannot make them disagree (§5 item 2). `GET agents` returns the set: `title` is the title, or the name; `primary` is false only when the definition sets `primary: false`; and each side's backing comes from the definition (§5, `specification:agents:afee8031`).
16. **Reads.** A thread read gives the stored row, `agent` (or null when the definition is gone), and `status` from the stored row, which equals `state.status()` under rule 4 (§8). A reason code is sent unmapped, and Spindle's own clients print every code raw. Spindle adds the codes `handoff`, `max_total_turns`, and `handler_error`. That covers the client half of `specification:threads/execution-state:1a0354bc` and `specification:threads/execution-state:7029c151`.
17. **Message reads** order by `created_at`, then `seq`, the same on every read (§11 items 3, 6, and 9). One deferred read transaction holds the count and the page. `desc` skips `offset` from the newest end and returns the page oldest first. Silent messages are left out unless `includeSilent` is `true`, and so are messages deeper than `depth` (§11 items 4 and 5, `specification:threads/messages:79171656`).

    Two indexes serve the reads: `messages_by_time (thread_id, created_at, seq)`, and the partial `messages_visible`, `WHERE silent = 0 AND depth = 0`. A page holds at most 1,000 messages, Spindle's choice. `total` counts one thread's rows, so its cost grows with the thread. No step reads it.
18. **Listing** (B16). Threads are ordered by `last_activity_at`, then `id`, descending (§7 item 3). The listing includes children, with `parent` set, as Runtime §10 leaves listing policy to the runtime.
    - Four indexes serve the four filter shapes (all, by agent, by owner, by owner and agent), each partial on `purged_at IS NULL`. So tombstones are never walked.
    - `thread_counts` keeps an exact total per shape. The insert trigger that sets the effective owner also adds one to the four totals. Delete, a handoff, and a tombstone move them.
    - Count and page come from one snapshot. The first page costs one seek, `limit` steps, and one lookup. A deep `offset` also steps over `offset` entries, because the spec pages by offset.
    - `status_reason` is the reason while the state is `failed` (the `ThreadListEntry` interface).
19. **The preview** is the newest visible message's projected content (rule 13), found with `messages_visible`. Its whitespace is collapsed before the final screen, so collapsing cannot form a classified value. It is cut to 200 code points at a boundary that never splits a `[redacted]` marker (§7 item 7).
20. **Files** (§14). `GET fs/{path}` routes on raw segments. The tail after `fs` is decoded by the file-name decoder, which accepts a `\` that `file-path.ts` allows, and refuses only a decoded `/` and bad percent-encoding (B17).
    - One read takes the file's record and content id together.
    - The body streams with `FileStore.readChunk`, one 1 MiB chunk at a time.
    - The response sends `X-Content-Type-Options: nosniff` and `Content-Security-Policy: sandbox`.
    - It adds `Content-Disposition: attachment` when the type's essence is `text/html`, `image/svg+xml`, or `application/xhtml+xml`, compared without case.
    - A directory answers 404 (§14 item 5 leaves it to the runtime).
21. **Update** replaces `tags`, at most 100 tags of 256 code points each, and answers 400 when the body has no `tags` (§9).
22. **Delete a message** is `deleteMessage` at rest (§13). A call that is still open answers 409 (M1-6 decision 8). It sends no frame (§13 item 4).
23. **Send** (§12, B8). Client admission has its own type with three roles, so a `system` send round-trips the queue. Its entry carries a reserved `message_id`, and the decoder accepts `system` only on an entry with that reservation. The package's `queueMessage` keeps its two roles.
    - **Admission.** One transaction stores the attachments, writes the woken entry, and clears the tree's hold (server rules 22 and 23). The route answers 202 only after that commit (§12 items 4 to 7). An attachment the file writer would drop, because its path holds a classified value, fails the admission with 500. The request's deadline bounds recovery and the wait for the write lock (server rule 20), and the transaction reads it again before the commit; expiry answers 504 and admits nothing.
    - **Ids.** Under the admission's write lock, the reserved id must not redact with the thread's current classification (rule 13), and no message or reservation may hold it; otherwise the send answers 500. `messageIdTaken` also checks reservations, so nothing else can take the id. The drain stores the message under its reserved id or not at all. Each create hook's new id is undone before the next hook runs, and its other changes apply, for these entries only; the warning names the hooks and never the id (§12 item 8 against Hooks §4.1).
    - **Delivery.** `user` and `assistant` follow Messages §4's perspectives. A `system` message keeps its role and takes the `user` perspective for routing and for whether it prompts a side, so it starts, or leaves to the human, the turn a `user` message would; that is Spindle's reading.
    - **Termination.** A terminated thread answers 423.
24. **A tool's `queueMessage` is unchanged.** Its entry reserves no id and gets no draft, and a create hook may still choose its id, because no caller was promised one (B8).
25. **Stop** (B7). One transaction reads the run.
    - With no run in flight, it changes nothing (§15 item 3).
    - Otherwise it sets `stop_flow` to the run's flow, guarded on `flow_id` and `running`.
    - After the commit, the route cancels the execution of that flow (`Execution.cancel`), never whichever run holds the thread by then.

    **The effective outcome is decided first.** Every transaction that settles a flow reads `stop_flow` before anything else. That covers `settle`, `settleLost`, terminate's cascade, and startup recovery.

    When `stop_flow` names the flow, the effective outcome is idle with `aborted_by_user`, whatever the run proposed. The transaction derives everything else from that effective outcome:
    - whether to continue with queued work (`RunStore.ts`, `settle` returns `continue` only for an effective outcome that is not a stop);
    - repair and session disposition;
    - sender receipts;
    - the outcome that `settle` returns, which `Execution` reports.

    A stop and a settlement serialize on the writer lock, so either order meets §15 item 2. Settlement clears `stop_flow`. A stop holds no tree, records no message (§15 item 5 is a MAY), and answers without waiting.

## 5. Deleting a thread

26. **Mark and quiesce** (B1). A deletion holds an in-memory lock keyed by its tree's root from the mark to its last transaction, so deletions that intersect run one at a time. Its first transaction does the following:
    - It finds the set, the addressed thread and its descendants, by `parent_id`.
    - It records the set in `deletion_members (deletion, thread)`.
    - It sets `deleting_at` on each thread.
    - It terminates the set as `RunStore.terminate` does.
    - It deletes the set's queue entries.

    From then on, the fence refuses every write to a marked thread, and `createThread` refuses a marked parent. A child create that commits before the mark joins the set, because writers serialize (§10 items 1 to 3).

    Then the route does two things, and waits for both:
    - It cancels each run in the set and waits for its settlement.
    - It closes every slot of the set, whether an open socket or a pending handshake (rule 29), with 1000. It waits for each socket's close event, because Effect's close writer returns as soon as it calls `ws.close()`.

    If either wait misses the request deadline, the route answers 5xx and keeps every mark. That is the retry path of §10 item 8.

    The fence on the stream route, which settles B1 (M5-12):
    - After the mark commits, the deletion fences every slot of the set that is already reserved. An upgraded slot closes with 1000 at once. A slot still in its handshake answers 404 before the upgrade, or closes with 1000 as soon as it upgrades. The deletion waits until each fenced slot is released, which is after its socket's close event.
    - A handshake checks `deleting_at` in its rule 6 lookup and answers 404 when it is set. A slot reserved after the deletion read the slot set makes that lookup after the mark committed, so it can never open on a marked thread.
    - The cancel is a held one: each run's signal aborts, and its settlement waits for its user code to return. The control poll leaves such a run to the deletion's wait, although the mark already settled its row.

    A marked thread is also terminated, so the fence answers a write to it as a terminated thread's write, and refuses the writes a terminated thread still takes (decision 3 and a closing handle's insert). `ThreadDeleting` answers only where no termination applies: a child create under a marked parent, and a claim of a row that carries a mark. A client send or tag update to a marked thread answers 423, and in-process code sees the termination.
27. **Purge and answer** (B10). The purge runs in batches, one thread per transaction:
    - Each batch deletes a thread's messages, files, values, and environment rows, and the waits whose origin is in the set.
    - A wait that an outside parent owns stays, with the tombstone below, and so does any answer the child committed (`blocking.ts`).
    - One final transaction deletes every row of the set that still exists, thread and registry rows alike. When the addressed thread's parent lies outside the set, that thread is tombstoned instead: `purged_at` is set, and its arguments, settings, classifications, and tags are emptied.
    - The same transaction deletes the set's `deletion_members` rows. The route answers 200 with the recorded members.

    A retry reads the recorded set. A thread whose row an intersecting deletion removed first is still reported (§10 items 5, 6, 8, and 9). After the 200, every route answers 404, including the stream route without an upgrade (§10 item 7).

    Settled in M5-13:
    - **The tables** (Bugbot, #103). A batch deletes the member's `messages`, `files`, `kv`, `thread_env`, `queue`, `waiting_senders`, `effects`, and `env_requests` (by `parent_id`) rows, and its `subagent_waits` through `(child, entry_seq)`. A file's chunks go with the last `files` row that names their content, so a copy outside the set keeps them. The final transaction deletes the remaining waits, the `subagents` rows, and the `threads` rows of the set in that order. `deletion-storage.test.ts` fills every table that `pragma_foreign_key_list` shows referencing `threads`, so a new one fails it until the purge covers it.
    - **Kept waits.** A wait on the addressed thread stays while its `origin_flow` is the current flow of a thread outside the set. The mark cleared every member's flow, so the batch's check gives the answer the mark would have.
    - **Unfinished deletions** (B10). Migration `0031_deletion_roots` adds `deletions (deletion, root, owner)`, written at the first mark and deleted by the final transaction. When the addressed row is gone or a tombstone, `DELETE` alone falls back to it: the policy sees its recorded owner, and the lock is its recorded root. The policy reads a thread's id and owner only (rule 7).
    - **The deadline.** Each batch and the final transaction are bounded by the request deadline, and the final transaction checks it before it commits, so a late answer leaves the record for the retry. The route answers 504 `endpoint_timeout` then, and 500 `internal_error` when a batch fails.
    - **The answer** is Client API §10's `DeleteThreadResponse`: `success`, `threadId`, `deletedThreadIds`, and `deletedCount`.

## 6. The stream

28. **Tickets** (§4, server rule 11). Issuance answers 400 unless `pathname` passes §4 item 2 and names a thread's stream route. Spindle also refuses a `?` or `#`.
    - A ticket is 32 random bytes, held in memory with its key's hash, its `pathname`, and an expiry 60 seconds away.
    - A key holds at most 32 unused tickets, and a new one evicts the oldest.
    - The upgrade deletes the ticket before it checks it. It then compares the raw request target's path, before the router's WHATWG parse and without the query, with `pathname` exactly (§4 item 5, B12). It also checks the expiry and the key. Any failure answers 401.
    - A ticket is never a bearer credential (§4 item 9).
29. **The handshake** (B13).
    - Rule 6's steps run, then a request that is not a WebSocket upgrade answers 400 (§16 item 1).
    - Spindle runs every check that `ws` 8.23 makes under Spindle's options: method `GET`, `Upgrade: websocket`, the `Sec-WebSocket-Key` format, `Sec-WebSocket-Version` 8 or 13, and the syntax of `Sec-WebSocket-Protocol`. `perMessageDeflate` is off, so `ws` never parses extensions.
    - So `ws` never writes a refusal of its own, and every refusal is Spindle's JSON error body (§3.2 item 3).
    - A test pins one malformed header for each check against the installed `ws`.
    - A slot (`--max-streams`, 1,024) is reserved synchronously, with its thread id, before any asynchronous check. Past the limit, the upgrade answers 503. A slot counts as open from that reservation until its socket closes, so a pending handshake counts too.
    - The handshake happens when the route acquires the socket's reader (`NodeHttpServer.makeUpgradeHandler` in `@effect/platform-node`), which comes last.
30. **One registration boundary** (B6, settled in M5-9).
    - Before the upgrade is accepted, the connection registers with the hub in an opening state, and its thread enters `temp.watched`. So every change committed after the 101 is captured for it. Watching is set under the hub's lock from the connections held then, so a close and an open of one thread cannot unwatch it. The last connection's close unwatches the thread and drops its uncollected frames.
    - The same step reads the thread's secret set once, so a store that cannot project still answers 500 before the upgrade (rule 29).
    - After the handshake, the hub runs one transaction on the serving connection, between drains. It drains `temp.frames` to every registered connection, the opening one included, and reads the thread's status and `deleting_at`. No other write can run inside it, so it is the connection's boundary.
    - A status captured before the boundary is in the status read, so it leaves the opening connection's buffer. A message captured since registration stays, because the snapshot does not carry it. Every change committed after the boundary is captured for the connection.
    - The connection then sends the status as its first frame (§16.2 item 1), then its buffer in order, then every later drain. A change older than registration is history the stream does not carry (§16.2 item 9).
    - If `deleting_at` is set, or the thread is gone, the connection closes at once with 1000. A store failure at the boundary closes it with 1011.
31. **Heartbeat, revocation, and close.**
    - The reader answers `stream_ping` with `stream_pong` on that connection and ignores every other client frame. It calls nothing that runs work (§16.3).
    - `maxPayload` is 4 KiB, and a larger frame closes the connection with 1009.
    - Each control poll rechecks every key hash held by an open connection or a live ticket against `api_keys`, closes revoked keys' connections with 1008, and drops their tickets (B11). The set is bounded, and no wall clock is read.
    - Shutdown closes with 1001.
32. **Bounded output** (B13). Effect's WebSocket writer calls `ws.send` and returns at once (`effect/socket/Socket.js`), whatever `Socket.Writer` documents. So a frame of `n` bytes is written only when `outboundBytes() + n <= 4 MiB`, or when nothing is pending. Otherwise the connection closes with 1013. A buffer never holds more than 4 MiB plus one frame. `outboundBytes(request)` is a platform member that reads the `bufferedAmount` of the upgraded request's `ws` WebSocket. Bun's `ws` shim keeps it too, while the `node:http` socket's `writableLength` stays 0 on Bun (M5-1).

    Astra's probes on Node 22.22.3 and Bun 1.4.5 showed an upgrade, a text frame read as a string, a JSON 401 before the handshake, and 1001 at shutdown. M5-1 proved `bufferedAmount`, `maxPayload`, and an idle upgrade outliving the HTTP timeouts on both runtimes. Bun sets no TCP keepalive, so a vanished peer on Bun is found by the heartbeat or a server ping, which M5-8 settles.

## 7. Frames

33. **Capture in the transaction** (B5). At startup, `serve` creates `TEMP` triggers on its one connection (`store/sqlite.ts`). With `temp_store = MEMORY`, they copy into `temp.frames`, for watched threads only:
    - a message insert or update;
    - a run status change;
    - a client send's queue insert, and its failed delivery.

    Payloads are event-time, so a later update or delete cannot change what an earlier frame says. A rollback removes its own rows, so only committed changes are captured, and nothing reaches disk.
34. **One hub fiber delivers, in commit order.** The `marked` wrapper in `store/database.ts` wakes it after each outer transaction commits, and a 100 ms timer is the backstop.
    - It drains `temp.frames` in `seq` order, builds each record as a read would at that change (rule 13), and writes it through each connection's filters.
    - A captured run status becomes `thread_status` (§16.2 item 2).
    - A message insert or update becomes `message_data` (§16.2 item 3).
    - A client send becomes a draft under its reserved id (§12 item 9, rule 36).
35. **Filters.** One predicate per connection decides every frame:
    - depth, for `message_data`, `message_chunk`, and `reasoning_chunk` (§16.2 item 6);
    - `includeSilent`, for `message_data` (§16.2 item 7);
    - the `reasoning` opt-in, for `reasoning_chunk` (§16.2 item 5).

    `thread_status` and `event` frames pass unfiltered (§16.2 item 8). Each frame is serialized once, as one JSON text frame.
36. **Drafts** (B14). A draft is a `pending` record that Spindle sends before its message is stored. There are two kinds: a client send's, under its reserved id (rule 34), and a provider attempt's.
    - **Who receives one** (settled in M5-9). A connection receives a draft only when the stored record cannot be hidden from it. That holds when the connection set `includeSilent`, or when the project defines no `before_create_message` hook, a definition fact read once at startup. A create hook is the only writer that can make a stored record silent. A handoff, or a queued agent entry, can give the thread any agent before the send drains, so the hooks of the thread's current agent do not decide it. Two-way door: undo cost low. Revisit if a handoff's reach becomes a definition fact.
    - **How each ends.** Every draft id a connection received ends on that connection. It ends with the stored record under that id, or with the draft sent again as `failed`. A draft ends `failed` on a failed delivery, a failed or retried attempt, an abort, or a create hook that stored the message under another id.
    - **Provider attempts.** `execution/live.ts`'s `LiveFrames` service does nothing by default, and `serve`'s layer writes to connections. Each provider attempt opens its own draft in `execution/call.ts`, under the attempt's provisional id. Its role comes from `responseMessage` (`execution/response.ts`), so side B's draft is `user`. Its depth and parent come from the write context that `commitMessage` merges (`execution/messages.ts`).
    - **Chunks.** Deltas go out as `message_chunk` or `reasoning_chunk` to every connection that the filters admit (§16.2 items 15 and 16). Storage flushes the redactor before the commit, so the stored record follows every chunk. Reasoning fragments are never stored (§16.2 item 12).
37. **The online redactor** (B2) is server rule 15. One runs per attempt and channel, with the same literal, JSON-escaped, and sanitized forms as `execution/redact.ts`.

    **The effective classification has a version.** Two numbers make it up:
    - **A process epoch.** It rises before the SQL runs of every write that can change what a thread's rows classify: sealing, which every environment and classification write does first (server rule 32), and `setAgent`, whose change of identity reclassifies existing rows by declared name (`ThreadStore.ts`, `SubagentStore.ts`).
    - **A count on the run's live set.** It rises on every addition, such as `instanceEnv()` (`thread-state.ts`).

    Before the redactor releases text, it compares both numbers with the ones it last screened under. When either changed, it reloads the run's set, and compares again after the reload. The reload waits for any transaction in flight, because the store has one connection. It releases text only when the version held still across the reload. So every byte is screened against every classification that took effect before the byte left.
38. **Events** (B3). `state.emit` stays synchronous and returns `void` (Threads §1.2.2).
    - It checks the type, and that the data has JSON text, with `undefined` becoming `null`. A bad argument throws synchronously (Threads §5.2).
    - It enqueues the event with the authority it was given.
    - The hub screens the event at delivery: with the thread's set for a plain handle (`specification:threads:b1cf2198`), or with its chain's full set for a relayed one (subagents.md rule C36). A chain that has ended by then drops the event.

    In `relayed-gate.ts`, `emit` gets a synchronous path, as `queueTool` has under rule C41. It checks the chain it knows, takes its arguments, and enqueues the chain. It is never routed through the asynchronous taking branch.

    **Before M5-11** (B18, settled in M5-9), the hub's `pushEvent` delivers an `event` frame to every connection of its thread, and an opening connection buffers it behind its snapshot. A test injects one while a connection opens. M5-11 wires `state.emit` to it.

    `tool_call_started` with `{ id, name, progress }`, and `tool_call_done` with `{ id, name, status }`, are sent from the tool lifecycle whenever the thread is watched, whether or not a hook is installed (`tool-lifecycle.ts`, Hooks §5.1 and §5.5).
39. **Order.** A message's frames are its draft, then its chunks in order, then its stored or failed record (§16.2 item 4). Durable frames follow commit order. Live frames are written synchronously before their message commits.

## 8. Readings and statements carried in

- **Pending records** exist only on the stream, as drafts (rule 36). Spindle stores a message once it is complete. That extends DIVERGENCES "Queued input is not a message until the drain stores it", and closes `specification:threads/messages:2d964c36`.
- **A draft's end.** Client API §16.2 items 10 and 11 make `message_data` replace a draft. Spindle's choice is that every draft it sends ends with a record for its id (rule 36).
- **Message order.** The API orders by `created_at` (§11). History and `getMessages` keep `seq` (message-invariants rule 5).
- **Required parent hooks** (Agents §6, `specification:agents:33001fe2`). Composing activates them, and existing tests witness that. The disclosure clause binds a composition UI, which Spindle does not ship. The M5-4 audit sets the entry from those facts.
- **A client's duties** (`specification:threads/client-api:3514aab2`, `specification:threads/client-api:4f3c02b1`) bind clients, and Spindle ships none. The audits decide whether they are `not-testable`.
- **Status without polling** (`specification:threads/execution-state:ff3ed10f`) comes from rules 30 and 34. **Silent messages in ordinary lists** (`specification:threads/messages:79171656`) comes from rules 17 and 35.

## 9. Changes to earlier notes

- **Server rules 1, 21, 22, 23, and 40.** A server no longer shares its database with commands that run work (rules 1 to 4). Durable work, takeover, and the stop's hold stay for restarts, and for use without a server.
- **Server rule 2.** The reserved paths are exactly rule 5's.
- **Server rule 9.** The policy reads the key's scope (rule 7).
- **Server rule 11.** A ticket's thread is the one its path names, and a revocation closes with 1008 (rules 28 and 31).
- **Server rules 6 and 20.** The request deadline ends when an upgrade is accepted.
- **Server section 14, "Endpoint authentication statuses".** A denied caller gets 403.
- **Message-invariants rule 2.** A client send keeps its reserved id (rule 23).
- **Thread-ownership M1-6 decision 9.** Message deletes are allowed on a terminated thread (decision 3).
- **Thread-ownership M1-6 decision 3.** `recover`, with or without `--force`, refuses while a live server holds the lease (decision 6).

## 10. Decisions

### The operator's, 2026-12-08

1. **The server holds its database** (rules 1 to 4). This reverses M4's shared serving. The note settles the open parts:
   - key writes stay allowed;
   - the lease is taken in one `BEGIN IMMEDIATE` transaction against `holders`;
   - expiry is the process probe alone (decision 6).
2. **New keys reach only the threads they create.** `--admin` reaches every thread, and M4's keys become admin.
3. **A message delete commits on a terminated thread.** Updates and value writes stay refused.
4. **The official client is not used.** That is a constraint, not a question.
5. **`specification:providers:da82bb5b` is retagged to M7.** Providers §2.1 calls `request.providerOptions` "Runtime overrides", and the send shape (§12) has no such field. It belongs with M7's model configuration. It would change if the Client API gained a per-request options field. M5-3 makes the ledger edit.
6. **Nothing force-releases a live server's lease** (the lead's call, a two-way door, rules 2 and 3). Only `processAlive` frees a lease. No command settles runs or writes recovery state while a live process holds one. This removes three hazards: a frozen server resuming after a forced release, a recovery write on another connection that the capture never sees, and a former server's tickets.

   The cost: an operator must kill a hung server by its pid. A pid that another program has taken keeps the lease live until that program exits, too. Reopen if a hung server must be recovered without a kill.

### Decided by this note

Each is a two-way door.

- **Frames come from `TEMP` triggers and one hub.** That makes them complete and event-time, and never written to disk. Undo cost: low. Revisit if serving moves off a single connection.
- **Drafts are not stored.** Storing them would add a write per step and a recovery case. Undo cost: high. Revisit if the spec makes reads return generating messages.
- **Stop arbitrates in settlement**, and does not hold the tree. Undo cost: low.
- **A deleted child stays as a tombstone** while its parent lives. Undo cost: low.
- **No cursor and no CORS. A file response sends `Content-Security-Policy: sandbox`.** Undo cost: low.
- **Limits.** Pages of 1,000; 100 tags; 32 tickets per key; client frames of 4 KiB; 1,024 connections; a 4 MiB output buffer; a 100 ms hub backstop. Undo cost: trivial.
