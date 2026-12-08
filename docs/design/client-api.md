**Status.** Written for milestone M5 on 2026-12-08 from `main` at `946f0779`. It reads Standard Agent Specification 0.2.0 (`f462a67`), `@standardagents/spec` 0.45.13, and `effect` and `@effect/platform-node` 4.1.5 as installed. It settles the M5 items of `docs/plans/milestones.md`: the Client API page and the 29 statements on other pages that wait for it. It builds on `docs/design/server.md`, whose rules 11 and 15 were written for M5. Section 13 lists what this note changes in earlier notes. Section 14 lists the operator's questions and the calls this note makes itself. `docs/plans/m5-client-api.md` is the build plan. No adversarial review has read this note yet.

# The thread client API

M5 gives a client the routes and the WebSocket stream of the Client API page (Client API §2, `specification:threads/client-api:a6f77933`). With them a client can:

- list agents;
- create, list, read, update, and delete threads;
- read, send, and delete messages;
- read files;
- stop a run;
- watch a thread live.

Three rules from M4 frame every section:

- A caller across the network is untrusted (server.md, introduction).
- The runtime redacts everything it writes itself, and the Client API's reads and frames are such writes (server.md rule 12).
- A record the runtime returns is one function of the stored row and of the thread's secret set when it is read (server.md rule 13).

## 1. Data model

Each fact has one home. Everything else is derived when it is read.

- `threads.owner` is the `ThreadUser.id` (`key:{name}`) of the key that created the thread's root. It is null for a tree that a CLI command created. A trigger copies a child's owner from its parent at insert, as `threads_root` copies `root_id` (migration 0018). Nothing updates the column, so every copy names the root's owner for life.
- `threads.tags` is a JSON array of strings, `[]` by default.
- `threads.last_activity_at` is in microseconds. It starts at `created_at`, and two triggers raise it. One takes the greater of it and a new message's `created_at`. The other takes the greater of it and a new `run_since`. It never falls.
- `api_keys.scope` is `admin` or `owner`. Every row that exists when the migration runs gets `admin`, so server.md decision 2 still holds for each M4 key.
- `thread_counts` holds one row per owner and agent: the number of threads that a listing shows. Triggers on insert, delete, handoff, and tombstone keep it.
- `queue.message_id` is the id a queued message will be stored under. It is chosen at admission (rule 26).
- `threads.stop_flow` is the flow that a stop request names (rule 28). Settlement clears it.
- `feed` is an append-only log of the committed changes that the stream reports (rule 45). Triggers write it in the transaction of each change. Its rows live 30 seconds.
- `threads.deleting_at` is a deletion's mark, and `threads.purged_at` its tombstone (section 6).
- The indexes are those of rules 18 to 20.

Derived, never stored: the creatable set, a thread's preview, a ticket's validity, and a connection's filters.

Held in memory only while live, and bounded by what is live (server.md rule 24): tickets (rule 38), open connections (rule 40), and the redactor of each message whose content is streaming (rule 49).

## 2. Routes and requests

1. **The routes.** The runtime owns these exact routes under `{prefix}` (Client API §2):
   - outside any thread: `POST auth/websocket-ticket`, `GET agents`, and `POST threads` and `GET threads`;
   - under `threads/{id}`: the thread itself (`GET`, `PATCH`, `DELETE`), `GET messages` and `POST messages`, `DELETE messages/[]`, `GET fs/[*]`, `POST stop`, and `GET stream`.

   The bootstrap's `variables/[]` stays (server.md rule 2). A new `server/routes.ts` lists every runtime route, and `RESERVED` in `match.ts` becomes that list.
2. **Reserved first segments.** An endpoint path whose first segment is `messages`, `fs`, `stop`, `stream`, or `variables` belongs to the runtime. It matches a runtime route or answers 404. No package route serves it, a catch-all included. A package endpoint whose pattern begins with one of those static segments is a definition issue (Client API §2 item 2, `specification:threads/client-api:d9e56a97`). This narrows server.md rule 2 (section 13).
3. **One order.** A thread route keeps the order of server.md rule 3: path, route, caller (401), thread (404), access (403), body, handler. A route outside a thread skips the thread and access steps. Every Client API route is `authenticated` (§3.1 item 1), so an anonymous caller learns nothing about thread ids. Step (d) treats a tombstoned thread as missing (rule 34).
4. **One body reader.** After server.md rule 5's intake, a route that takes a body decodes it as UTF-8 JSON (§3.2 item 1). One Effect Schema per request type decodes the result. A body that is not a JSON object answers 400 `invalid_body`. A member that no schema names is ignored, which §1 item 3 allows. A query parameter is read with `URLSearchParams.get`, so a repeated one counts once. A count that is not a decimal safe integer answers 400.
5. **One error shape.** Every refusal is `{ "error": { "code", "message" } }` with fixed text, from the code table in `server/request.ts`, which M5 extends (§3.2 item 3, `specification:threads/client-api:653f5213`). Each route maps only its own typed refusals to 400, 403, 404, 409, or 423. Every other failure is 500 `internal_error`, and a full stream table is 503. So no status from the spec's table reports an internal failure (§3.2 item 5, `specification:threads/client-api:ed8c882c`).
6. **One clock conversion.** Spindle stores microseconds (`nowMicros` in `store/database.ts`). The API converts at the edge, with one function per unit (§3.3):
   - A thread's `created_at`, `last_activity_at`, and `last_message_at` are whole seconds: the floor of microseconds over 10⁶.
   - `terminated`, a message's `created_at`, and `ThreadStatus.since` stay in microseconds.
   - An `event` frame's `timestamp` is in milliseconds.

   A thread with no later activity has equal `created_at` and `last_activity_at`, because both are one stored value converted once (§7 item 6, `specification:threads/client-api:d66968a2`).
