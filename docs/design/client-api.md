**Status.** Revised for milestone M5 on 2026-12-08, after GPT-6.2 Astra's review of `95c974d1` found 18 blocking findings (B1 to B18) and 4 notes, and after the operator's decisions of the same day (section 10).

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
- **`threads.deleting_at`** marks a deletion, and **`threads.purged_at`** marks a tombstone (section 5).

Kept in memory, each bounded by what is live (server rule 24):

- tickets (rule 28);
- connections (rule 30);
- the `temp.watched` and `temp.frames` tables of the serving connection (rule 33);
- one redactor per provider attempt that is streaming (rule 37).

## 2. The server holds its database

1. **One lease, taken atomically.**
   - `serve` takes the lease in one `BEGIN IMMEDIATE` transaction. That transaction must find no live lease and no live holder other than itself.
   - A command becomes a holder (`RunStore.acquireHolder`) in a transaction that must find no live lease held by another process.

   So a server and a command that runs work exclude each other, whichever starts first. Live means `processAlive(pid)`, run inside the transaction. Time never decides, as with runs (thread-ownership M1-6, decisions 2 and 4).
2. **Who refuses.** While a live lease exists, a second `serve` refuses, and so does every command that would become a holder: `run`, `send`, `chat`, and `recover` without `--force`. Each refuses before it writes, and names the server's pid and start time. These stay available:
   - `status`, which then reports without repairing, because the server repairs.
   - `validate`.
   - `key add` and `key revoke`. A key write runs no work, and rule 31 applies a revocation within one poll.
3. **A crashed or frozen holder.** The next `serve` takes over a lease whose process is gone, in the same transaction. `spindle recover --force` releases the lease of a frozen server, or of a pid that another program reuses, and prints what it released. That command already releases frozen holders (M1-6 decision 3).
4. **What the lease buys.** Every run, admission, and reported write happens in the serving process. Its effects:
   - Frames are an in-process publish (section 6).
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
15. **The creatable set** is every local agent and each packed package's entry agents (§5 item 6), less any agent whose side A prompt refuses `{}` as arguments. The Client API carries no arguments, so every listed id stays creatable (§5 item 2). Whether `{}` is accepted is a definition fact computed at startup (server rule 28). `GET agents` returns the set: `title` is the title, or the name; `primary` is false only when the definition sets `primary: false`; and each side's backing comes from the definition (§5, `specification:agents:afee8031`).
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
    - **Admission.** One transaction stores the attachments, writes the woken entry, and clears the tree's hold (server rules 22 and 23). The route answers 202 only after that commit (§12 items 4 to 7).
    - **Ids.** `messageIdTaken` also checks reservations, so nothing else can take the id. The drain stores the message under its reserved id. A create hook's other changes apply, and its new id is ignored with a warning, for these entries only (§12 item 8 against Hooks §4.1).
    - **Delivery.** `user` and `assistant` follow Messages §4's perspectives. A `system` message keeps its role and starts the turn a `user` message would; that is Spindle's reading.
    - **Termination.** A terminated thread answers 423.
24. **A tool's `queueMessage` is unchanged.** Its entry reserves no id and gets no draft, and a create hook may still choose its id, because no caller was promised one (B8).
25. **Stop** (B7). One transaction reads the run.
    - With no run in flight, it changes nothing (§15 item 3).
    - Otherwise it sets `stop_flow` to the run's flow, guarded on `flow_id` and `running`. The settlement transaction reads `stop_flow`, and a run whose flow is named there settles idle with `aborted_by_user`, whatever it carried. The two writes serialize on the writer lock, so either order meets §15 item 2.
    - After the commit, the route cancels the execution of that flow (`Execution.cancel`), never whichever run holds the thread by then.

    Settlement clears `stop_flow`. A stop holds no tree, records no message (§15 item 5 is a MAY), and answers without waiting.

## 5. Deleting a thread

26. **Mark and quiesce** (B1). One transaction finds the set: the addressed thread and its descendants, by `parent_id`. It sets `deleting_at`, terminates the set as `RunStore.terminate` does, and deletes its queue entries.
    - From then on, the fence refuses every write to a marked thread, and `createThread` refuses a marked parent.
    - A child create that commits before the mark is in the set, because writers serialize (§10 items 1 to 3).
    - The route then cancels each local run in the set and waits for its settlement. It closes every connection to the set with 1000, and refuses new ones (rule 30) (§10 item 4).
    - A run that has not settled by the request deadline leaves the delete at 5xx with the marks in place.
