**Status.** Draft for milestone M4, written on 2026-12-05 from `main` at `0793e7eb`, Standard Agent Specification 0.2.0 (`f462a67`), `@standardagents/spec` 0.45.13, and `effect` 4.1.5 as installed. It settles the M4 items of `docs/plans/milestones.md`, the half of design question 5 that `docs/design/user-code-at-the-edge.md` left to M4, and follow-up items 9 and 10. Section 13 lists what the operator owes. `docs/plans/m4-server.md` is the build plan.

# A server

M4 makes Spindle a process that runs for weeks. `spindle serve` opens one database, serves HTTP, fires scheduled effects, and runs the work of every thread in that database, beside any CLI command that opens the same file. Four features arrive with it: package thread endpoints, scheduled effects, `ThreadState.decide()`, and the scoped-variable bootstrap routes. Thread environment values become ciphertext at rest.

Two rules frame every section. A caller across the network is untrusted, and gets only what the runtime chose to send (`user-code-at-the-edge.md`, "Trust boundary"). Code in the process is trusted, and a thread endpoint handler is such code. It gets the `ThreadState` that code at rest gets today (Threads §1.2, `specification:threads:a6a82eec`), and its `Response` is the package's to define (Endpoints §6 item 3).

## 1. Data model

Each fact has one home. Everything else is derived when it is read.