7. **A terminated thread is open to every route but send.** On a terminated thread, every route behaves as it does on an open one: read, list, update, stream, stop, delete, and delete a message. Only `POST messages` answers 423 (§3.2 item 6). The message delete needs a change to thread-ownership decision 9, which is an operator's choice (section 14, question 3).

## 3. Owners and access

8. **The owner is the creating key.** `POST threads` writes the caller's id to `threads.owner`. No member of the request names an owner (§6 item 1, `specification:threads/client-api:64e9475a`, `infrastructure:runtime:ef2bea18`).
9. **The owner is not a user.** The Users page is a Draft, so a thread has no user, as today:
   - `state.userId` is null, and `state.user()` resolves `null`. `specification:threads:ac0df6bc` stays with Later.
   - The API's `user_id` is null too, because it reports the thread's user.

   The owner is an access fact. The API uses it and does not publish it (section 12).
10. **Two scopes, one policy.** A key is `admin` or `owner`. Server.md rule 9's policy becomes this:
    - An `admin` caller reaches every thread.
    - An `owner` caller reaches the threads whose `owner` is its own id.

    One function decides access for every route that asks: each Client API thread route, the stream upgrade, a package endpoint's `threadAccess`, and the bootstrap routes. A key's scope never changes. A key's name is never reused (server.md rule 10), so an owner names one key for life. An `admin` key still reaches the threads of a revoked key.
11. **A listing follows the policy.** An `admin` listing holds every thread. An `owner` listing holds the threads the caller owns (§7 item 2, `specification:threads/client-api:baf2d169`). Both the listing and the policy read the `owner` column, so they cannot disagree.
12. **Denied is 403**, as §3.2's table says. Thread ids are random UUIDs, so a 403 tells a caller only that an id it already holds exists. This settles the reading that server.md section 14 left to M5.
13. **The creatable set comes from the registry.** It holds every local agent and each packed package's entry agents (§5 item 6, DIVERGENCES "Which packed agents are entry points"). It is the same for every key. `GET agents` returns it, filtered to primary agents when `primary` is the string `true`. `POST threads` accepts exactly its ids (§5 items 2, 7, and 8; §6 item 5). An agent's `id` is its qualified name.

## 4. Reading

14. **Agents.** Each field comes from the definition (§5 items 3 to 5, `specification:agents:afee8031`):
    - `title` is the definition's `title`, or its `name`.
    - `primary` is `false` only when the definition sets `primary: false`.
    - Each side's backing is `human`, `prompt`, or `handler`.
    - `description` and `icon` are `null` when the definition leaves them out.
15. **A thread read** returns the row's fields and the agent from the registry. The agent is `null` when its definition is gone (§8 item 3). `status` comes from `ThreadSupervisor.status`, the read that `state.status()` makes, so the two cannot differ (§8 item 2, `specification:threads/client-api:e0e1a6f8`).
16. **Reason codes pass through.** A status's `reason` is the stored code, unmapped. Spindle writes three codes that Execution state §4.2's table lacks: `handoff` and `max_total_turns` (idle), and `handler_error` (failed). A client receives them as written. Spindle's own clients print every code raw: `spindle status`, `chat`, `run`, and `send`. That closes the client half of `specification:threads/execution-state:1a0354bc` and `specification:threads/execution-state:7029c151`.
17. **A thread listing** orders by `last_activity_at` descending, then by `id` descending (§7 item 3). It includes children, with `parent` set, because the runtime defines listing policy (Runtime §10, Client API §1 item 6). `status` is the run state column alone, and `status_reason` is the reason while that state is `failed` (§7 item 9). `limit` defaults to 50 and `offset` to 0. A `limit` above 1,000 is read as 1,000, and `hasMore` stays true while matching threads remain.
18. **A listing's cost does not grow with the number of threads.** A listing has four forms, and four indexes serve them:
    - `(last_activity_at, id)`;
    - `(agent_id, last_activity_at, id)`;
    - `(owner, last_activity_at, id)`;
    - `(owner, agent_id, last_activity_at, id)`.

    A page costs one seek and `offset + limit` index steps, plus a step for each tombstone it passes (rule 32). Tombstones are rare, so the listing skips them with a filter rather than a partial index. `total` sums the matching rows of `thread_counts`, at most one per owner and agent, so it never counts threads (§7 item 4). A handoff changes `agent_id`, and a trigger moves the thread's count. Each message insert raises `last_activity_at`, which updates four index entries. That costs O(log n) in the number of threads and does not grow with the thread's length. A deep offset still steps over `offset` entries, because the spec pages by offset. Spindle adds no cursor (section 14).