27. **Purge and answer** (B10).
    - Batches delete each thread's messages, files, values, environment rows, and the waits whose origin is in the set.
    - One final transaction deletes every thread row and registry row of the set. When the addressed thread's parent lies outside the set, it tombstones that thread instead: `purged_at` is set, and arguments, settings, classifications, and tags are emptied.
    - Thread rows go last, so a retry finds the whole original set again by `parent_id`.
    - A wait that an outside parent owns stays with the tombstone, and so does any answer the child committed (`blocking.ts`).
    - The route answers 200 with every id in the set only after the final commit (§10 items 5, 6, 8, and 9). After that, every route answers 404, the stream route without an upgrade included (§10 item 7).

## 6. The stream

28. **Tickets** (§4, server rule 11). Issuance answers 400 unless `pathname` passes §4 item 2 and names a thread's stream route. Spindle also refuses a `?` or `#`.
    - A ticket is 32 random bytes, held in memory with its key's hash, its `pathname`, and an expiry 60 seconds away.
    - A key holds at most 32 unused tickets, and a new one evicts the oldest.
    - The upgrade deletes the ticket before it checks it. It then compares the raw request target's path, before the router's WHATWG parse and without the query, with `pathname` exactly (§4 item 5, B12). It also checks the expiry and the key. Any failure answers 401.
    - A ticket is never a bearer credential (§4 item 9).
29. **The handshake** (B13).
    - Rule 6's steps run, then a request that is not a WebSocket upgrade answers 400 (§16 item 1).
    - Spindle checks `Upgrade: websocket`, `Sec-WebSocket-Version: 13`, and the key itself, so the `ws` package never writes a refusal of its own.
    - Each refusal is an HTTP error body (§3.2 item 3).
    - A connection slot (`--max-streams`, 1,024) is reserved synchronously before any asynchronous check. Past the limit the upgrade answers 503.
    - The handshake happens when the route acquires the socket's reader (`NodeHttpServer.makeUpgradeHandler` in `@effect/platform-node`), which comes last.
30. **Subscribe, snapshot, deliver** (B6).
    - A connection inserts its thread into `temp.watched`, so capture starts.
    - The hub fiber, between drains, runs one deferred read transaction. It drains `temp.frames` to the existing connections and reads the thread's stored status and `deleting_at`.
    - That status is the first frame (§16.2 item 1), and the connection then receives every later drain. A change committed before the snapshot is in the snapshot. One committed after it arrives as a frame.
    - A marked thread's connection closes at once with 1000.
31. **Heartbeat, revocation, and close.**
    - The reader answers `stream_ping` with `stream_pong` on that connection and ignores every other client frame. It calls nothing that runs work (§16.3).
    - `maxPayload` is 4 KiB, and a larger frame closes the connection with 1009.
    - Each control poll rechecks every key hash held by an open connection or a live ticket against `api_keys`, closes revoked keys' connections with 1008, and drops their tickets (B11). The set is bounded, and no wall clock is read.
    - Shutdown closes with 1001.
32. **Bounded output** (B13). Effect's WebSocket writer calls `ws.send` and returns at once (`effect/socket/Socket.js`), whatever `Socket.Writer` documents. So a frame of `n` bytes is written only when `outboundBytes() + n <= 4 MiB`, or when nothing is pending. Otherwise the connection closes with 1013. A buffer never holds more than 4 MiB plus one frame. `outboundBytes(request)` is a platform member that reads the `writableLength` of the `node:http` socket.

    Astra's probes on Node 22.22.3 and Bun 1.4.5 showed an upgrade, a text frame read as a string, a JSON 401 before the handshake, and 1001 at shutdown. M5-1 proves `writableLength`, `maxPayload`, and keepalive on both runtimes.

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
    - A client send becomes a draft: `status: 'pending'` under its reserved id. A failed delivery ends that draft `failed` (§12 item 9).
35. **Filters.** One predicate per connection decides every frame:
    - depth, for `message_data`, `message_chunk`, and `reasoning_chunk` (§16.2 item 6);
    - `includeSilent`, for `message_data` (§16.2 item 7);
    - the `reasoning` opt-in, for `reasoning_chunk` (§16.2 item 5).

    `thread_status` and `event` frames pass unfiltered (§16.2 item 8). Each frame is serialized once, as one JSON text frame.