- `thread_env.value` holds sealed text only (section 8). No column is added.
- `keyring`, one row: the id of the key that sealed this database's values.
- `effects`: `id` (a UUID), `thread_id`, `name` as the caller wrote it, `args` (JSON text), `scheduled_at` and `created_at` in epoch microseconds (Threads §4.2), and `flow_id`, null until a run claims the effect. An index on `scheduled_at` where `flow_id` is null serves the poll. An index on `thread_id` serves the thread's own reads.
- `env_requests`: `id` (a UUID), `parent_id`, `relationship`, `payload` (the create's checked input), and `created_at`. At most one row per parent and relationship.
- `api_keys`: `name` (unique), `hash` (SHA-256 of the key, unique), `created_at`, and `revoked_at`. This table exists if the operator takes option A of decision 1.

Derived, never stored: whether an effect is due, a request's missing names (rule 38), and a caller's thread access (rule 8).

## 2. Server shape

1. **One process, one database, one supervisor.** `spindle serve --db <file> [dir]` builds the layers a command builds today in `cli/shared.ts` (`Stores` over `SqliteLive`, `Registry`, and `ThreadSupervisor.layer`). It adds the configuration snapshot (section 7) and the key (section 8), and serves an HTTP app. The platform module gains one member, `HttpServerLive(options)`. In `platform/node.ts` it is `NodeHttpServer.layer(() => createServer(), { port, host })`, and in `platform/bun.ts` it is `BunHttpServer.layer({ port, hostname })`. Core code sees only `HttpServer` from `effect/http/HttpServer`. `HttpServerRequest.toWeb` and `HttpServerResponse.fromWeb` convert at the edge, so a handler gets the Web `Request` and returns the Web `Response` that the package's `ThreadEndpointHandler` names.
2. **Routes.** `{prefix}` is empty by default. The thread endpoint prefix is `{prefix}/threads`, so a package endpoint mounts at `{prefix}/threads/{threadId}/{endpoint_path}` (Endpoints §2). Client API §2 item 2 mounts endpoints at the same place (`specification:threads/client-api:d9e56a97`). The runtime owns `GET` and `POST {prefix}/threads/{threadId}/variables/{requestId}` (Runtime §7.5) and, from M5, the Client API routes. Every other path answers 404 with the error body.
3. **One order for a thread request.** One function answers each request in this order and stops at the first refusal. (a) The path names no thread id: 400. (b) No route matches the method and the endpoint path: 404 (`specification:threads/endpoints:da04df66`, `distribution:packaging:d00eb5d2`). (c) Resolve the caller (rule 7). An `authenticated` route with no caller: 401. (d) The thread does not exist: 404. (e) An `authenticated` route whose caller has no thread access: 403. (f) Invoke. The route is matched before the caller is checked, because the access level belongs to the endpoint (Endpoints §4). Each refusal carries `{ "error": { "code", "message" } }` with fixed text (`specification:threads/endpoints:a9652b83`, `specification:threads/endpoints:0e60eb84`).
4. **Spindle matches endpoint paths itself**, with one function built from the three rules of Endpoints §2. A static segment beats a dynamic one, and a dynamic segment beats a catch-all. `[name]` takes exactly one segment, and `[*]` takes zero or more. A request path is split on `/`, and each segment is percent-decoded once. A path with a `.` or `..` segment, a segment that does not decode, or an empty segment other than one trailing slash is malformed: 400. `index.ts` maps to the trailing-slash path `{prefix}/threads/{id}/`, which leaves `{prefix}/threads/{id}` to the Client API's thread read in M5.
5. **Bodies are capped** at 16 MiB by default through `HttpIncomingMessage.MaxBodySize`. A larger body answers 413 before any handler runs.
6. **The server binds to loopback by default.** `--host` defaults to `127.0.0.1`. Spindle serves plain HTTP. TLS belongs to a reverse proxy, and an operator who binds another interface without one chooses to send bearer keys in the clear.

## 3. Authentication and access

7. **One function resolves the caller**, from the `Authorization` header alone. `Bearer {key}`, whose SHA-256 names a row of `api_keys` with `revoked_at` null, gives that key's `ThreadUser`: `{ id: "key:" + name, username: name, role: "api" }`. Everything else gives `null`: no header, another scheme, an unknown key, or a revoked one. A credential in the URL is never read (`specification:threads/client-api:8e022256`). So an invalid credential on a `public` endpoint is treated as anonymous and is not refused (`specification:threads/endpoints:51c47124`).
8. **Thread access** is `caller !== null && policy(caller, thread)`. Until the Users page leaves Draft, every thread's `userId` is null, so the policy grants every active key every thread (decision 2). `auth.threadAccess` is this value. An `authenticated` endpoint runs only when it is true, so its `caller` is non-null and its `threadAccess` is true by construction (`specification:threads/endpoints:261291fb`, `specification:threads/endpoints:a89e68dd`, `specification:threads/endpoints:8f757f62`).
9. **Keys come from the CLI.** `spindle key add <name> --db <file>` prints a fresh 256-bit key once and stores its hash. `spindle key revoke <name>` sets `revoked_at`. The server reads the table on each request, so a revocation applies to the next request without a restart. A key has 256 bits of entropy, so a plain SHA-256 suffices, and a lookup by hash needs no constant-time comparison.
10. **M5 inherits this resolver.** The Client API's bearer rule (`specification:threads/client-api:a7366fa9`) is rule 7. A stream ticket (Client API §4) is 32 random bytes that the server keeps in memory with its caller, its `pathname`, and an expiry at most 60 seconds away. An upgrade deletes the ticket before it checks anything else, so a ticket serves at most one upgrade (`specification:threads/client-api:e9f2105f`). Rule 7 never reads a ticket (`specification:threads/client-api:c86417e2`).

## 4. What leaves the server

11. **The runtime writes a body only for the routes it owns.** It builds that body from fixed text, ids, route names, variable names, and stored records passed through rule 12. No body echoes a request value, a thrown error's text, or an environment value. A thread endpoint's `Response` passes through unchanged (decision 3). The spec gives it to the package (Endpoints §6 item 3), the handler has the access a tool has, and rewriting arbitrary or streamed bytes would change what the package defined.
12. **One projection for records.** M5's message reads and `message_data` frames are one function of the stored row and of the thread's secret set when it is read. That set is the classified rows of `thread_env` (secrets.md §1.4 rule 17) and the values the registry declares, read from the snapshot. Canonical rows keep their bytes (secrets.md §3.5 rule 5). The projection redacts every text field that the final check redacts (secrets.md §3.2), so a read and a frame for one message are equal (`specification:threads/client-api:d5f22ead`). A `message_chunk` or `reasoning_chunk` frame carries only text that the projection of the finished record also carries, in the same order. The stream holds back any tail that could still begin a known secret, and flushes it at the end. M4 builds no stream. This rule is what M5 builds.
13. **Server logs** follow the rule for hook warnings (`user-code-at-the-edge.md`, H68): route, thread id, status, and a fixed reason. They hold no request body, header, or thrown text.

## 5. Thread endpoints

14. **An endpoint is a file under `agents/api/`** or an entry of a package's `threadEndpoints`. The spec names no directory, and `agents/api/` is the one its example uses (Examples §9). A packed key looks like `status.get` (Packaging, "Packed Thread Endpoints"). The default export must pass `isThreadEndpoint`, and any other export is a definition issue. The method is the last filename segment before `.ts` when it is `get`, `post`, `put`, `patch`, or `delete` in any case, and GET otherwise (`specification:threads/endpoints:565fde58`). The access level is `getEndpointAccess` of the export, and `authenticated` when none is declared. Two endpoints with one method and one path are a definition issue, as two definitions with one name are.
15. **A handler runs at rest.** It gets the at-rest `ThreadState` that code at rest gets today, with `execution` null (`specification:threads:09150a13`) and an external origin. Its handle lives as thread-ownership M1-6 decision 6 says: it expires when the handler's promise settles, at the deadline, or when the client disconnects. Its writes are the external writes of the thread-ownership matrix, so the fences that guard a running thread apply to them. Its `queueMessage` is an external admission, which starts an idle thread (Runtime §2). Its `invokeTool` is M2a's direct run. `getValue` and `setValue` use the store that every tool and hook uses (`infrastructure:runtime:70e01371`, `specification:threads:b680018e`).
16. **What a handler returns.** A `Response` is sent as returned (`specification:threads/endpoints:06a36156`). A throw, or a value that is not a `Response`, answers 500 `endpoint_failed`. A handler that has not settled by its deadline answers 504 `endpoint_timeout`, and its late return is discarded. The deadline is 30 seconds by default, set with `--endpoint-timeout`. A body stream that uses `state` after its handler returned gets `HandleExpired`.

## 6. Ownership in a process that runs for weeks

17. **The rules of `thread-ownership.md` stand.** The server is one holder. The process probe alone decides loss, never time. `spindle recover --force`, run from any terminal, still releases a frozen holder. That includes a thread whose tool hangs inside the server, because the server's control poll already cancels a local run whose claim another process settled (`controlPoll`, "displace").
18. **The server watches every tree.** A CLI supervisor's takeover reads the obligations of the trees it opened (thread-ownership M3b decision 6). The server's takeover reads every start obligation and every due effect in its database. So work that an endpoint admitted, that a command left when it exited, or that a dead holder left starts with no next command. Both reads use indexes over pending work, so a poll costs in proportion to pending work, never to the length of a thread or the number of threads.
19. **No in-memory state grows with the threads the process has served.** A per-thread entry of the supervisor, such as its root cache and its tree settings, exists only while that thread has a live run or claim. The declaration memo is keyed by the snapshot and the registry, so its size is bounded by the registry.
20. **Shutdown is an orderly exit.** On SIGTERM the server stops accepting connections and lets in-flight requests finish within the server's graceful timeout. Then it applies the orderly exit of thread-ownership M1-6 decision 5 to every live run and drops its holder row. Scheduled effects stay in their table.

## 7. Configuration, read once (follow-up items 9 and 10)

21. **A process reads its configuration once.** At startup, outside any transaction, Spindle reads into an immutable snapshot provider every name that a definition in its registry can name, and its own `SPINDLE_` settings. Those names are variables, the names of env defaults, the env sources of provider config slots, and relationships' `scopedEnv` names. Every derivation of the runtime reads the snapshot: declarations, classification, transfers, and provider configuration. Inside a transaction, a read of a name outside the snapshot is a defect, so a name the enumeration missed fails a test instead of reading as absent. User code's `env` and `instanceEnv` read a name outside the snapshot from the live provider. User code never runs inside a transaction.
22. **What follows.** No transaction waits on configuration, so item 10 holds by construction. The declaration memo is keyed by a snapshot that never changes in place, so an entry stands for the values it was derived from, and item 9 holds by construction. `DeclarationsPending`, its retry budget (`RETRIES` and `exhausted` in `call-context.ts`), and the branch of `derivedNow` that would wait become dead code, and M4-1 deletes them. A change of configuration takes effect at the next start. Queued and scheduled work survives the restart in SQLite.
23. **`SPINDLE_` names belong to the runtime.** `env` and `instanceEnv` never return them, so the encryption key cannot reach user code through the instance environment.

## 8. Encryption at rest

24. **Every value in `thread_env` is sealed**, whatever its type and whether or not a parent transferred it (Threads §2.3, `specification:threads:274ed7a7`; Tools §3, `specification:tools:462ec47b`; Runtime §7.4, `infrastructure:runtime:021cec7c`). The seal is AES-256-GCM with a fresh 96-bit nonce. Its associated data is the thread id and the name, so a sealed value opens only in the row it was written to. The stored text is `v1.` followed by the base64 of nonce, ciphertext, and tag.
25. **One codec.** The store's row codec is the only code that seals or opens. Every write seals in JavaScript before its SQL runs, and every read opens in the row decoder, `toThreadEnv`. No SQL compares, copies, or derives `value`. So the `setEnv` walk seals one value for each descendant it reaches, and a transfer seals one value for each child row.
26. **Sealing is synchronous**, because classification reads rows inside transactions that may not yield (`unyielding` in `store/database.ts`). The platform module exports `seal` and `open` over the AES-GCM of `node:crypto`, which Node and Bun both provide. Web Crypto is asynchronous, so Spindle does not use it here.
27. **The key lives outside the database** (decision 4). It is `SPINDLE_ENCRYPTION_KEY`, the base64 of 32 bytes, read through the snapshot at startup. `keyring` stores the key's id, the first 16 bytes of HMAC-SHA256 of the key over a fixed label. The first open with a key writes the id. A later open with another key refuses to open, and its message names neither key. A command that can run user code (`run`, `send`, `chat`, and `serve`) refuses to open a file database without a key, so a missing key fails before any run. Any other read of a sealed row without the key fails with a typed error and writes nothing. A `:memory:` database gets a random key per process, since nothing outlives it. A row without the `v1.` envelope is never read as text. It fails with a typed error. No migration seals old rows, because no user database holds any (operator, 2026-12-04).
28. **What it protects.** A copy of the database file, or a backup of it, discloses no environment value without the key. Encryption does not protect against a reader of the running process or of the key's source. Losing the key loses every environment value, and Spindle cannot recover them. Key rotation is not in M4.

## 9. Scheduled effects

29. **An effect row lives from `scheduleEffect` to the end of its run.** `scheduleEffect(name, args, delay = 0)` resolves `name` among the effects visible to the caller, qualified packed names included (Effects §2.1, `specification:effects:dcb27a3b`). It checks `args` as `queueTool` checks its arguments, a plain JSON object that holds no known secret (thread-ownership M1-6 decision 10), and checks them against the effect's schema. It inserts the row, fenced on the caller's origin, with `scheduled_at` set to now plus `delay`, and returns the id. The row keeps `args` as given until the run (`specification:effects:90890926`), and the run parses them with the schema then. A name that resolves to no effect is refused at the call, and that includes a handler's name (Handlers §2, `specification:handlers:54c3a9d8`, `specification:handlers:16efc360`). No definition declares a schedule, so the call is the first moment the reference exists (the plan proposes a divergence).
30. **A due effect is a start obligation, and a direct run discharges it.** An effect is due when `scheduled_at` is at or before now and `flow_id` is null. Every control poll claims each thread at rest that has a due effect, in the trees it watches (rule 18), with M2a's direct claim, and the claim's transaction writes its flow into the `flow_id` of that thread's earliest due effect. The run calls the handler with a fresh direct-run handle, as a direct tool, bounded by `--tool-timeout`, and settles `idle` with the reason `effect`. That settlement deletes the row. A running thread is not claimed, and its due effects wait until it comes to rest. So an alarm on an idle thread starts an execution, and one on a running thread waits (Runtime §2, `infrastructure:runtime:670aa282`, `infrastructure:runtime:cca93b6d`). Scheduling returns before the effect runs (`specification:effects:34bb2d17`). No effect delays a model step of a run already under way (`specification:effects:65e76fed`). A direct run takes no part in a session (subagents rule 1), so an effect leaves the session, the registry status, and `session_due` as they were.
31. **At least once.** A handler that throws or times out gets a warning with fixed text that names the effect, and its row is deleted. It is not retried. A run lost with its process leaves its row with its `flow_id`, and the recovery that settles the lost run clears it, so the effect is due again and runs again. That is why the spec asks handlers to be idempotent (`specification:effects:b0cdd3c5`).
32. **Inspection and cancellation** (`specification:effects:d9d74d81`). `getScheduledEffects(name?)` returns the thread's rows whose `flow_id` is null, by `scheduled_at` and then `created_at`, and an empty array when there are none (`specification:threads:a22d57c1`). `removeScheduledEffect(id)` deletes such a row of this thread and returns whether it deleted one, so it returns `false` once the run has started. A terminate deletes the effects of every thread it reaches, in its own transaction.
33. **Without a server,** a CLI command fires the due effects of the trees it opened while it runs. A command does not wait for an effect that is not yet due. The effect fires when a process that watches its tree runs at or after its time. Effects §3 allows this: execution "may occur after the invoking conversation has completed".

## 10. Decisions

34. **`decide(options)` is a call, not a turn.** It resolves the `ProviderFactoryConfig` of `options.provider` with the function that resolves a model's provider in `providers/config.ts`, so thread-scoped credentials and destination overrides follow the Providers page (`specification:threads/decisions:25faa539`). It refuses an instance that does not declare `kind: 'decision'` or has no `decide` (`specification:threads/decisions:3ed91480`). It redacts the string leaves of `context`, `instructions`, `options`, `levels`, and `criteria` with the handle's secret set, which is the final check's rule for every request to a model (secrets.md §3), and keeps their JSON structure (`specification:threads/decisions:1d4a469a`, `specification:threads/decisions:826e27a3`, `specification:threads/decisions:d6a8fa2c`, `specification:threads/decisions:b696acd6`). It joins `signal` to the handle's deadline and abort. It returns the provider's result as returned, with no rounding, renormalizing, or threshold (`specification:threads/decisions:13a1205f`). A provider error's text is redacted as every provider error is (secrets.md §6.2 item 1).
35. **By construction it touches nothing else.** `decide` holds no store service and no history, so it cannot read or write a message, run a tool, or start a turn (`specification:threads/decisions:9e8b1434`, `specification:threads/decisions:1932833d`, `specification:threads/decisions:261d6711`, `specification:threads/decisions:fb332b10`). Every handle has it, a flow's and one at rest (`specification:threads/decisions:19102d02`, `infrastructure:runtime:e4001a8f`).
36. **Spindle ships no decision provider in M4** (decision 5). Three statements bind provider code that Spindle does not ship: `specification:threads/decisions:101d5668`, the provider half of `specification:threads/decisions:c9e5fbf1`, and `specification:threads/decisions:7957b9cc`.

## 11. Scoped-variable bootstrap

37. **A create that misses scoped names leaves a request.** Today a create returns `subagent_env_required` and writes nothing (subagents rule 46). From M4 it still creates no child, and it writes an `env_requests` row, fenced on the parent's origin as the create is. That row replaces any open request of the same parent and relationship. Its `error_data` becomes `{ missing, requestId }` (Subagents §5.2, `specification:subagents:c300b4f1`; Runtime §7.5, `infrastructure:runtime:875c2e22`). The payload is the create's input after every check that the create runs before its commit, so the row holds nothing the child's own rows would not hold.
38. **GET** requires an authenticated caller with access to the parent. It returns `{ required, missing }`. `required` is the relationship's `scopedEnv` names from the payload, and `missing` is the names among them that do not resolve on the parent now, computed for each request. It returns no value. A request id unknown on that parent answers 404.
39. **POST** takes `{ "values": { [name]: string } }`. A name outside `required`, a value that is not a string, or a missing name left out answers 400 and stores nothing. Otherwise one transaction does three things. It stores each value on the parent as `setEnv(name, value)` with an external origin, which seals it, marks it secret by default, and propagates it as Threads §2.3 says. It admits the payload as a queued `subagent_create` call on the side that owns the relationship. And it deletes the request (`infrastructure:runtime:100eb1d6`, `infrastructure:runtime:c36ba9d1`, `specification:subagents:1c066041`). It answers 202 `{ "queued": true }`. The queue starts an idle parent at once (Runtime §2), the call runs the original create, and the parent's model sees the call and its result, as it does for any queued tool. A blocking relationship waits as the original call would have. A second POST for the same request finds no row and answers 404. The values go to the parent, not only to the child, because a transfer resolves on the parent (subagents rule 46), so a later create of the same relationship needs no second request.
40. **A request ends** when its POST admits, when a later refusal of the same relationship replaces it, or when its parent is terminated. It has no timer.

## 12. Statements carried into M4

| Statement | What finishes it | Rule |
|---|---|---|
| `infrastructure:runtime:70e01371`, `specification:threads:b680018e` | Endpoints read and write the store that tools and hooks use | 15 |
| `specification:handlers:54c3a9d8`, `specification:handlers:16efc360` | `scheduleEffect` resolves effects only | 29 |
| `infrastructure:runtime:cca93b6d` | A due effect waits for a running thread and starts an idle one | 30 |
| `specification:threads:09150a13` | An endpoint's `execution` is null | 15 |
| `specification:threads:a22d57c1` | `getScheduledEffects` returns `[]`. The missing-skills half stays with M7 | 32 |
| `specification:threads:a6a82eec` | Endpoints get the at-rest `ThreadState`. `docs/plans/milestones.md` lists seven partial statements, and this is the eighth | 15 |
| The five bootstrap statements | Requests, GET, and POST | 37 to 39 |

## 13. Failure modes

| What goes wrong | What Spindle does |
|---|---|
| A request has no key, a bad key, or a revoked one | `authenticated` routes answer 401. `public` routes run with `caller` null |
| A path holds `..`, an encoded `/`, or an empty segment | 400 before routing (rule 4) |
| A body is larger than the cap | 413 before any handler runs |
| A handler throws, returns something other than a `Response`, or never settles | 500 or 504 with fixed text. The handle expires, and a late return is discarded |
| A client disconnects mid-request | The handle expires and `req.signal` aborts. The handler's promise may run on, and its writes are refused |
| An endpoint writes while a flow runs the thread | An external write, under the fences of the ownership matrix. A terminated thread refuses all but explicit injection (thread-ownership M1-6 decision 9) |
| A tool or effect hangs inside the server | Its thread stays running. Other threads proceed. `spindle recover --force` releases it, and the poll displaces the local run |
| The server dies during an effect | Recovery settles the run `execution_lost` and clears the effect's `flow_id`, so it runs again |
| A thread never comes to rest | Its due effects wait. This is a known limit |
| The wall clock jumps | Effects fire early or late. Loss detection does not read the wall clock |
| The key is missing, wrong, or lost | Missing or wrong: the command refuses to open. Lost: environment values are unrecoverable, and the note says so |
| A provider is slow or changes a value | It is read at startup only, so startup waits and no transaction does. A change is seen at the next start |
| Two POSTs race on one request | The first deletes the row in its transaction. The second answers 404 |
| A process runs for weeks | Per-thread memory is released when the thread's work ends (rule 19). The poll's cost follows pending work (rule 18) |
| A bearer key crosses a non-loopback interface without TLS | The default bind is loopback. Binding elsewhere is the operator's choice |

## 14. What the spec leaves unclear

- Whether an effect runs beside a running flow (Threads §4: effects "Run independently of the conversation flow") or waits for it (Runtime §2: "If a thread is already executing, new work is queued"). Rule 30 makes it wait.
- What `state.execution` is in an effect. Threads §1.3 lists tools, hooks, and endpoints, and not effects.
- How a runtime can refuse an effect schedule "at definition time" (`specification:handlers:54c3a9d8`), when no definition declares one.
- Where endpoint files live. Only Examples §9 names `agents/api/`.
- What a `Controller` means among a package's `threadEndpoints`. The package's type allows one, and the pages define only `defineThreadEndpoint`.
- Where a bootstrap POST stores its values, the shapes of both bodies, and when a request expires. Client API §2 also does not reserve `variables`, although Runtime §7.5 puts the bootstrap routes there.
- Endpoints §2 writes `{runtime_prefix}/{threadId}`, and Client API §2 writes `{runtime_prefix}/threads/{threadId}/`. The two agree only if the endpoint prefix includes `/threads`.
- Which status rejects a failed authentication on an endpoint. The Endpoints page names none, so Spindle borrows the Client API's 401 and 403.
- How a runtime that ships no decision provider conforms to the statements that bind providers.

## 15. Decisions

### For the operator

1. **How a caller authenticates.**
   - A. Bearer keys whose hashes live in the database, managed with `spindle key add` and `spindle key revoke`. Revocation needs no restart.
   - B. Keys in configuration, such as `SPINDLE_API_KEYS`. Revocation needs a restart.
   - C. A trusted header from a reverse proxy. The proxy authenticates, and Spindle trusts the header.
   - **Recommendation: A.** It matches the Client API's bearer rule, which M5 must meet, and a server that runs for weeks needs revocation without a restart. Undo cost: low. The resolver is one function, and A adds one table and two commands.
2. **The thread access policy.**
   - A. Every active key may reach every thread until the Users page gives threads owners.
   - B. A key names the root threads whose trees it may reach.
   - **Recommendation: A.** Threads have no owner yet, so B would invent an ownership model the Users page may contradict. Undo cost: low. B adds one column and one clause to the policy.
3. **What an external caller may see.**
   - A. A package endpoint's `Response` passes through unchanged. Runtime-written bodies, M5's reads, and M5's stream frames go through the projection of rule 12.
   - B. A, and the runtime also redacts text bodies that package endpoints return.
   - C. Runtime reads return stored bytes as they are, with no projection.
   - **Recommendation: A.** B rewrites what the spec gives the package and cannot handle streamed or binary bodies. C sends a model's echo of a secret to any key holder. Undo cost: medium once M5 builds the projection, and low before.
4. **Where the encryption key comes from.**
   - A. `SPINDLE_ENCRYPTION_KEY`, read through the configuration provider.
   - B. A key file named by `SPINDLE_ENCRYPTION_KEY_FILE`, which suits systemd credentials and container secrets.
   - C. A key file that Spindle generates in the user's configuration folder on first use. This needs no setup but leaves the key on the same disk.
   - D. The operating system's keychain, which needs platform code on every target.
   - **Recommendation: A, with B if the operator deploys with secret files.** A is one configuration read and works with any provider an embedder supplies. Undo cost: low to add a source. Replacing the key itself is rotation, which M4 does not build.
5. **A decision provider.**
   - A. Ship none in M4. The three provider-only statements of rule 36 become not testable.
   - B. Ship one over `openaiCompatible`, in M7 with models.
   - **Recommendation: A.** The runtime's own statements need no provider of Spindle's, and a faithful decision provider needs log probabilities that not every compatible endpoint returns. Undo cost: low.

### Decided by this note

Each of these is a two-way door. The line says why, what undoing it costs, and what would change it.

- **The configuration snapshot is M4-1** (rules 21 to 23). A wait in a transaction blocks every thread on the one connection of a server, and a memo keyed by a live provider would serve stale declarations for weeks. Undo: medium, because it restores the retry code. Revisit if an embedder needs configuration to change without a restart. A reload that swaps the snapshot would serve that need.
- **Effects run as direct runs between runs** (rule 30). It holds the one-flow rule and Runtime §2 by construction, and reuses M2a. Undo: medium. Revisit if the spec says effects run beside a flow.
- **Spindle matches endpoint paths itself, from `agents/api/`** (rules 4 and 14). The precedence and catch-all rules then come from the spec, not from the router library. Undo: low. Revisit if the spec names a directory.
- **The bootstrap stores values on the parent and queues the create** (rule 39). This reuses the transfer rule and queued tools, and keeps a blocking create's wait. Undo: low. Revisit if the spec says where the values go.
- **Sealing is synchronous, through the platform module, and bound to the row** (rules 24 to 26). Undo: low before version 1, and high after it, because the format is then on disk.
- **`decide` redacts its request** (rule 34). It is a request to a model, and operator decisions 2 and 4 cover every such request. Undo: trivial.
- **The server binds to loopback, caps bodies at 16 MiB, and gives a handler 30 seconds** (rules 5, 6, and 16). Undo: trivial, since each is a flag.