19. **The preview** comes from the newest message, by `created_at` and then `seq`, that is neither silent nor deeper than 0. The partial index `messages_visible (thread_id, created_at, seq) WHERE silent = 0 AND depth = 0` finds it with one seek per listed thread.
    - `last_message_preview` is that message's projected content (rule 21), whitespace collapsed, cut to 200 code points. The cut comes after redaction, so it never splits a redaction marker open.
    - `last_message_at` is that message's time.
    - Each is null when no such message exists, and the preview is also null when the content is null or empty (§7 item 7).
20. **Message reads order by time.** The API orders messages by `created_at`, then `seq`, which gives the same order on every read (§11 items 3, 6, and 9).
    - `desc` skips `offset` messages from the newest end and takes the next `limit`. The page is returned oldest first.
    - Silent messages are left out unless `includeSilent` is the string `true` (§11 item 4, `specification:threads/messages:79171656`).
    - Messages deeper than `depth`, default 0, are left out (§11 item 5).
    - `limit` defaults to 100 and is read as at most 1,000, as in rule 17.

    One deferred read transaction gives `total` and the page a single snapshot, as `getMessages` does. `messages_by_time (thread_id, created_at, seq)` serves every filter, and `messages_visible` serves the default one. `total` counts the matching rows of one thread, so a read's cost grows with that thread's length. No step reads it, so the guard of rule 6 of "Rules for the next milestones" holds.
21. **Every record is projected.** A page's messages, the preview, and every `message_data` frame pass through server.md rule 13's projection, with the thread's secret set at that moment. So a read and a frame of one message at one moment are equal (§16.1 item 3, `specification:threads/client-api:d5f22ead`). A page that holds a message whose kept id would be redacted answers 500, because `publicMessages` refuses such a page.
22. **A file read streams.** `GET fs/{path}` decodes its segments by server.md rule 4 and joins them under `/` (§14).
    - A missing path answers 404, and so does a directory (§14 items 4 and 5).
    - Otherwise one read takes the file's record and its content id. The body then streams the content's 1 MiB chunks in order, one chunk per read, so a download holds one chunk in memory.
    - The response sends the stored MIME type in `Content-Type`, with `X-Content-Type-Options: nosniff` and `Content-Security-Policy: sandbox`.
    - It adds `Content-Disposition: attachment` when the type's essence, compared without case or parameters, is `text/html`, `image/svg+xml`, or `application/xhtml+xml` (§14 items 1 to 3).
    - A stored type that does not parse as a MIME type goes out as `application/octet-stream`, because a client can choose that text (rule 54).
    - If the content is removed while it streams, the response ends incomplete.

## 5. Changing threads and messages

23. **Create** writes one root row in one transaction (§6, `specification:threads/client-api:ab532b8e`). The row takes the caller as owner, the request's `tags`, and empty arguments, because the Client API gives a create none. The request's `env` is written in the same transaction as an external `setEnv` at rest writes it: sealed (server.md rule 31), and typed `secret`, the default for a new name (secrets.md §1.4 rule 2). Create queues nothing, so no execution starts. These requests answer 400: a missing or non-string `agent_id`, `tags` that are not an array of strings, and an `env` that is not an object of strings (§6 item 4). An `agent_id` outside the creatable set answers 404 (§6 item 5).
24. **Update** replaces `tags` and returns the row (§9). A body with no `tags` answers 400 `nothing_to_update`. Tags are not history, so no run fences the write.
25. **Send** (§12). Validation comes first. `role` must be one of the three roles. Content that is not blank, or a non-empty list of attachments, must be present. Each attachment's `data`, and its `thumbnail` when present, must be strict base64. Then one admission transaction does four things:
    - It stores each attachment in the thread's file system as `queueMessage` does today (DIVERGENCES "queueMessage stores a new file with its queue entry").
    - It writes the queue entry with `wake` set and a fresh `message_id`.
    - It clears the tree's hold.
    - It is the supervisor's human admission, so this process claims the thread after the commit (server.md rules 22 and 23).

    The route answers 202 `{ "status": "queued", "messageId" }` once that transaction commits, and never before. A failed commit answers 5xx and stores nothing (§12 items 4 to 7, `specification:threads/client-api:4aa88156`). A terminated thread answers 423 (§12 item 3). A thumbnail is checked and then dropped, since `getFileThumbnail` returns `null` (thread-files.md section 7).