36. **Live frames** (B14). `execution/live.ts`'s `LiveFrames` service does nothing by default, and `serve`'s layer writes to connections.
    - Each provider attempt opens its own draft (`execution/call.ts`). Its id is the attempt's provisional message id. Its role and depth come from `responseMessage` (`execution/response.ts`), so side B's draft is `user`.
    - Deltas go out as `message_chunk` or `reasoning_chunk` to every connection that the filters admit (§16.2 items 15 and 16).
    - A draft `message_data` goes to a connection only when the record cannot turn silent for it. That holds when the connection set `includeSilent`, or when no `before_create_message` hook applies to the prompt (a definition fact).
    - Every exit ends the attempt. A retry or failure flushes the redactor and ends the draft `failed`. Storage flushes it before the commit, so the stored record follows every chunk.
    - Reasoning fragments are never stored (§16.2 item 12).
37. **The online redactor** (B2) is server rule 15. One runs per attempt and channel, with the same literal, JSON-escaped, and sanitized forms as `execution/redact.ts`.

    Every classifying write seals first (server rule 32), and the sealing codec bumps a process epoch before the write's SQL runs. The redactor compares that epoch before it releases text. When the epoch has changed, it reloads the run's set first. That read waits for any transaction in flight, because the store has one connection. So each byte is screened against every classification committed before it was released.
38. **Events.** `state.emit` checks the type, and that the data has JSON text, with `undefined` becoming `null` (Threads §5.2). It enqueues the event synchronously, and the hub screens it at delivery with the thread's set (`specification:threads:b1cf2198`). A relayed handle's event is screened with its chain's full set (subagents.md rule C36), as a taking method in `relayed-gate.ts`.

    `tool_call_started` with `{ id, name, progress }`, and `tool_call_done` with `{ id, name, status }`, are sent from the tool lifecycle whenever the thread is watched, whether or not a hook is installed (`tool-lifecycle.ts`, Hooks §5.1 and §5.5).
39. **Order.** A message's frames are its draft, then its chunks in order, then its stored or failed record (§16.2 item 4). Durable frames follow commit order. Live frames are written synchronously before their message commits.

## 8. Readings and statements carried in

- **Pending records** exist only on the stream, as drafts (rules 34 and 36). Spindle stores a message once it is complete. That extends DIVERGENCES "Queued input is not a message until the drain stores it", and closes `specification:threads/messages:2d964c36`.
- **A draft's end.** Client API §16.2 items 10 and 11 make `message_data` replace a draft. Spindle's choice is that every draft it sends ends with a record for its id (rules 34 and 36).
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

## 10. Decisions

### The operator's, 2026-12-08

1. **The server holds its database** (rules 1 to 4). This reverses M4's shared serving. The note settles the open parts:
   - key writes stay allowed;
   - the lease is taken in one `BEGIN IMMEDIATE` transaction against `holders`;
   - expiry is the process probe alone, and `recover --force` is the way out.
2. **New keys reach only the threads they create.** `--admin` reaches every thread, and M4's keys become admin.
3. **A message delete commits on a terminated thread.** Updates and value writes stay refused.
4. **The official client is not used.** That is a constraint, not a question.
5. **`specification:providers:da82bb5b` is retagged to M7.** Providers §2.1 calls `request.providerOptions` "Runtime overrides", and the send shape (§12) has no such field. It belongs with M7's model configuration. It would change if the Client API gained a per-request options field. M5-3 makes the ledger edit.

### Decided by this note

Each is a two-way door.

- **Frames come from `TEMP` triggers and one hub.** That makes them complete and event-time, and never written to disk. Undo cost: low. Revisit if serving moves off a single connection.
- **Drafts are not stored.** Storing them would add a write per step and a recovery case. Undo cost: high. Revisit if the spec makes reads return generating messages.
- **Stop arbitrates in settlement**, and does not hold the tree. Undo cost: low.
- **A deleted child stays as a tombstone** while its parent lives. Undo cost: low.
- **No cursor and no CORS. A file response sends `Content-Security-Policy: sandbox`.** Undo cost: low.
- **Limits.** Pages of 1,000; 100 tags; 32 tickets per key; client frames of 4 KiB; 1,024 connections; a 4 MiB output buffer; a 100 ms hub backstop. Undo cost: trivial.