26. **A queued message keeps its id.** The drain stores the entry under its `queue.message_id`. A `before_create_message` hook still transforms the message. Its choice of a new id is ignored with a warning, as `execution/messages.ts` ignores a secret id today. So `messageId` is the stored record's id, for every queued message (§12 item 8, `specification:threads/client-api:2eb0a98d`). Hooks §4.1 says to insert the hook's returned object, so the two pages conflict on this one field. Spindle follows the Client API, and DIVERGENCES records the conflict.
27. **Delete a message** is `deleteMessage` with an external origin at rest (§13, `specification:threads/client-api:421dad93`). It removes the message and the results it owns (message-invariants rule 8), and answers 404 when the thread holds no message with that id. A message whose calls are still open in the running flow answers 409 `message_in_use` (thread-ownership M1-6 decision 8). The delete sends no frame (§13 item 4). On a terminated thread it commits (rule 7).
28. **Stop** (§15). One transaction reads the thread's run.
    - With no run in flight, the transaction writes nothing, and the route answers 200 `{ "status": "stopped" }` (§15 item 3).
    - With a run in flight, it sets `threads.stop_flow` to that run's flow. If this process holds the flow, the route calls `supervisor.abort` after the commit. That settles the run idle with `aborted_by_user` (`Execution.cancel`).
    - Otherwise, the holder's next control poll reads `stop_flow` for each flow it owns and aborts the matching run the same way.

    Settlement clears `stop_flow`, so a stop never reaches a later run. The route answers once the request is durable and does not wait for the settlement, which the stream reports. It ignores a request body (§15 item 1) and records no message (§15 item 5 is a MAY). It does not hold the tree (section 14).

## 6. Deleting a thread

The deletion set is the addressed thread and every descendant (§10).

29. **Mark first.** One transaction does the following:
    - It finds the set with the recursive query over `parent_id` that terminate uses (`store/trees.ts`).
    - It sets `deleting_at` on each thread in the set.
    - It terminates the set as `RunStore.terminate` does. That sets `terminated_at`, settles each running row idle with `aborted` (which fences its flow), deletes effects, and ends bootstrap requests.
    - It deletes the set's queue entries.

    From then on, the fence refuses every write to a marked thread, from any origin, with `ThreadDeleting`. That includes the outside injection that decision 9 lets through on a terminated thread. `createThread` refuses a marked parent.

    SQLite serializes writers. A child create that commits before the mark is in the set. One that commits after it meets the refusal. So the set is closed to new work before anything is deleted (§10 items 1 to 3, `specification:threads/client-api:cbc7f792`, `specification:threads/client-api:1add4340`, `specification:threads/client-api:125360de`).
30. **Abort what runs.** After the mark commits, this process aborts its own runs in the set through the terminate listeners of `abort-link.ts`. Another process's run is already fenced, so nothing it does persists, and its control poll cancels it within 250 ms (server.md rule 21). From the mark's commit on, no execution in the set can persist state or start a run (§10 item 7).
31. **Close the streams.** Before the purge, the server closes each of its connections to a thread in the set with code 1000. The mark also writes a `feed` row, so every other serving process closes its connections at its next tail. A connection that registers after the mark sees the mark and closes (rule 40) (§10 item 4, `specification:threads/client-api:c4bb5bc7`).
32. **Purge, deepest first.** The purge runs one thread per transaction, deepest first, with the addressed thread last. Each transaction deletes the thread's messages, its files and any chunks no other file references, its values, environment rows, waits, and bootstrap requests. Then the set's registry rows and thread rows are deleted from the bottom up.

    The addressed thread is the one exception, when its parent is outside the set. The parent's registry and history still name it, so its row stays as a tombstone with `purged_at` set. The purge empties the tombstone's arguments, creation arguments, settings, classifications, and tags (§10 item 5).
33. **Answer, or stay repeatable.** The route answers 200 only after the purge's last transaction commits. `deletedThreadIds` lists the set, the addressed thread first, and `deletedCount` counts it (§10 item 6). A failure part way answers 500 and leaves every mark in place. The set stays closed to new work, and the addressed thread stays addressable, because its row goes last. A repeated request finds the marked set again and finishes the purge (§10 items 8 and 9). A mark is never removed.
34. **After the deletion**, every route answers 404 for a deleted or tombstoned thread, including a stream request that is not an upgrade. Step (d) of rule 3 treats both as missing (§10 item 7). No listing shows a tombstone, and setting one lowers its count.

## 7. The stream: transport

35. **What the installed Effect provides.** `NodeHttpServer.layerServer` of `@effect/platform-node` 4.1.5 registers an `upgrade` listener on the `node:http` server. It hands an upgrade request to the same app as any other request.
    - `HttpServerRequest.upgrade` completes the handshake through `WebSocketServer.handleUpgrade` of the `ws` package, and returns a `Socket.Socket` (`effect/http/HttpServerRequest.d.ts`).
    - A handler that never calls `upgrade` answers with an ordinary HTTP response. So a refused upgrade carries its status and error body by construction (§3.2 item 3).
    - The layer's `websocket` option passes `ws` server options such as `maxPayload`.
    - At shutdown, the layer sends each WebSocket the close code 1001 before the graceful timeout (`NodeHttpServer.d.ts`).

    On Node, the upgrade, the frames, and shutdown need no new code in `platform/`.
36. **What it does not provide.** `Socket.Writer` documents that a write applies the transport's backpressure. But the WebSocket writer of `Socket.fromWebSocket` calls `ws.send` and succeeds at once (`effect/socket/Socket.js`). Nothing waits for the peer, and a `Socket` exposes no buffered amount.

    The platform module fills the gap with one member, `outboundBytes(request)`. It reads the `writableLength` of the `node:http` socket under the request, which is the socket that `ws` writes to. The platform also makes two settings:
    - `HttpServerLive` sets `websocket: { maxPayload: 4096 }`, so a larger client frame closes the connection with 1009.
    - An accepted socket gets TCP keepalive, so the operating system finds a dead peer.
37. **Bun is unverified.** Bun serves through its own `node:http` (server.md rule 1), and maps the `ws` package to its own implementation. The declarations cannot tell whether Bun's versions of these behave as Node's do: the `upgrade` event, `handleUpgrade`, `writableLength`, `maxPayload`, keepalive, and an HTTP refusal written on an upgrade socket. M5-1 is a spike that answers each one on both runtimes, before anything is built on it. If Bun cannot upgrade through `node:http`, the operator chooses between a Bun listener in `platform/bun.ts` and a stream served on Node only.
38. **Tickets** (§4, server.md rule 11). `POST auth/websocket-ticket` takes `{ pathname }`.
    - It answers 400 unless `pathname` passes every check of §4 item 2: it is a string that starts with `{prefix}/`; it has no `?` or `#`; it has no empty, `.`, or `..` segment and no trailing slash; and it holds no `%2E`, `%2F`, or `%5C` in either case. It also answers 400 unless the path names a thread's stream route.
    - A ticket is 32 random bytes in base64url. The server keeps it in memory with the issuing key's hash, the thread id the path names, the exact `pathname`, and an expiry 60 seconds away.
    - A success answers 200 `{ "ticket", "expires_in": 60 }` with `Cache-Control: no-store` (§4 items 1 and 7).
    - A key holds at most 32 unused tickets, and a 33rd evicts the oldest, so memory is bounded by the number of keys.
    - Issuance does not check the thread. The upgrade does.
39. **The upgrade.** The stream route takes its caller from the ticket when the request is an upgrade that carries `ticket`. Otherwise it takes the caller from the `Authorization` header (§3.1 items 2 and 3, §4 item 3).
    - A ticket decides alone. The server deletes it first, so it serves one upgrade. Then it checks the expiry, checks that the request's pathname equals the stored one exactly, and resolves the key again. Any failure answers 401 (§4 items 4 to 8).
    - A ticket is never read as a bearer credential (§4 item 9).
    - Rule 3's thread and access steps follow.
    - A request that is not an upgrade answers 400 after them, so the stream route of a deleted thread answers 404 (§16 item 1, §10 item 7).
    - The query holds `depth` (default 0), `includeSilent` (on only for the string `true`), and `reasoning` (on unless it is absent, empty, `0`, or `false`). An invalid `depth` answers 400.
    - A process holds at most 1,024 connections (`--max-streams`). Past that, an upgrade answers 503.
40. **Snapshot, then register.** After the handshake, one read transaction reads the thread's status and the feed's last `seq`.
    - The connection's first frame is that status, as `thread_status` (§16.2 item 1, Execution state §4.4).
    - The connection's cursor is that `seq`.
    - Only then does the server register the connection with the thread.

    So no frame comes before the snapshot, and the connection receives exactly the durable changes committed after it (rule 45). If `deleting_at` is set at that read, the connection closes at once with 1000 (rule 31).
41. **Heartbeat.** The connection's reader answers the text frame `stream_ping` with the text frame `stream_pong` on the same connection (§16.3). It ignores every other client frame. It holds no handle and calls nothing in the supervisor, so a heartbeat cannot start or alter an execution (§16.3 item 3).
42. **Bounded output.** The server writes each frame straight to the socket, and reads `outboundBytes` before each write. Above 4 MiB it closes the connection with 1013. So a slow reader costs at most its buffer, and a connection either receives every frame its filters admit, in order, or is closed. Delivery is at most once, and the stream carries no history (§16.2 item 9). A client that reconnects resynchronizes from the snapshot and a read (Execution state §4.4).
43. **Closing.** The server closes a connection with these codes:
    - 1000 for a deletion (§10 item 4).
    - 1008 for a revoked key, at the next control poll (server.md rule 11, decision 1).
    - 1001 at shutdown (rule 35).
    - 1013 for a slow reader (rule 42), and for every connection when the tail falls behind the feed (rule 45).

    A failed connection never fails the code that produced its frame.

## 8. The stream: frames

44. **Two kinds of frame.** A durable frame reports a committed change:
    - `thread_status` for a change of run status;
    - `message_data` for a stored message's insert or update;
    - `message_data` for a queued message's admission or failed delivery.

    A live frame reports something that is not stored: `message_chunk`, `reasoning_chunk`, `event`, and the `message_data` of a message being generated. Durable frames reach every serving process through the feed. Live frames reach the connections of the process that produces them (section 14, question 4).
45. **The feed.** Triggers write one `feed` row in the transaction of each of these changes:
    - a message insert or update, with the message's `seq`;
    - a run status change, with the new state, reason, and since, because the frame must carry the status of that change (§16.2 item 2);
    - a queue insert of a message;
    - a queue entry's failed delivery, with its `message_id`;
    - a deletion mark.

    So every writer writes the feed, in commit order: any process, recovery, and a forced takeover included. A serving process reads the rows above its cursor every 50 ms while it holds a connection. Every process's control poll deletes rows older than 30 seconds. If the tail's next row was pruned, the tail closes every connection with 1013, so no connection silently skips a durable change. The feed costs one row per message write and per status change, which does not grow with the thread's length.
46. **`message_data` from the feed** is built when the tail reads its row, from the current row through rule 21's projection, so it carries the record a read would return at that time. A message deleted before the tail reads it sends nothing.

    A queued message's frame is a draft record: the entry's projected message with its `message_id`, `status: 'pending'`, and its admission time as `created_at` (§12 item 9, Messages §1, `specification:threads/messages:2d964c36`). A failed delivery sends the same record with `status: 'failed'`.
47. **Live frames come from a hub.** `execution/live.ts` defines a `LiveFrames` service with four members: `draft`, `chunk`, `end`, and `event`. Its default layer does nothing, so a CLI command pays nothing. `serve` provides the layer that hands each frame to the thread's connections.
    - The step's provider loop calls it from `applyChunk` in `execution/call.ts`.
    - `state.emit` and the tool lifecycle call it from their own modules.

    `thread-state.ts` gains only the wiring of `emit` to a new `execution/emit.ts`. `assemble.ts` does not change.
48. **A generating message.** The step picks the assistant message's id when the first content or reasoning delta arrives, and passes that id to `commitMessage` as the provisional id (`execution/messages.ts`).
    - That first delta sends a draft `message_data`: role `assistant`, status `pending`, empty content, and the message's depth, prompt, and parent.
    - Each delta then passes through the redactor and goes out as `message_chunk` or `reasoning_chunk` (§16.2 items 15 and 16).
    - When the response is stored, the feed sends the stored record.
    - When nothing is stored under that id, `end` sends the draft once more, with `status: 'failed'` and null content. That happens when the provider failed, the run aborted, or a create hook chose another id.

    So every draft that a connection saw ends with a record for its id (§16.2 items 10 and 11). The one exception is a stored record that is silent, sent to a connection that did not ask for silent messages.
49. **The online redactor** is server.md rule 15. One runs per message and channel, as a pure function in `execution/chunk-redactor.ts` of the run's live secret set and the text so far. It holds back the longest tail that begins a known value. It flushes that tail, redacted, at `end` or when the response is stored. Its state lives from the draft to its end, so it is bounded by the live drafts. Text is redacted once, where it is produced, and the same frame text goes to every connection.
50. **Events.**
    - `state.emit(type, data)` checks `type` as it does today. It also checks that `data` has JSON text. `undefined` becomes `null`, and anything else without JSON text throws `InvalidArguments` (Threads §5.2, `specification:threads:3568b54d`).
    - It redacts the type and every string in the data with the handle's secret set (`specification:threads:b1cf2198`). It stamps the time in milliseconds and gives the hub an `event` frame (Client API §16.1 item 7).
    - A handle at rest, such as an endpoint's, emits the same way.
    - The runtime's own events are `tool_call_started` with `{ id, name, progress }` and `tool_call_done` with `{ id, name, status }`. Each is sent where `tool-lifecycle.ts` calls the hook of that name, before the hook runs (Hooks §5.1 and §5.5, `specification:hooks:cf1fb96d`, `specification:hooks:eaca9825`). Their names are lowercase with underscores (`specification:threads:682ba8c5`).
51. **Filters, per connection and per frame.**
    - A `message_data`, `message_chunk`, or `reasoning_chunk` frame deeper than the connection's `depth` is not sent (§16.2 item 6).
    - A silent message's `message_data` goes only to connections that set `includeSilent` (§16.2 item 7).
    - `reasoning_chunk` goes only to connections that opted in (§16.2 item 5).
    - `thread_status` and `event` frames are never filtered (§16.2 item 8).

    Each frame is serialized once. Every frame is one JSON text frame with a string `type`, except `stream_pong` (§16.1 item 1).
52. **Order.** One message's frames arrive in order: its draft, its chunks in generation order, then its stored or failed record (§16.2 item 4). The draft and the chunks are written synchronously, before the message's insert commits. The stored record is written only after the tail reads that commit. Across messages, durable frames follow commit order and live frames follow production order. A durable frame can arrive up to one tail interval after a later message's draft. The spec asks for no order between messages.
53. **Reasoning stays as stored.** `reasoning_content` and `reasoning_details` are persisted with the assistant message (Messages §1.3). Both come from rule 21's projection, so they are identical in reads and in every `message_data`, whatever the opt-in (§16.2 items 13 and 14).

## 9. Untrusted callers

54. **What is adversarial.** Every byte a client sends: the path, the query, the headers, the body, and every WebSocket frame. Stored text that a client chose is also untrusted when the runtime writes it into a header, such as a file's MIME type (rule 22). In-process definitions stay trusted code that may have bugs (`user-code-at-the-edge.md`).
55. **The limits.**
    - The body cap and the deadline of server.md rules 5 and 20 apply to every Client API request. An accepted stream is not bound by the request deadline.
    - A client frame holds at most 4 KiB.
    - A page holds at most 1,000 entries.
    - A thread holds at most 100 tags, each at most 256 code points. More answers 400.
    - A key holds at most 32 unused tickets.
    - A process holds at most `--max-streams` connections, 1,024 by default.
    - A connection's output buffer holds at most 4 MiB.

    The spec asks for no rate limit, and Spindle sets none. An operator who needs one puts it in the reverse proxy that already terminates TLS (server.md rule 7).
56. **What a response never holds.** No body echoes a request value or a thrown error's text (server.md rule 12). An id in a path is looked up and never parsed, so a string that names no thread or message answers 404.

## 10. Statements carried into M5

57. **Disclosing a child's required hooks.** Spindle has no composition UI. A relationship is declared in code and enabled when a process loads the project (subagents.md section 17). `spindle validate` is where an operator checks a project before serving it. So it lists each relationship and handoff that composes an agent declaring `parentHooks`, and for each one the hook id, the reason, and the stage (Agents §6, `specification:agents:33001fe2`). DIVERGENCES "Parent hooks have no composition UI" changes to say so.

| Statement | What finishes it | Rule |
|---|---|---|
| `specification:threads/messages:79171656` | API reads and the stream leave out silent messages unless asked | 20, 51 |
| `specification:threads/messages:2d964c36` | A record is `pending` while its message is queued or generating | 46, 48 |
| `specification:threads/execution-state:ff3ed10f` | `thread_status` on every change, with no polling | 40, 45 |
| `specification:threads/execution-state:1a0354bc`, `specification:threads/execution-state:7029c151` | Codes pass through unmapped, and Spindle's clients print them raw | 16 |
| `specification:agents:33001fe2` | `spindle validate` discloses each required hook | 57 |
| `specification:providers:da82bb5b` | No Client API field carries request options | Question 5 |

## 11. Failure modes

| What goes wrong | What Spindle does |
|---|---|
| A body is not JSON, a field has the wrong type, or a count is not an integer | 400 with fixed text, and no echo |
| An owner key asks for another owner's thread | 403. Its listing never shows that thread |
| A ticket is replayed, expired, used on another path, or its key is revoked | 401, decided by the ticket alone, before the handshake |
| A client sends a 1 MB WebSocket frame | `ws` closes the connection with 1009 |
| A client stops reading | Its buffer passes 4 MiB and the connection closes with 1013. No run waits |
| A peer vanishes with no FIN | TCP keepalive finds it. Until then the 4 MiB cap and `--max-streams` bound it |
| A CLI command runs a thread that a server streams | Status and message frames arrive through the feed. Chunks and events do not (question 4) |
| The server stalls for more than 30 seconds | Its tail finds pruned rows and closes every connection with 1013. Clients resynchronize |
| A create hook renames a streamed assistant message | The draft ends `failed`, and the stored record arrives under the new id |
| A create hook renames a queued message | The hook's id is ignored with a warning, and `messageId` holds (rule 26) |
| A stored assistant message turns out silent | A connection without `includeSilent` keeps that message's draft. This is a known limit |
| A stop arrives while another process runs the thread | `stop_flow` is durable, and the holder aborts within one control poll |
| A stop arrives just as the run settles and a new one starts | `stop_flow` names the old flow, so the new run is not stopped |
| A child is created while its tree is being deleted | It commits before the mark and joins the set, or it is refused after it |
| Deletion fails part way | 500. The marks stay, the addressed thread stays addressable, and a repeat finishes the purge |
| A second serving process streams a deleted thread | It closes that connection at its next tail, possibly after the 200 |
| A run in another process is mid-tool when its thread is deleted | Its writes are refused, and its control poll cancels it within 250 ms. A side effect already started outside Spindle is not undone |
| A file's content is deleted mid-download | The response ends incomplete |
| A stored MIME type holds a newline or is malformed | Sent as `application/octet-stream` |
| A thread is terminated with a message still queued | That message's draft stays `pending`, since its entry is neither drained nor failed. This is a known limit |
| The wall clock jumps backwards | Message reads still order by `created_at` and then `seq`, and the listing still orders by `last_activity_at`, which only rises |

## 12. Readings of what the spec leaves open

- **`user_id` and the owner.** The Client API labels `user_id` "owner; null when the thread has none", while the Threads page's `userId` is the thread's user. Without the Users page, Spindle keeps both null. The owner is the creating key, used for access and not published (rules 8 and 9).
- **Children in listings.** The Client API has no parent filter, and Runtime §10 leaves listing policy to the runtime. Spindle lists children with `parent` set.
- **Pending records.** Messages §1 says a message is `pending` while queued or generating. Spindle stores a message once, when it is complete, as it does today (DIVERGENCES "Queued input is not a message until the drain stores it"). A pending record exists only on the stream, as a draft (rules 46 and 48). A read never returns one.
- **One id from admission to storage.** Client API §12 item 8 asks that `messageId` be the stored id, and Hooks §4.1 lets a create hook return another. Spindle keeps the admitted id (rule 26).
- **Message order.** Client API §11 orders by `created_at`. Message-invariants rule 5 orders a thread's history by `seq`, and `getMessages` follows it. The API orders by `created_at` and then `seq`. A backdated message reads differently through the two, and history and model requests keep `seq`.
- **Disclosure without a composition UI.** `spindle validate` is the surface that discloses required hooks (rule 57).
- **A ticket's thread.** Server.md rule 11 binds a ticket to "the thread its grant covered". Issuance checks only the path, so that thread is the one the path names, and the upgrade decides access (rule 38).
- **A directory under `fs/`** answers 404, as §14 item 5 allows.
- **A stream request that is not an upgrade** runs rule 3's steps first and answers 400 last, so a deleted thread answers 404 (§10 item 7, §16 item 1).
- **A client's duties.** `specification:threads/client-api:3514aab2` and `specification:threads/client-api:4f3c02b1` bind a client of the API, and Spindle ships none. Each pull request's audit decides whether they are `not-testable`.
- **A stop's message.** §15 item 5 allows one message recording a stop. Spindle records none, because the status frame and the reason `aborted_by_user` already say it.

## 13. Changes to earlier notes

The Client API text forces only the first change below. The others fill in details that M4 left to M5.

- **Server.md rule 2.** Before, a package catch-all kept every path that no runtime route matched. Now an endpoint path whose first segment is `messages`, `fs`, `stop`, `stream`, or `variables` is the runtime's, and a package route that begins with one is a definition issue (rule 2). Client API §2 item 2 reserves "every path beneath `messages/` and `fs/`" for the API.
- **Server.md rule 9.** The policy reads the key's scope (rule 10). Every M4 key stays `admin`.
- **Server.md rule 11.** A ticket's thread is the one its path names, and the upgrade checks access (rule 38). A revoked key's connections close with 1008.
- **Server.md rules 6 and 20.** The request deadline ends when an upgrade is accepted. An accepted stream lives until it closes (rule 43).
- **Server.md section 14, "Endpoint authentication statuses".** Settled: a denied caller gets 403 (rule 12).
- **Message-invariants rule 2.** A create hook still chooses the id of a model response or an injected message. A queued message keeps its admitted id (rule 26).
- **Message-invariants rule 5.** History and `getMessages` keep the `seq` order. Client API reads order by `created_at`, then `seq` (rule 20).
- **Thread-ownership M1-6 decision 9.** That decision is the operator's choice, so this note proposes the change and does not make it (question 3).

## 14. Decisions

### Questions for the operator

1. **The official client.** May M5's tests use `@standardagents/client`? Its npm metadata gives the license "SEE LICENSE IN LICENSE", as the proprietary provider packages do, so the clean-room rule covers it until someone reads that license. **Recommendation: no.** Every test speaks raw HTTP and WebSocket through Spindle's own helpers, and the plan does not depend on the client. Revisit if the license is MIT-compatible and a conformance suite ships with it.
2. **The default scope of a new key.** **Recommendation:** `spindle key add` makes an `owner` key, and `--admin` makes an administrative one. Every M4 key stays `admin`. That gives least privilege by default, and a scripted M4 deployment keeps its keys. The cost: a new key made by an M4 habit cannot see threads that the CLI created.
3. **Thread-ownership decision 9.** A terminated thread refuses outside updates, deletes, and key-value writes. Client API §3.2 item 6 asks that every route but send behave on a terminated thread as on an open one, and that includes `DELETE messages/{id}`. **Recommendation:** an outside message delete commits on a terminated thread, and updates and key-value writes stay refused. The Client API has no routes for those.
4. **Live frames across processes.** A thread that a CLI command runs, beside a server, streams its status and messages through the feed, but not its chunks or events. **Recommendation:** accept this for M5 and record it in DIVERGENCES. Tag the widening to M7. The fix is a "watched" table that a server writes for each streamed thread, plus coalesced chunk rows that a producer writes only while its thread is watched. Logging every delta instead would add a write, with `synchronous = FULL`, to every model response, watched or not.
5. **`specification:providers:da82bb5b`**, the request tier of `providerOptions`. Its reason says the Client API owes it "at the latest". The Client API has no request field for provider options, and Providers §2.1 calls that tier "runtime overrides", which reads as the runtime's own configuration. **Recommendation:** retag it to M7, with model configuration. Do not invent a send field.

### Decided by this note

Each one is a two-way door. Each line says why, what undoing it costs, and what would change it.

- **Durable frames come from a feed table that triggers write.** Every change from any writer is reported in commit order, by construction. The cost is one row per write. Undo: medium, since it is one table and its triggers. Revisit if the feed's write cost shows in the step benchmark.
- **A pending record exists only on the stream.** Storing a row while it generates would add a write per step, a recovery case for stale rows, and a history filter. Undo: high. Revisit if the spec says that reads return generating messages.
- **No cursor, and listing totals come from counters.** The spec pages by offset. The counters keep the first page independent of the number of threads. Undo: low. Revisit if a client pages deep into many threads.
- **A stop does not hold the tree and does not wait for the settlement.** A held tree would need a send to clear it, which the spec does not ask for. The status frame reports the settlement. Undo: low. Revisit if clients expect a stop to discard queued work.
- **A deleted child stays as an empty tombstone** while its parent lives, so the parent's history keeps its registry entry. Undo: low. Revisit if tombstones accumulate.
- **The limits of rule 55, the 50 ms tail, and the 30-second feed retention.** Undo: trivial, since each is a constant or a flag.
- **No CORS headers.** A browser client on another origin goes through a reverse proxy. Undo: low. Revisit if a browser client must call Spindle directly.
- **`Content-Security-Policy: sandbox` on every file response.** A stored file is untrusted content served from the API's origin. Undo: trivial.
