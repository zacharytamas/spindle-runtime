# Subagents

A child is a durable thread with its own flow, session, and file tree. The parent records the relationship and receives child updates through its queue. See [thread ownership](thread-ownership.md) for admission, recovery, and cancellation.

## 1. Data shape

Each fact has one home. Everything else is derived from it at read time.

**The child's `threads` row.** A child is an ordinary thread. Migration `0013` adds these columns to `threads`:

- `parent_id` (from migration `0001`) is the only record of the parent link. An index on it serves every registry read.
- `creation_arguments` is a JSON object or null, written once at create and never updated. It holds the validated `subagent_create.arguments`. `threads.arguments` holds the arguments of the latest invocation, which a handoff replaces. Section 6 specifies which object `ThreadState.arguments` returns.
- `session_id` is a UUID or null, set when a session opens and cleared when it closes (section 2).
- `session_due` is `a`, `b`, or null: the human-backed side whose turn is next while the session is open and no run is live, or null when control passes to no human.
- `session_seq` is the message sequence at which the open session began, so a close can locate messages from its own session (rule 5).
- `session_flow` is the flow ID of the run that last took part in the open session (rule 1), written in the transaction where that run first takes an entry or a turn. Recovery reads it to tell whether a lost run took part.
- `initialized_at` is set when `after_thread_created` has run, and `start_failed_at` is set when a run claimed for a start obligation failed before taking an entry ([thread ownership](thread-ownership.md), parent-and-child decision 7).

**The registry (`subagents` table).** One row per child, keyed by `reference` (the child's thread ID and a foreign key to `threads`). Its other columns hold only facts no other row holds: `side` (`a` or `b`, the owning side), `relationship`, `agent` (the implementing agent's qualified name), `title`, `description`, `blocking`, `thread_name`, `spawn_group_id`, `parent_communication`, and `status_text`. It omits `parent_id`, `created_at`, and `initial_arguments` because the child's `threads` row holds them.

**Queue entries.** `queue.wake` marks a durable obligation to start a thread, and taking the entry discharges it ([thread ownership](thread-ownership.md), parent-and-child decision 6). Because the obligation lives on the entry rather than the thread, it exists only while its work is pending.

**Blocking waits (`subagent_waits` table).** One row per waiting invocation: `wait_id` (UUID), `child` (reference), `origin` (parent flow ID plus stored call message sequence when the lifecycle call has one, as for model calls and drained `queueTool` calls), `entry_seq` (the admitted child queue entry), `session_id` (null until the child takes that entry, section 7), `outcome`, `result`, `attachments` (null until session close), and `waiters` (migration `0016`, JSON list of flow IDs in the waiting call's chain). A wait's waiters in rule C34 are `origin_flow` plus `waiters`.

**Messages.** `messages.subagent_id` is nullable. The other eight `subagent_*` fields of `Message` project from the registry row it names, and are null when it is null.

**Derived at read time.**

- A registry entry's `parent` comes from `parent_id`, `createdAt` from `created_at`, and `initialArguments` from `creation_arguments`.
- A registry entry's **lifecycle** derives from the child's row in this order: `terminated_at` set gives `terminated`; `session_id` set, `session_due` naming a human-backed side, and `run_state` not `running` gives `awaiting_human`; `run_state` `failed` gives `failed`; `run_state` `running` gives `running`; anything else gives `idle`. Because lifecycle reads session state rather than the last run's reason, a direct tool on a parked child leaves it `awaiting_human` whether the tool succeeds or fails, while any failure closing a session clears `session_id` so `failed` still shows.
- A registry entry's **`status`** is the lifecycle when it is `terminated`, `failed`, or `awaiting_human`, so a label never hides a state needing attention. Otherwise it is `status_text` when set, or the lifecycle when unset. Rule 2 clears `status_text` when a new session opens. `stopSession({ status: 'waiting for clarification' })` therefore reads back as that label (Threads section 9.3), and failures always read `failed` (operator decision 4, section 15).
- `SubagentRegistryEntry` maps these fields, and Spindle adds `statusText` (always the raw `status_text`). Scheduling and every rule in this note read the lifecycle, never `status`.

**Why `reference` is the child thread ID.** `@standardagents/spec` documents `reference` as "Child thread UUID used as stable reference address".

## 2. Sessions

A session is the span of turns from the first message a thread takes while it has no open session until the settlement that closes it. Turns count in `threads.session_turns`, and session state is durable so the registry, blocking waits, and parent delivery all read the same truth.

1. **Disposition.** A run takes part in a session when it takes a queue entry or takes a turn; a direct tool or an at-rest hook does neither. One function computes the single disposition of every participating settlement. The transaction where a run first takes part writes its flow ID to `session_flow`. Settlement **closes** the session when a session-terminal action occurred (`sessionStop`, `sessionFail`, `state.stopSession()`, or `maxSessionTurns`), or when the run ended with `step_error`, `fatal_error`, or `execution_lost` (the same set that resets `session_turns` in [sides and turns rule 12](sides-and-turns.md)). Every other participating settlement **pauses** the session. A non-participating run never pauses a session and closes one only via a session-terminal action, so `state.stopSession()` from a direct tool on a parked child closes the session while a crash or load failure of that direct run leaves the session open with its waits holding. Counter resets, `session_id`, `session_due`, registry status, waits, and delivery all read this disposition rather than raw reasons.
2. **Open.** Delivering a queue entry to a thread with `session_id` null sets `session_id` to a fresh UUID, sets `session_seq` to the next message sequence, and clears `status_text`. Taking an entry or starting a turn always clears `session_due` because the due side has now acted, so an answered approval reads `running` instead of `awaiting_human`.
3. **Pause.** A pausing settlement sets `session_due` to the human-backed side whose turn is next, or null when no human is next. A run that took an entry prompting a human side writes that human side even if no automated turn ran, so a child with human side A reads `awaiting_human` after its first entry. Handoffs to a human side write that side regardless of reason (`stop_on_response`, `stop_tool`, `forced_human_turn`, `awaiting_human`). A handler turn that succeeds and replies opposite a human side writes that human side; a throwing handler settles `handler_error` and does not mark the human due. A direct tool or at-rest hook takes no turn and leaves `session_due` unchanged.
4. **Close.** A closing settlement clears `session_id` and `session_due`, answers waits bound to that session (section 7), and writes delivery to the parent (section 8) in one transaction.
5. **Outcome and result.** A close has one of three outcomes: `session_stop` and `state_stop_session` **succeed**; `session_fail`, `step_error`, `fatal_error`, and `execution_lost` **fail**; `max_session_turns` **reaches the limit**, which is neither because no declared result was returned (operator decision 5). The result of `session_stop` and `session_fail` is the bound tool's `messageProperty` argument plus its `attachmentsProperty` paths (`specification:agents:38b9d170`). The result of `state_stop_session` is its `result` option. A limit close carries no result and quotes at most the closing run's own last side A reply with `seq >= session_seq`, so drafts from earlier sessions are never quoted. A failure close by error carries the run's error text. Every result is redacted with the child's secrets before leaving the child (section 9).

## 3. Relationships

6. A relationship's name is its `as`, or the unqualified part of `agent`. Definition validation refuses reserved names with `subagent_relationship_reserved_name`, matching `@standardagents/spec`.
7. A relationship is **enabled** when it has no `optional` flag, or when the flag named by `optional` resolves on the parent to `true`, `1`, or `yes` (case-insensitive). An unresolved flag disables it.
8. A relationship is **model-visible** when it is enabled and not `hidden`.
9. Enablement and visibility are evaluated when used, never cached in a prepared side tool map. Request assembly computes offered lifecycle tools from current flags, and lifecycle calls recheck the relationship when invoked.
10. A lifecycle call naming an undeclared or disabled relationship fails and creates nothing (`specification:subagents:0d1b886d`). A model call naming a hidden relationship fails the same way; code may call hidden enabled relationships.

## 4. Lifecycle tools

Spindle adds runtime lifecycle tools to `Callable` in `turn.ts` beside function, prompt, and agent tools. A request offers the three lifecycle tools after the prompt's own tools whenever the side has at least one model-visible relationship. Code reaches them through `state.invokeTool` and `state.queueTool` on any prompt-backed or handler-backed side that declares a relationship.

11. **The caller's view.** Each lifecycle call sees a filtered set of relationships: model-visible relationships for model calls, and enabled relationships for code calls. Every lifecycle tool filters by this view so hidden children never appear in model results.
12. **`subagents`** takes no arguments and returns one object per registry row in the view in creation order: `reference`, `relationship`, `agent`, `name` (display name), `status`, `statusText`, `initialArguments`, and `createdAt` (`specification:subagents:d5c2f061`). Its description tells the model to call it before `subagent_create`.
13. **`subagent_create`** takes `agent` (string `enum` of the view's relationship names), `name` (string with `minLength: 1`), and `arguments` (object). Spindle validates `arguments` against the chosen child's side A `requiredSchema` when called, because one JSON Schema cannot vary `arguments` by `agent` in provider-portable form. Missing or invalid fields fail with a `ToolResult` carrying `error_code: 'subagent_arguments_required'` and `error_data: { missing: [paths], invalid: [paths] }` (`specification:subagents:d1a641f8`). Creation stores the schema's validated output (Subagents section 5.1) so trimmed or defaulted values persist and stripped keys are dropped; a child with no side A schema keeps the arguments as sent.
14. **`subagent_message`** takes `agent` (the same `enum`), `reference`, `content`, and an optional `attachments` array of paths in the parent's tree. `reference` must name a child spawned under that relationship or the call fails. It queues a `user` message on the child (section 6).
15. **`maxInstances`** counts the parent's non-terminated registry rows for that relationship. A create exceeding the cap fails with `error_code: 'subagent_max_instances'`, naming the cap and existing references and suggesting `subagent_message` (`infrastructure:runtime:b987b6e8`). The count and insert share one transaction fenced on the parent's origin.
16. **Create-or-continue.** With `blocking: true`, `maxInstances: 1`, and a live instance, `subagent_create` messages that instance and waits for the session that takes the message (section 7). The message is an admission like `subagent_message`: fenced on the lifecycle call's `cross` chain, redacted with the caller's live set, and stored with `wake` (rules C5, C9, and C12). The new `arguments` are validated and not stored.

### What a create writes

17. One transaction fenced on the parent's origin writes the child's `threads` row (`parent_id`, `agent_id`, `creation_arguments`, and `arguments` equal to it), the registry row, transferred values (section 10), copied attachments (section 11), and the child's first queue entry with `wake` set. That entry is a `user` message whose content is `arguments[initUserMessageProperty]` when that is a string, else the JSON text of `arguments`. `initAgentNameProperty` selects `thread_name` when set, else `name` (`infrastructure:runtime:8e8fb06b`, `df77dcf4`). The origin is the lifecycle call's own, carrying a chain only inside a relayed direct run. Because the first entry is a message from code under rule C9, the transaction redacts title, description, arguments, thread name, and the first entry with the caller's live set after its fence so secrets learned while waiting for the connection are also redacted.
18. The child starts from its first entry's `wake` ([thread ownership](thread-ownership.md), parent-and-child decision 6), and its first run calls `after_thread_created` before taking any entry (decision 7).
19. `after_subagent_created` runs on the parent after commit with the parent's state and a relayed child handle (section 6). Each hook call gets its own handle from `cross` of that hook call so it expires when the hook ends (rule C5). The handle offers every member (rule C1). Hooks set no order on the child's start, so the child may already be running (rule C33). Hook failures are logged and do not undo creation.
20. A non-blocking create returns `{ reference, relationship, status }`. A blocking create returns its wait's answer (section 7).

## 5. Perspective and provenance

21. Traffic from a parent enters the child as `role: 'user'`.
22. Traffic from a child enters the parent as `user` when the relationship is owned by side A and `assistant` when owned by side B (`specification:threads/messages:3170d519`). The registry row's stored `side` decides this so later edits to the parent's definition cannot reroute an existing child.
23. Every message a child's traffic creates in its parent carries `subagent_id` and `metadata.subagent_id` set to the child's reference. A message a parent sends a child carries `metadata.forwarded_from` set to the parent's thread ID. Routing never reads these provenance fields (`specification:threads/messages:5199f30e`).
24. A `before_create_message` hook may set `subagent_id` to null or to the reference of a direct child of this thread; any other value fails the hook (`specification:hooks:41d77a88`). Hook values for the eight projected `subagent_*` fields are ignored.

## 6. `ThreadState` across threads

25. `children` reads the thread's child registry lazily once per handle on first access so steps that never read it pay nothing (reading eagerly at handle creation cost 2.1 ms to 7.1 ms per step at 1,000 children). Because `children` is a synchronous property in `@standardagents/spec`, it cannot query SQLite on every access; handles created later see later children.
26. `getChildThread(reference)` returns a relayed handle on a child of this thread or `null`. `getParentThread()` returns a relayed handle on the parent or `null` on a root (`specification:threads:28e54701`). A relayed handle offers every member of `ThreadState` (rule C1).
27. **Authority is a chain.** Section 6a defines it. Every member checks the chain before running (rule C14). Every write commits only while every authority in the chain still holds (rule C7). Target code run by a crossing is bounded by the same chain (rule C20), and a direct run on another thread aborts when any flow in its chain aborts (rule C29). An admission ends the chain (rule C12).
28. A relayed handle acts on its target as an external caller with null flow (rule C4) and `execution: null`. `stopSession` therefore rejects, matching the package's documentation that it throws outside an active execution. `notifyParent` and `setStatus` follow rule C25.
29. **Two argument objects, each with one reader.** `ThreadState.arguments` on a child is always `creation_arguments` across every run and handle (`specification:threads:ef0531e9`). `threads.arguments` holds invocation arguments: creation sets it equal to `creation_arguments`, and a handoff inside a child replaces it with the handoff's own arguments. A side prompt's `requiredSchema` validates `threads.arguments` alone so a strict handoff target sees only the keys it was given. A nested prompt tool validates its own call inputs, never thread arguments. See [DIVERGENCES.md](../../packages/conformance/DIVERGENCES.md).
30. **Interpolation on a child.** Both sides of a child render with top-level keys of `creation_arguments` first, then keys of validated `threads.arguments` not present in `creation_arguments`, across included prompts as well (`specification:subagents:3890a235`). Creation keys win because Subagents section 5.1 makes them available for the life of the thread. A side with no `requiredSchema` still renders the stored objects that side A's schema validated at creation.

## 6a. Crossings

A crossing occurs when work for one thread acts on another. A relayed handle exposes the package's `ThreadState` interface. A message write runs the target's hooks within the caller's call (C23). A direct `invokeTool` runs on the target (C24).

Rules C39 to C44 define the context for one call. Rule C36 covers storage, logs, and returned values. Redaction of what target code sees during a call is best effort. Rule numbers stay stable because tests cite them.

### Who owns each fact

| Fact | Owner | How a crossing carries it | Where it ends |
| --- | --- | --- | --- |
| The source's live secret set | Execution of the outermost handle's code (rule C6), or its at-rest set | `Authority.secrets`, the same object and never a copy (C4) | At admission (C12); target code redacts with a linked set (C28) |
| The target's classification | Target's rows and current agent declarations | `cross` learns it into `Authority.secrets` (C4); each call's check classifies with the gate's fixed declarations, and commits and receipts add current agents in their transaction (C41) | Call declarations end with the call; the source's set never loses a value |
| The call's context | The call, from gate until settlement (C39) | Built by the gate; read by the call's check, commits, and receipt (C40, C43) | When the call ends |
| The write fence | Origin of each link | `Authority.chain`, checked at every commit (C7) | At admission (C12); a link's end is caller expiry, never target loss (C30) |
| The deadline | Callback of the outermost handle's code | `Authority.deadline` (C26), bounding each call as one span (C42) | At admission (C12) |
| The hook write depth | Write call of that code | `Authority.depth` (C27) | At admission (C12) |
| Generations | Origin of each source link; target's current agent read at each call | Not stored (C32) | Source handoff ends its link; target handoff changes which agent the next call runs |
| The writer | Code holding the handle | `Authority.writer`: thread, definition, tool, and secret names (C20) | Target code run by a crossing is a new writer |
| Target termination | Target's row | `Authority.terminated`, snapshotted by `cross` (C19) | Never; governs only whether an injection may enter a terminated target |
| Execution flow | None except for `invokeTool`, which uses the direct run's own flow on the target (C24) | Direct run's claim | Direct run's settlement |
| What the caller waits on | The call (direct run or blocking wait, C34) | `subagent_waits.waiters` for blocking waits, and the chain for direct runs | When the call returns |
| Target initialization | The target, regardless of claimant (C35) | Borrows no authority fact | When `initialized_at` commits or on target start failure |
| Crossed input data | The call, taken before its first suspension (C36) | Inert data, checked once for target code and against the full set wherever stored, logged, or returned (C40) | At the member's own commit (C38) |
| A direct run's result | The run until it crosses back (C37) | Files copied to writer's tree; text redacted at publication and again at receipt (C43) | When receipt returns it |

### The boundary and the value

C1. **A relayed handle offers every member of `ThreadState`.** A relayed handle is returned by `getChildThread`, `getParentThread`, or `after_subagent_created`. It acts on its target as an external caller (rule 28) with `execution: null`. Each member belongs to one of six kinds:

1. **Reads.** `getMessages`, `getMessage`, `getValue`, `children`, `arguments`, `terminated`, `status`, `user`, definition loaders and lists, file reads, `getChildThread`, `getParentThread`, `env`, `envType`, `instanceEnv`, `getScheduledEffects`, and `skills` reads (`list`, `get`, `readFile`). Reads write nothing (rules C14 and C18).
2. **Admissions.** `queueMessage`, `queueTool`, `runAgent`, and `scheduleEffect`. Each admits one durable entry that the target executes in its own run (rules C9, C12, C15, and C21).
3. **Data writes.** `setValue`, `setEnv`, file writes (`writeFile`, `unlinkFile`, `mkdirFile`, `rmdirFile`, `moveFile`, `renameFile`), `deleteMessage`, `removeScheduledEffect`, `skills` writes (`install`, `setEnabled`, `remove`), and `terminate`. Each is one fenced transaction running no target code (rules C16, C17, and C22).
4. **Message writes.** `injectMessage` and `updateMessage`. Each runs the target's message hooks inside the caller's call (rule C23).
5. **Direct invocation.** `invokeTool` (lifecycle tools included), starting a direct run on the target that serves the caller (rule C24).
6. **Session and host-bridged members.** `stopSession` rejects because a relayed handle has no execution (rule 28). `notifyParent` and `setStatus` act as the target toward its own parent (rule C25). `emit`, `decide`, `runCode`, and configured `runtimeStreams` are gated and screened on the relayed chain (see [client API rule 38](client-api.md), [server rule 41](server.md), [code execution rule 19](code-execution.md), and [models and runtime services rule 23](models-and-the-rest.md)). Only Users-page methods (`getUserValue`, `setUserValue`, `listUserValues`) reject while Users remains Draft.

**The value (`Authority`).** One nominal value, `Authority`, carries everything a crossing reads. `cross` constructs it for one specific target so a control bound to it cannot act on another thread. It holds:

- `chain`: write origins the handle was reached through, outermost first, each with its thread ID. Its last link is the crossing state's own origin. Write fences check it at commit (rule C7) and every member checks it before running (rule C14).
- `secrets`: the outermost source's live secret set object (never a copy), so secrets learned after taking the handle remain covered (rules C9, C17, C18, C22, and C28).
- `writer`: the code holding the handle (its thread, definition, tool if any, and secret-classified names, rule C20).
- `deadline`: the earliest deadline of the callback holding the handle, or none (rule C26).
- `depth`: that code's hook write depth (rule C27).
- `terminated`: the target's `terminated_at` snapshot read by `cross`, or null (rule C19).

`Authority` intentionally omits `flowId` (external handles always have null flow; only direct runs own a flow) and `refusal` (derived from each link's origin). `Authority` holds no per-call mutable fields; per-call declarations, liveness, and deadline spans live on the call context (rule C39).

C2. **The settings a run reports with belong to the tree, not to a handle.** Each tree root stores the active send's settings (observer, `onHold`, caps, provider, tool timeout, printing secret set, loggers, and console). Every run started in a tree reads that entry atomically as its claim commits (including sender reclaims and relayed direct runs). The one exception is the claim made by a human send in its own admission, which uses that send's settings (rule C3). `childOutput` labels each run by its own thread. A run learns into the printing set of the settings it claimed with, so the set learned into always matches the set redacting its output. Write fences never read settings, and admitted text is never redacted using settings.

C3. **Only an admitted human send replaces a tree's settings, at its commit.** When `send` commits its admission, the supervisor atomically installs those settings for the tree (keyed by queue sequence, replacing only lower sequences so an older send never overwrites a newer one). The send's own claim uses those settings, attaches the run, and only then calls `onAdmitted` (logging and redacting any throw without affecting the durable admission). Refused sends change nothing. Only an admitted human send clears a Ctrl-C tree hold ([thread ownership](thread-ownership.md), parent-and-child decision 5). Other callers (`stateAtRest`, controls, takeover) register supervisor defaults only when the tree has no entry and never replace existing settings.

### Who builds it

C4. **`execution/authority.ts` is the sole builder of `Authority`.** `cross(source, target)` takes a local state, relayed handle, or lifecycle tool context plus the target thread. The new chain appends `source`'s own link to `source`'s chain. When `source` is a relayed handle, `secrets`, `writer`, `deadline`, and `depth` pass through; otherwise they come from `source`. `cross` reads the target's row once for `terminated_at` (rule C19) and `agent_id`, and learns the target's thread secrets and loaded agent declarations into `secrets` without preparing sides, converting schemas, or resolving hooks (hooks resolve only on message writes, rule C23).

`originOf(authority)` builds the `WriteOrigin` that the store reads: `kind: "handle"`, `flow: null`, the snapshotted `terminated`, `expired()` returning true if any chain link expired, and `chain`. `Authority` uses ECMAScript private fields so it types nominally and cannot be forged or partially cloned by object spread. A relayed direct run takes the whole `Authority` (rule C24).

C5. **Each crossing derives its value in one call.**

| Crossing | Its authority |
| --- | --- |
| `getChildThread` and `getParentThread`, on a state or handle | `cross(state, target)` |
| Child handle passed to `after_subagent_created` | `cross` of each hook call, so its last link ends with that hook call (rule 19) |
| `subagent_message` and create-or-continue messages (rule 16) | `cross` of the lifecycle call's tool context, consumed by admission (rule C9) |
| Target hook run by a relayed message write | Local state of the target bounded by the handle's chain, with the target as writer (rules C20 and C23) |
| Direct run started by a relayed `invokeTool` | The handle's whole `Authority` (rule C24); the tool receives a local state of the target bounded by the chain, with the target as writer (rule C20) |
| A create's first entry (rule 17) | None; commits in the create transaction fenced on the lifecycle call's origin under rule C9 |
| A child's delivery, notification, or `status_text` | None; written by child settlement under rule 43 and rule C9 using the child run's set |
| A human send, CLI command, or HTTP endpoint | None; external |

C6. **An execution owns one secret set, shared with initialization.** `Execution` holds the set used by initialization, steps, direct tools, and callbacks. For a direct run at rest or across threads, it links over the call's set and the claimed tree settings' printing set (rule C28). Otherwise it uses the claimed settings' printing set (or a fresh set). Initialization and the run therefore share both one secret set and one `state.context` ([sides and turns rule 6](sides-and-turns.md)).

### Where it is applied

C7. **The fence reads the chain.** Every store mutator committing user-requested work takes a `WriteOrigin`. Relayed writes pass `originOf(authority)`, and target code run by a crossing passes its own origin carrying the crossing's chain. `database.fence` checks the target and every link in the chain at commit. If any link's flow no longer owns its thread or its origin expired, commit refuses with `HandleExpired` (rule C30) and changes nothing. Runtime-owned transitions (claim, take, turn completion, release, recovery) take a flow ID directly. Same-thread writes pass the state's own origin.

C8. **Deleted.** Replaced by rule C31. Session actions are checked when requested, and settlements never read the chain.

C9. **One policy per payload kind, applied where data crosses to what the store keeps.** One function enforces payload policy across `ThreadSupervisor.admit`, close deliveries, and relayed writes (rules C23, C24, and C40). It copies input once into inert data before the transaction (and before first suspension on relayed members, rule C36), then applies the policy inside the commit transaction against the live set (for crossings, the full set across every thread of the crossing, rules C36 and C41) so later caller mutations or getters cannot alter stored data:

- **Messages from code** (`queueMessage`, `subagent_message`, a create's first entry, deliveries, notifications, and relayed `injectMessage` and `updateMessage`): content, metadata, and attachment display fields are redacted with the live set; nothing is refused for a secret.
- **Human messages:** `send` stores canonical text as typed ([secrets.md section 3.5 rule 5](secrets.md)); the final check redacts it from requests.
- **Tool arguments** (`queueTool` and relayed `invokeTool`): refuses with `SecretInArguments` (printing no value) when any key or string holds a known secret ([thread ownership](thread-ownership.md) decision 10). `queueTool` runs synchronously and throws synchronously.
- **Agent entries** (`runAgent`): holds only a resolved qualified name and no caller text, so no secret policy applies (rule C21).
- **Data writes** (relayed `setValue`, `setEnv` as text, file writes): refuses with `SecretInValue` (rules C17 and C22).
- **Identifiers** (keys, env names, message IDs, file paths, and derived store paths on relayed members): always refused with `SecretInValue` rather than redacted, because redacting an identifier would select a different object (rule C36).

Upward texts on session close (rule 43) are messages from code using the child run's live set.

C10. **Deleted.** Replaced by rule C26, which applies authority deadlines only to target code run by crossings while leaving local thread deadlines in [secrets.md section 5.3](secrets.md).

C11. **Deleted.** Replaced by rule C14 (chain lifetime from [thread ownership](thread-ownership.md) decision 6) and rule C29 (abort propagation to relayed direct runs).

C12. **Admission ends every authority fact.** An admitted entry is redacted or refused (rule C9) and fenced (rule C7) in the admission transaction, storing none of the authority:
- the chain ends, so the run taking the entry is not bound to the caller's handle;
- the secret set ends, so the target run uses its own set (rule C6);
- deadline and write depth end, so queued work runs with fresh budgets at depth 0 ([secrets.md section 5.2](secrets.md));
- the target run reports with its tree's settings at claim time (rule C2).

The entry keeps only its data, `wake`, and provenance (rule 23) naming the chain's last link (the immediate source, rule C20).

C13. **Retired.** Formerly `RelayedHandleUnsupported`, deleted once every relayed member was implemented. The rule number is not reused.

C14. **Every member of a relayed handle checks its chain first.** Any member rejects with `HandleExpired` once any link of its chain has ended ([thread ownership](thread-ownership.md) decision 6). Before reading arguments, every member checks the in-memory chain. Writes recheck the chain at commit (rule C7). Async methods copy arguments into inert data (rule C36), await the store gate, recheck the chain in SQLite (catching links recovered by other processes), and build the call context (rule C39) with every crossing thread's identity (rule C41). Synchronous properties and methods cannot wait: under connection contention they fail without querying, checking only the in-memory chain, and an uncached `children` read throws `StoreBusy`.

C15. **`queueTool` and `invokeTool` through a relayed handle check `uses`.** Both check the target against the writer's tool `uses` list (rule C20, Tools section 2.1). The tool name resolves on the target thread's current agent namespace, while `uses` entries resolve in the writer's namespace. An unlisted target makes `queueTool` throw `QueueRefused` synchronously and makes `invokeTool` resolve to an error result without claiming ([DIVERGENCES.md](../../packages/conformance/DIVERGENCES.md), "invokeTool and a target outside uses"). A direct run rechecks `uses` after claiming against the exact callable fixed by the claim (rule C32) so an intervening handoff cannot bypass `uses`. Hooks, handlers, and endpoints have no calling tool and thus no `uses` list.

C16. **`terminate` through a relayed handle is fenced on its chain at commit.** `RunStore.terminate` checks `originOf(authority)` in the transaction marking the thread and cascading to descendants ([thread ownership](thread-ownership.md), parent-and-child decision 3). An already-terminated target still runs the fence before returning its timestamp so an ended chain rejects. Local target runs (including relayed direct runs) cancel after commit (rule C29).

C17. **`setValue` through a relayed handle refuses values holding a secret of the source.** Spindle encodes the value once at the call, checks the key and every nested string and key against the full set at commit (rule C36), and writes fenced on the chain. On a secret match it refuses with `SecretInValue` (printing no value) and writes nothing, rather than silently redacting data code reads back or leaking an unmarked secret across threads (use `scopedEnv` under rule 46 to share secrets). This applies symmetrically in both directions, while same-thread `setValue` is unchanged. Rule C22 applies the same policy to `setEnv` and file writes.

C18. **A value read with `env()` through a relayed handle joins the caller's live set.** `env`, `envType`, and `instanceEnv` resolve on the target using the target's current agent classification (rule C41). Any secret-classified value joins `Authority.secrets` before the read returns so the caller redacts it in subsequent messages, admissions, tool results, and logs. Same-thread `setValue` and file bytes remain unredacted on the reader's own thread, while relayed writes refuse them (rules C17 and C22). Reads reject once any link ends (rule C14). Rule C28 extends this to values learned by target code.

### Relayed operations

C19. **A relayed handle snapshots its target's termination.** `cross` reads the target's `terminated_at` and `originOf` carries it on the origin, preserving [thread ownership](thread-ownership.md) decision 9 across threads: `injectMessage` commits on a terminated target only through a handle taken after termination, while earlier handles and all other writes refuse with `ThreadTerminated`.

C20. **The writer is the code holding the handle, and target code is a new writer.** Three concepts stay distinct:
- **Chain:** origins whose expiry ends the authority, outermost first (checked by write fences, rule C7).
- **Provenance source:** the chain's last link, named by `forwarded_from` and `subagent_id` (rule C12).
- **Writer:** the code holding the handle (thread, definition, tool if any, and secret names), supplying attachment paths (rule 50), write classification (rule 43), `runAgent` resolution (rule C21), and `uses` restrictions (rule C15).

`cross` from a relayed handle preserves the handle's writer; `cross` from a local state uses that state's writer. Target code run by a crossing (relayed message hooks or a direct run's tool) gets a local state of the target whose writer is the target while its chain remains the crossing's chain (rules C7 and C29).

C21. **`runAgent` through a relayed handle admits an agent entry.** The agent name resolves in the writer's namespace (`Authority.writer`), and the queue entry stores the qualified name, fenced on the chain (rule C7), with `wake` set (rule C12) and no secret policy needed (rule C9). An idle or failed target is claimed immediately in its own unbounded flow (rule C12); a running target takes the entry in queue order as a run-scoped override ([sides and turns rules 56 to 59](sides-and-turns.md)). The target's stored `agent_id` does not change, terminated targets refuse with `ThreadTerminated`, and once committed the caller's later abort or end does not affect it.

C22. **A data write through a relayed handle stores no secret of the source as plain data.** `setValue` (rule C17), `setEnv`, file writes, and `deleteMessage` copy arguments into inert data before first suspension (rule C36), check them and all identifiers against the full set at commit, and refuse with `SecretInValue` (printing no value) without writing:
- **`setEnv`:** always checks the variable name (an identifier). Checks the value only when stored as `text` (explicit `type: "text"` or omitted type on an existing `text` row). A value stored as `secret` writes normally, joins `Authority.secrets`, and propagates along rule 48's walk in the same fenced transaction.
- **File writes:** `writeFile` copies its bytes at the call ([thread files](thread-files.md), writing rule 1) and checks data (string or UTF-8 bytes), MIME type, and metadata strings. Every path (including `moveFile` source and destination, `renameFile` new name, canonical paths, created parent directories, and moved descendant paths) is checked as an identifier.
- **`deleteMessage`:** checks the message ID as an identifier, fences on the chain, and enforces [thread ownership](thread-ownership.md) decision 8 (refusing open calls of a running flow).

A terminated target refuses all of these writes ([thread ownership](thread-ownership.md) decision 9).

C23. **A message write through a relayed handle runs the target's hooks inside the caller's call as an external write.** `injectMessage` and `updateMessage` keep the target's hook pipeline (Hooks sections 4.1 to 4.4) with four crossing rules:
1. **Redacted once before the first target hook.** Input is copied at the call (rule C36). The call's check redacts content and metadata with the full set and refuses classified update IDs before any target code runs (rule C40). Target hooks see that projection (best effort, rule C36), hook outputs redact with the target code's set (rule C28), and the own commit re-redacts persisted fields and checks IDs against the full set at commit (rule C36). Same-thread writes keep their ordinary hook order.
2. **Target agent hooks.** Runs the target's current agent's at-rest `hooks` (rule 57), read when the call starts (rule C32), with null flow (rule 28) even if the target is running.
3. **Caller deadline and depth.** Each hook runs under rule C26's deadline at `authority.depth + 1` (rule C27).
4. **Provenance and role.** Injected messages keep the caller's role and carry rule 23 provenance from the chain's last link (rule C12). Updates add no provenance, and neither input carries attachments (rule 50).

Commits use `originOf(authority)` with rule C19's termination snapshot. Hook writes are local target writes bounded by the chain (rule C20). Aborting a chain flow interrupts running hooks. Resolution follows rule C38: the call resolves if and only if its own commit succeeded, and earlier commits stand. Target aborts or settlements do not affect the write. Already-stored target terminations refuse before any target hook runs (rule C38).

C24. **`invokeTool` through a relayed handle starts a direct run on the target serving the caller.** It uses the direct-run mechanism of [sides and turns rules 41 to 53](sides-and-turns.md) with `claimDirect` and the target's current agent hooks and scope (rule C32), adding these authority rules:
- **Claims never wait.** Running targets reject with `ThreadBusy` and terminated targets with `ThreadTerminated` before any code runs. Direct-run recursion is bounded by thread count because no chain can claim one thread twice; message-hook recursion is bounded by rule C27; blocking wait cycles are refused by rule C34.
- **Arguments.** Copied once at the call (rule C36) and checked against the full set before claim, refusing with `SecretInArguments` (rules C9 and C40). Target code sees them best effort (rule C36), and commits storing arguments (handoff `threads.arguments` and lifecycle creates) recheck them in their own transactions (rules C40 and C41); a handoff commit refusal fails the call and settles the direct run `idle` with `direct_tool`.
- **`uses`.** Checked against the writer's tool `uses` list (rules C15 and C20).
- **Lifecycle tools.** Run with the code view of the target side (rule 11), letting parents manage grandchildren. Any blocking wait binds to the direct run's flow and records the chain's waiters (rules 35, 37, and C34).
- **Pending from the call.** Registered synchronously on the caller's flow ([thread ownership](thread-ownership.md), callback-lifetime rule 3) so caller settlement waits for it (decision 5) even if unawaited.
- **Inherited authority.** Takes deadline (rule C26), write depth (rule C27), chain with target as writer (rules C7 and C20), linked secret set (rule C28), and chain abort propagation (rule C29).
- **Initialization.** If the target still owes initialization ([thread ownership](thread-ownership.md), parent-and-child decision 7), the direct run initializes it first under the run's own flow and `HookTimeout`, borrowing nothing from the caller (rule C35). Chain and depth apply after `initialized_at` commits; the caller deadline pauses during actual initialization and rechecks on return (rule C42).
- **Return and settlement.** The `ToolResult` crosses back via publication and receipt (rules C37 and C43), redacting text twice and copying references into the caller's tree (dropping uncopyable items with a note while keeping status). The run settles `idle` with `direct_tool`, wakes entries admitted above its watermark, and participates in no session unless its code explicitly calls a session-terminal action (rules 1 and C31).

C25. **`notifyParent` and `setStatus` through a relayed handle act as the target toward its own parent.** Relayed `notifyParent(content)` queues rule 40's silent message on the target's parent as the target, with `subagent_id` naming the target. Relayed `setStatus(status)` writes the target's `status_text` (rule 41). Each is fenced on the chain at commit, redacted with the full set at commit (rules 43, C9, and C36), and validated by the same checks as rules 40 and 41. On a root target, both resolve and write nothing.

C26. **A crossing's deadline is the deadline of the code holding the handle.** `cross` inherits the earliest callback deadline of the source (hook call, tool callback, or prompt callback), the handle's own deadline when crossing from a relayed handle, or none. Every target-code boundary (each target hook of a message write; tool lookup, required variables, argument validation, execution, and nested hooks or tools of a direct run) takes the earlier of that deadline and its own limit ([secrets.md section 5.3 rules 2 to 5](secrets.md)). A boundary whose deadline has passed is not entered. Initialization keeps its own limit (rule C35), admission ends the deadline (rule C12), and rule C42 bounds runtime waits as one span per call.

C27. **Hook write depth crosses.** `cross` inherits the source's write depth (or 0 when none). Target hooks of a relayed message write run at `depth + 1`. Writes inside a direct run's tool keep `depth` ([sides and turns rules 39 and 47](sides-and-turns.md)). `NestedWriteLimit` therefore bounds cross-thread hook chains just like same-thread chains. Admission ends write depth (rule C12).

C28. **Target code redacts with a set linked over the source's live set.** Values learned on either side join both:
- hooks of a relayed message write use `Authority.secrets` directly with the target's classified names (rules C4 and C32);
- a direct run's single set (rule C6) links over both `Authority.secrets` and the claimed tree settings' printing set, and learns the target's registry secrets, rows, and declarations.

Redaction only widens; no crossing removes a value from any set. Returned results are also redacted at return (rule C37).

C29. **A direct run on another thread lives no longer than the flows of its chain.** Aborting any flow in its chain (via supervisor abort, thread termination, or orderly exit) aborts the direct run under [thread ownership](thread-ownership.md) decision 5 and callback-wait rule 4. Its deadline (rule C26) bounds it when the caller callback times out. If a caller callback returns without awaiting the direct run, the direct run's writes fail at commit (rule C7) while the caller's flow still waits for it (rule C24).

C30. **A link's end is caller expiry, never target loss.** The fence reports an ended or displaced chain link as `HandleExpired`; `FlowEnded` applies only when the writer's own flow lost the target thread. A direct run whose chain link expires fails its write like an expired handle and still settles and releases its target claim cleanly. Recovery and runtime transitions read only the target's own flow.

C31. **Session actions through a crossing are accepted at the call and committed by owner settlement.** Code inside a relayed direct run may call `stopSession`, `notifyParent`, or `setStatus` on the target's own session:
- **Acceptance.** Each call checks its chain against SQLite before acting (rule C14), rejecting with `HandleExpired` if any link ended. `notifyParent` and `setStatus` commit immediately fenced on the chain (rule C25). An accepted `stopSession` records once on the run and is not withdrawn by later caller expiry.
- **Owner settlement vs displacement.** The **tool result** returned to the caller and the **session disposition** written on the target are independent. In an **owner settlement** (normal return, supervisor or chain abort, or orderly exit), the run's own flow settles itself and commits any accepted `stopSession`. In a **displacement** (target termination, external recovery, or process death), another transaction settles the target without access to the run's memory and leaves the session unchanged (subject to termination and recovery rules in [thread ownership](thread-ownership.md)).

| How the run ends | Tool result | Session disposition |
| --- | --- | --- |
| The tool returns | Tool result crossed back by rule C37 | Owner settlement; accepted `stopSession` closes the session, else unchanged |
| Aborted by supervisor, chain flow, or orderly exit | `notRun` before entry, else aborted error; settles `idle` (`aborted_by_user` or `aborted`) | Owner settlement; accepted `stopSession` closes the session |
| Target terminated | Terminated error; settles `idle` (`aborted`) | Displacement; session unchanged; thread reads `terminated` |
| Target flow taken over by another process | Lost error; settles `failed` (`execution_lost`) | Displacement; recovery closes nothing for a direct run |
| Process dies | None (caller died with process) | Displacement on next recovery (`failed`, `execution_lost`); closes nothing |

C32. **A crossing reads its target's current agent at each call.** A relayed handle is not bound to the target's agent. Message writes run the hooks of the target agent current when hooks are prepared after the call's check (rule C23); direct runs fix the target's tool, scope, and hooks at claim (rule C24). On the source side, a handoff in the source run ends its link and expires the handle.

C33. **`after_subagent_created` sets no order on its child's start.** The child's start obligation is durable from the creation commit ([thread ownership](thread-ownership.md), parent-and-child decision 6), so any wake, control poll, admission, or restart may start the child while `after_subagent_created` runs on the parent. The hook's child handle meets the child in whatever state it is in: data and message writes land whether or not the child runs, while `invokeTool` rejects with `ThreadBusy` if the child is already running. Projects needing state in place before the child's first turn pass it via creation arguments or `scopedEnv` (rules 17 and 46).

Initialization orders the child's own runs (`after_thread_created` runs before any entry or turn), not external writes from outside them. A relayed message write runs the child agent's at-rest hooks outside any run of the child and can therefore occur before `after_thread_created`.

C34. **No call waits on a thread that already waits on the call.** Two calls wait across threads: a relayed direct run waits on its target (rule C24), and a blocking lifecycle call waits on its child's session (rule 16 and section 7):
- A call's **waiters** are its own flow and every flow in its chain.
- A thread **waits on** flow `F` when its `flow_id` is `F`, or is a waiter of an unanswered `subagent_waits` row whose child waits on `F`.
- Under the SQLite write lock, a wait may start only when its target thread waits on none of the call's waiters.

Direct-run claims already require an unheld target (so a held target rejects with `ThreadBusy`). For blocking waits (including create-or-continue in rule 16), the transaction of rule 31 checks this relation across stored `waiters` in any process; if a cycle would form, it commits nothing and returns an error `ToolResult` with `error_code: 'subagent_wait_cycle'` naming the child.

C35. **Initialization belongs to the child regardless of claimant.** A run claiming an uninitialized child runs `after_thread_created`, announces immediate children, and commits `initialized_at` under the run's own flow, its own `HookTimeout`, write depth 0, and the run's single secret set (rule C6). Caller chains, deadlines, and write depths apply only after `initialized_at` commits. Caller expiry or displacement therefore never turns a healthy start into `start_failed_at`; only the child's own failure does ([thread ownership](thread-ownership.md), parent-and-child decision 7), while aborts and displacements leave the start obligation pending for the next claim.

C36. **Crossed data is taken at the call and checked against the full set wherever stored, logged, or returned.**
- **Taking.** Every relayed member copies its arguments into inert data at the call, after the in-memory chain check (rule C14) and before its first suspension (strings, JSON encodings, and copied byte buffers). Later caller mutations cannot change the crossing.
- **The full set.** At any moment, the full set of a crossing is the union of `Authority.secrets` and every value classified on every thread of the crossing (every thread in the chain plus the target): stored `secret` or transferred rows, plus `text` rows whose names are classified secret by that thread's active declarations (rule C41).
- **Storage, logs, and returns are guaranteed.** Each commit and receipt reads the full set inside its own transaction and applies the payload's policy to what it actually stores, logs, or returns (rule C40). Secrets classified by other writers while the call waited are therefore caught before commit or return.
- **Target code during a call is best effort (operator decision, 2026-12-05).** Target code (target hooks, tool schemas and `execute`, handoff and child `requiredSchema`) receives crossed data projected once by the call's check (rule C40), plus values learned by the call itself (rule C28). Because target code is trusted in-process code ([user code at the edge](user-code-at-the-edge.md)) and can already read the other thread's `env` (rule C18), Spindle does not re-screen before every hook or callback; a finding requires showing an unredacted value reached storage, a log, or the caller.
- **Identifiers.** Keys, env names, message IDs, file paths (including paths derived by the file store), and tool names are checked at the call's check and at commit. Any identifier holding a value in the full set is refused with `SecretInValue` rather than redacted, because redacting an identifier would select a different object.

C37. **A direct run's `ToolResult` crosses back via publication and receipt.**
- **Text.** Every string and key of the result except `status` and `attachments`, plus every attachment display field, is redacted with the full set at the run's publication and again at the caller's receipt (rule C43). Values learned during the run also join `Authority.secrets` (rule C28).
- **Files.** `AttachmentRef` entries cross under section 11: verified by content ID in the target's tree, copied into the receiver's `/attachments/<uuid>` with sanitized display fields (rules 50 to 52) in the publication transaction fenced on both the producer's flow and the chain, returning references to the receiver's copies. Inline `ToolAttachment` bytes never cross ([DIVERGENCES.md](../../packages/conformance/DIVERGENCES.md), "No inline bytes cross to another thread").
- **Degradation.** Because the tool has already acted on the target, uncopyable items (inline bytes, missing paths, changed versions, directories, invalid items) are dropped from `attachments` with a note appended to the result text (like rule 39), keeping the tool's `status` without retrying. If the chain expired before publication, the call rejects with `HandleExpired` while the target's effects stand and the run settles `idle` with `direct_tool` (rule C30). Local same-thread `invokeTool` returns results unchanged.

C38. **Cancellation keeps every commit made before it.** Every relayed member runs as a sequence of chain-fenced commits and target-code steps:
- **Own commit.** The member's own commit is the transaction performing its named action (admission, data write, or message insert/update/delete). Direct runs have no own commit; their tool writes and publication are commits of the run.
- **Cancellation** (link expiry, chain abort, target termination, or flow takeover) refuses subsequent commits at their fences and interrupts running target code (rules C23 and C29), never rolling back earlier commits.
- **Caller outcome.** A member resolves if and only if its own commit succeeded, returning the record that commit stored (not re-projected after `after_*` hooks). Cancellation after the own commit interrupts `after_*` hooks but still resolves; cancellation or refusal before the own commit rejects with `HandleExpired`, `ThreadTerminated`, or the abort cause so retrying cannot duplicate the write.
- **Pre-check before target code.** After the gate (rule C14) and before any target code runs, a member checks chain liveness, target termination (rule C19), open-call deletion locks, target existence, and identifier secrecy against SQLite (rule C40), refusing early without running hooks.

### The call context

Rules C39 to C44 store per-call mutable state (identities, declarations, liveness, and deadline span) on a per-call context created at the gate rather than on the shared `Authority` handle.

C39. **Each call through a relayed handle has one context.** Created at the gate (rule C14) and discarded on settlement, it holds:
- the immutable `Authority` (target, chain, writer, deadline, write depth, termination snapshot, and widening `secrets`);
- the identity (`agent_id` and handoff entry) of every crossing thread as read at the gate, and their derived declarations (rule C41);
- call liveness (chain, message-write termination condition, and direct-run producing flow, rule C44);
- the call's deadline span (rule C42).

No per-call fact lives on the handle, so concurrent or sequential calls on one handle cannot interfere. Local thread handles use no call context.

C40. **Crossed data is checked once for target code, and in its own transaction wherever stored, logged, or returned.**
- **Call's check.** Before running target code (`injectMessage`, `updateMessage`, or `invokeTool`), one transaction checks liveness (rule C44), pre-check refusals (rule C38), and identifier secrecy (rule C36), and applies the payload policy using the gate's declarations (redacting message drafts/patches or refusing tool arguments with `SecretInArguments`). Target code receives this projection best effort.
- **Guaranteed points.** Each reads the full set inside its own transaction and applies policy to the actual output:
  - **Every commit of crossed data:** the member's own commit (including hook-written fields and hook-chosen IDs), handoff `threads.arguments`, lifecycle creates (rules 13 and 17), lifecycle messages, and direct-run file publication (rule C43).
  - **Caller returns:** `invokeTool` receipt (rule C43), write acknowledgements (rule C38), and rejected errors. Reads return the target's own stored data under rules C1 and C18.
  - **Logs and operator output:** logs, observer events, `onHold`/`onWaiting` labels, and reported errors carry only already-projected values or fixed runtime identifiers (for example, pending labels name the member and target thread, never a caller-supplied tool name).

Direct invocation of a prompt tool through a crossing is currently refused because direct calls have no stored caller ([DIVERGENCES.md](../../packages/conformance/DIVERGENCES.md), "Prompt tools").

C41. **A call classifies with the agents its gate identified, and commits and receipts add agents current in their own transactions.** A thread's **identity** is its `agent_id` and handoff entry. At the gate (rule C14), the call reads the identity of every thread of the crossing (all chain threads plus target) and joins each chain link's secret names with those identities' declarations.
- **At the call's check.** Uses the gate's declarations.
- **At each commit and receipt.** Re-reads the identity of every thread of the crossing inside the transaction and unions the call's declarations with the current identities' declarations, any dispatched tool or handoff recipient's declarations, and any target identity written by the commit itself. Call declarations only widen within a call. Error screens and nested lifecycle admissions build a fresh context from their own transaction's identities.
- **Precomputed facts, no transaction retries.** Under [server rules 26 to 30](server.md), Spindle snapshots configuration and precomputes every registry identity's declarations at startup outside SQLite, so transactions read declarations synchronously without waiting or retrying and `DeclarationsPending` is no longer thrown.

C42. **The deadline bounds the call as one span.** The deadline from rule C26 bounds the entire call from invocation until settlement, covering both user callbacks (hooks, schemas, tools, and synchronous Zod defaults) and runtime waits (gate, store transactions, registry lookups, claim, setup, checks, blocking answers, and publication). Child initialization (rule C35) can run past the caller's absolute deadline under its own `HookTimeout`. The producer checks the original deadline again before continuing.

The owning fiber observes the deadline (for direct runs, the producer fiber):
- with no outstanding user callback, runtime waits end immediately (direct runs settle `idle` with `direct_tool`; message writes reject `HandleExpired` unless their own commit succeeded);
- with an outstanding user callback, the callback holds the claim until it finishes or hits `min(deadline, ownLimit)` (rule C26), after which the run settles;
- atomic commit, claim-registration, and release steps finish or roll back cleanly rather than abandoning mid-step;
- once the deadline passes, the caller rejects with `HandleExpired` from memory unless a commit or receipt transaction began before the deadline.

*Known limit:* three single reads finish before the deadline is rechecked (target recovery and settings lookup before a direct-run claim, and an awaited read member's own query after its gate). A busy connection can delay these reads. While a pre-claim read finishes, the caller can already have received `HandleExpired` while its flow remains held. Another direct call can receive `ThreadBusy`. A read such as `getValue` stays pending until its query finishes. Synchronous user code (such as a Zod default factory during `prepareSides`) runs to completion before the clock is rechecked.

C43. **Every outcome of `invokeTool` passes one receipt after publication.**
- **Publication** runs inside the direct run after the tool returns and before settlement, in one transaction fenced on the producer's flow and the caller's chain. It redacts result text with the full set and copies valid `AttachmentRef` files into the receiver, first checking by reads which items are copyable and requiring a writable receiver only when at least one copyable item remains (otherwise keeping the tool's status and drop note without creating `/attachments`). Losses, terminations, timeouts, and aborts skip publication and follow rule C31's table.
- **Receipt** runs on the caller's side for every outcome (tool results, pre-claim refusals, rejections, and rule C31 outcomes). It checks the caller's chain in memory before and after one transaction that reads the full set (rule C41) and redacts every fulfilled result string, key, and attachment display field, or screens rejection errors. Redacting twice preserves protection even if a secret rotated between publication and receipt. If a link's callback expired, receipt rejects with `HandleExpired` from memory; if the caller's own flow aborted or terminated, callers still awaiting receive rule C31's outcome.

*Known limit:* receipt checks caller chain links from memory rather than SQLite, so another process taking over the caller's flow between publication and receipt can still deliver the double-redacted result while fencing all later writes (rule C7).

C44. **Liveness is read from the store, and memory only refuses.** A call is **live** while every chain link holds (rules C7 and C30), a message write's target termination still satisfies rule C19, and a direct run's producing flow still holds the target. Memory may answer "not live" (local expiry, committed termination announcement, or chain abort), while "live" requires a store read (except receipt's memory check in rule C43).

Every awaited operation and iterator step of target code running under a crossing chain that carries a store-checked link reads liveness in the same transaction as its data or immediately afterward, so target code only sees data from a moment when the call was live.

*Known limits:* the first synchronous read of `children`, retained execution history, reads of a direct run whose caller was at rest (no flow link), and async child/parent handle lookups carry no durable ownership check (writes remain fenced by rule C7). Synchronous read-only members under connection contention check memory only (rule C14).

### What ends the work a crossing started

Each cell applies rule C38. "Its own commit" is the member's own commit.

| Event | Admission or data write | Message write (target hooks in the call) | Direct run on the target |
| --- | --- | --- | --- |
| Caller's flow aborts | Refused at commit if own commit has not run (rule C7) and rejects; committed entry stays and resolves | Before own commit: running `before_*` hook interrupts, own commit refuses, rejects. After: `after_*` hook interrupts, resolves with stored message. Hook commits stand | Aborted (rule C29); result and session per rule C31 |
| Caller's callback returns, rejects, or times out | Refused at commit (rule C7) | Later commits refuse at fence; earlier commits stand; timed-out call ends at deadline (rule C42) | Writes and return refuse (rule C7); deadline ends it (rule C26); caller flow waits (rule C24) |
| Caller's thread terminates | Same as caller flow abort | Same as caller flow abort | Aborted (rule C29); if caller is parent, cascade terminates target per rule C31 |
| Another process takes over caller's flow | Refused at commit with `HandleExpired` (rule C30) | Same as callback return, with `HandleExpired` | Writes refuse with `HandleExpired` (rule C30); run still settles and releases claim |
| Target aborts | Unaffected | Unaffected (write is outside target's flow) | Aborted like any run (rule C31) |
| Target terminates | Refused with `ThreadTerminated` before commit when already stored | Refused before hooks when already stored, else at own commit (unless rule C19 allows injection) | Displaced (rule C31) |
| Process dies | Durable once committed | Commits before death stand | Recovery settles target `failed` (`execution_lost`); never replayed ([sides and turns rule 53](sides-and-turns.md)) |

### How it meets the rest

- Rules 25, 29, and 30 read no crossing facts and stay unchanged.
- Rules 19, 26, 27, 28, 35, 43, and 50 integrate directly with `Authority`, `cross`, `originOf`, and `relayed-gate.ts` (rules C1, C5, C7, C9, C12, C14, C20, C23, C24, C29, and C33).
- [Thread ownership](thread-ownership.md) decisions 1 to 7 and 9 hold across threads: every cross-thread write takes one of the four fenced routes, only direct runs claim (never waiting), blocking wait cycles are refused (rule C34), chain aborts cancel relayed direct runs (rule C29), initialization stays independent of callers (rule C35), and termination snapshots cross through handles (rule C19).
- [Sides and turns sections 2.2 and 2.3](sides-and-turns.md) govern relayed `invokeTool` and `runAgent` via rules C21 and C24.

<a id="call-context-and-lifetimes"></a>

### Relayed handle behavior

Relayed members fall into two groups depending on whether the caller awaits code running on the target:

- **No target code awaited:** reads, admissions (`queueMessage`, `queueTool`, `runAgent`, `scheduleEffect`), data writes (`setValue`, `setEnv`, file writes, `deleteMessage`, `removeScheduledEffect`, `skills` writes, `terminate`), and session notices (`notifyParent`, `setStatus`). These take input at the call, check the full set and identifiers at commit (rule C36), and fence on the chain (rule C7).
- **Target code run in the call:** message writes (`injectMessage`, `updateMessage`, rule C23) and direct runs (`invokeTool`, rule C24). These carry deadline (rule C26), write depth (rule C27), linked secret sets (rule C28), chain abort propagation (rule C29), wait-cycle detection (rule C34), independent child initialization (rule C35), publication and receipt (rules C37 and C43), and per-call contexts with store-backed liveness (rules C39 to C44).

### Known limit: definitions are module code

Under [user code at the edge](user-code-at-the-edge.md) (operator decision, 2026-12-02), definitions are treated as trusted project module code rather than isolated snapshots:

- `loadModel`, `loadPrompt`, and `loadAgent` return the registry's loaded definitions directly; in-place mutation affects later runs in the same process.
- A getter on a loaded definition may execute without a deadline when `cross` reads target declarations (rule C4). No schema converts on lookup, and one broken tool or model does not drop other declarations.
- Startup precomputation ([server rule 28](server.md)) computes declarations once per registry and configuration, so mutating a loaded definition in place to add a secret declaration does not update precomputed facts.

See [DIVERGENCES.md](../../packages/conformance/DIVERGENCES.md), "A definition that a thread loads is the registry's".

### Design tradeoffs

- **Relayed data writes refuse source secrets rather than redacting** (rules C17 and C22), except `setEnv` stored as `secret`.
- **`setValue` checks keys and every nested string**, not only top-level strings.
- **Tool names resolve in the target agent's namespace, while `uses` entries and `runAgent` names resolve in the writer's namespace** (rules C15, C21, and C24).
- **Running targets reject relayed `invokeTool` with `ThreadBusy`** (rule C24) rather than waiting, preventing claim deadlocks.
- **Relayed `invokeTool` refuses arguments holding source secrets** (rule C24), preventing secrets from persisting across handoffs.
- **Direct-run `ToolResult` text is redacted at return and references copy into the caller's tree** (rule C37), protecting any later consumer; `env()` still returns raw values (rule C18).
- **Relayed message writes run target at-rest hooks outside any target flow** (rule C23), like endpoint writes.
- **Write depth crosses** (rule C27) so `NestedWriteLimit` bounds cross-thread hook recursion.
- **Blocking wait cycles refuse with `subagent_wait_cycle`** (rule C34) instead of hanging until abort.
- **Initialization borrows nothing from callers** (rule C35) so caller expiry never causes a child start failure.
- **Classified identifiers are refused, never redacted** (rule C36).
- **Inline bytes in returned tool results drop with a note while keeping status** (rule C37), matching close degradation.
- **`after_subagent_created` sets no ordering guarantee on the child's start** (rule C33).
- **Target code during a call is best effort** (rule C36, operator decision 2026-12-05), while storage, logs, and returns remain guaranteed.
- **Deadlines bound the entire call as one span** (rule C42), and target code reads liveness from SQLite with its data (rule C44).

### Provenance and disclosure

1. **`notifyParent` and `setStatus` through a relayed handle** (rule C25). Allowed (decided 2026-12-04) to match Threads sections 1.2 and 9.3, where `ThreadState` is one unified interface and `setStatus` updates the target's parent registry entry.
2. **Provenance on a handle of a handle.** `forwarded_from` and `subagent_id` name the chain's last link, the immediate source (rules C12 and C20), matching the relationship that determines message perspective (rule 22).

### Finding crossings

Run `node --conditions=spindle-source packages/runtime/scripts/crossings.ts` to list candidate sites passing a write origin, chain, secret set, deadline, or run settings. The script searches source text; verify types and call sites before changing a rule.

## 7. Blocking waits

31. **A wait binds to one session by the entry it admitted.** A blocking create or create-or-continue generates a `wait_id`, admits its child queue entry, and inserts its `subagent_waits` row with that `entry_seq` in one fenced transaction. Concurrent invocations always create separate rows.
32. Delivering `entry_seq` to the child writes the child's current `session_id` (opening one via rule 2 if needed) into every wait with that `entry_seq`. A wait whose entry has not been taken has no `session_id`, so an earlier session's close cannot answer it.
33. A closing settlement writes `outcome`, `result`, and copied result attachments into every wait bound to its `session_id`.
34. Waiting invocations observe their SQLite row via an in-process wake signal for local children and the supervisor's 250 ms poll for cross-process children.
35. **Acknowledgement is atomic with the tool result.** The parent transaction storing the lifecycle call's result deletes the wait row (answered or not). A wait from a handler's or hook's `invokeTool` has no stored result, so the invocation deletes its row in a fenced transaction before returning. A relayed `invokeTool`'s wait belongs to the direct run's flow, stores the chain's `waiters`, and refuses cycles (rules C24 and C34).
36. **An answered wait returns its answer.** A committed answer wins over everything below, including subsequent termination or recovery. **An unanswered wait holds** until its entry is taken, and thereafter while its bound session is open and the child's **subtree is live** (any non-terminated thread in the child's subtree is running, holds a start obligation, or awaits a human, operator decision 1). **An unanswered wait ends without an answer** if the child is terminated, its entry became `failed_delivery`, or its entry was taken, its session is open, and its subtree is not live. In those cases, the call returns an error result naming the child's state and noting that non-terminated children remain reachable via `subagent_message`. A continuation admitted behind a paused session keeps waiting until taken.
37. Blocking waits have no tool time limit because lifecycle tools are not user code. Abort, terminate, and recovery end them ([thread ownership](thread-ownership.md), parent-and-child decisions 2 to 4).

## 8. Child to parent

38. **What a close delivers.** One table governs delivery. "Queued" means a silent message on the parent in rule 22's perspective:

| Close | `implicit` | `explicit` |
| --- | --- | --- |
| `session_stop` | Queued `Subagent (reference: {uuid}) has returned the following result:`, blank line, result | Nothing |
| `session_fail` | Queued `Subagent (reference: {uuid}) failed:`, blank line, result | Nothing |
| `step_error`, `fatal_error`, `execution_lost` | Queued failure message (same format as `session_fail`) with error text | Nothing |
| `max_session_turns` | Queued `Subagent (reference: {uuid}) reached its turn limit without returning a result.`, plus blank line, `Last reply:`, and the closing run's last side A reply when present | Nothing |
| `state_stop_session` | Queued result message (same format as `session_stop`) with `result`; `notifyParent` queued first when given | `notifyParent` queued when given |

A start failure ([thread ownership](thread-ownership.md), parent-and-child decision 7) is not a close because no session opened. Its transaction answers every unanswered wait whose entry is still pending with a `start_failed` outcome and the error text (so later admissions clearing `start_failed_at` cannot revive failed waits). In `implicit` mode, the same transaction queues one `Subagent (reference: {uuid}) failed to start:` message (operator decision 8); in `explicit` mode it queues nothing.

Waits are answered by rule 33 in every row regardless of mode. A limit close answers blocking waits with an error tool result containing the limit text. A blocking create in `implicit` mode receives its tool result and also leaves the queued parent message (Subagents section 6.2, operator decision 10). `state.stopSession({ result })` delivers like `sessionStop` in `implicit` mode per Runtime section 8.3 (overruling the package doc comment under rule 3 of `AGENTS.md`, operator decision 7). See [DIVERGENCES.md](../../packages/conformance/DIVERGENCES.md).

38a. **Order.** Deliveries from multiple children reach a parent in the order their queue entries commit.

39. **Delivery is part of the close, and the close always commits.** The settlement transaction writes the parent's queue entry with `wake` set (when rule 38 queues one), wait answers, and `status_text`. Cells that queue nothing write no entry and wake nothing. If a result attachment cannot be copied (missing file or stale version), delivery degrades to text with a note naming the attachment and copies nothing. If the parent is terminated, the queue entry is dropped. Nothing in delivery rolls back the child's settlement.
40. **`notifyParent(content)`** rejects empty strings on a child and queues a silent message on the parent in rule 22's perspective with `wake` set. On a root, any string resolves and queues nothing (`infrastructure:runtime:9a6fefbb`).
41. **`setStatus(status)`** rejects empty strings on a child and writes `status_text`. On a root, any string resolves and writes nothing. A `sessionStatus` binding writes its `messageProperty` argument the same way (`infrastructure:runtime:2d21d911`).
42. **`stopSession({ result, notifyParent, status })`** records its options and ends the session at the next boundary. The settlement transaction commits `status_text`, the notification (queued before the result message per package docs), and the close atomically.

## 9. Secrets across threads

43. **Text leaving a child is redacted with the child's secrets before admission to the parent.** This covers results, error texts, notifications, `status_text`, and display name, media type, and metadata of copied attachments (rule C9). The parent's own redaction then applies like any insert.
44. `subagent_id` holds only null or a child reference (rule 24), carrying no free text.
45. Projected registry fields come from the parent's registry, holding only parent-written or runtime-written values (`status_text` redacted by rule 43).

## 10. Values across threads

46. **Transfer.** At create, for each name in the relationship's `scopedEnv` (and the immediate object form's `scopedEnv`), Spindle resolves value and type together on the parent and writes both to the child's `thread_env` with a `transfer` mark. Unresolved names fail the create with `error_code: 'subagent_env_required'` and `error_data: { missing, requestId }`. See [server rule 44](server.md#11-scoped-variable-bootstrap) for bootstrap requests.
47. **Transferred values.** The `transfer` mark classifies a value as secret on the child regardless of display type. Tools can read it with `env()`, while direct prompt interpolation refuses it at every length. See [models and runtime services rule 19](models-and-the-rest.md) for short-value redaction and [DIVERGENCES.md](../../packages/conformance/DIVERGENCES.md) for limits.
48. **Propagation.** `setEnv(name, value, options)` on thread `T` writes `T`, then walks non-terminated descendants of `T` in one transaction. At any descendant `D` whose agent graph declares `name` with `scoped: true` on a tool or prompt, the walk stops so `D` and its descendants keep their own values; otherwise `D` receives the same value and type and propagation continues (`specification:threads:4e919532`).
49. Key-value data and other thread facts are never copied or synchronized (`infrastructure:runtime:eb83472c`).

## 11. Files across threads

50. **One rule for every crossing.** Whenever a write names attachments for a thread other than the writer's tree (`initAttachmentsProperty`, `subagent_message` attachments, relayed `queueMessage`, close result attachments, and relayed `invokeTool` results under rule C37), Spindle copies each file into the target's `/attachments/<uuid>` inside the write's transaction and stores target-local references. `InjectMessageInput` and `MessageUpdates` carry no attachments (rule C23). The writer's tree comes from `Authority.writer` (rule C20).
51. An `AttachmentRef` identifies a specific version via `id` ([thread files section 1](thread-files.md)), and copying verifies the source path still holds that `id`. A bare path from a tool argument copies the file at that path when the write runs.
52. Copying inserts one `files` row sharing the source's immutable `content_id`, so no bytes duplicate and the 256 MiB transaction limit does not count it. It preserves `name` (redacted by rule 43 upward), `mime_type` (replaced with `application/octet-stream` if it holds a secret), `size`, `metadata`, `width`, and `height`.
53. Outside a close or relayed `invokeTool` result, a missing path, stale version, or directory fails the write and copies nothing. Inside a close, rule 39 degrades to text with a note; in a relayed `invokeTool` result, rule C37 drops the item with a note.

## 12. Parent hooks

54. **Sources.** For an active prompt, child sources are enabled relationships of side A in declaration order, then side B in declaration order, then the active prompt's handoff agent tools in prompt tool order. Hidden enabled relationships count (`specification:agents:ad921477`).
55. **Order at one position.** All sources' `before_parent` requirements in source order and `parentHooks` order, then the base set (prompt's `hooks`, else agent's), then all sources' `after_parent` requirements in the same order. An omitted `stage` defaults to `after_parent`.
56. **Every requirement runs as its own invocation.** Two aliases requiring the same hook each invoke it with their own provenance `{ kind: 'child', relationshipName, agentName, package }` (`specification:hooks:44aec096`). Deduplication applies only inside the base set.
57. **At rest**, operations have no active prompt and run only the agent's `hooks` (Hooks section 1.3).
58. **`after_thread_created`** is composed from both sides' relationships and the agent's `hooks`. Declarative composition resolves in the creation transaction across every thread written (including immediate descendants of rule 61), rolling back the whole tree on failure. If a resolved hook fails to load during the child's first run ([thread ownership](thread-ownership.md), parent-and-child decision 7), that run settles `failed` with `fatal_error` without closing a session (rule 1).
59. **Resolution.** Each requirement resolves in the child agent's package namespace (or global namespace for unpacked agents) and runs with the parent's `ThreadState`. Missing, non-thread, or user-scoped hooks fail closed: refused at definition check when statically visible, or settling the run `failed` with `fatal_error` (naming relationship and hook) before the position runs.
60. Requirements apply only to direct relationships.

## 13. Immediate spawning

61. At thread creation, every enabled `immediate` relationship of both sides spawns in the creation transaction in rule 54's order, before `after_thread_created` and any turn. Each writes the registry row, child row, and transferred values with no first message, leaving the child idle; siblings share a `spawn_group_id`.
62. In the object form, `nameEnv` resolves to `thread_name` and `descriptionEnv` resolves to registry `description`. No optional bootstrap model pass runs (`specification:subagents:34e53437`).
63. Immediate spawning recurses in the same transaction.
64. Definition validation refuses cycles of immediate relationships with `subagent_immediate_cycle` (a Spindle addition).

## 14. Failure modes

| What goes wrong | Where | What Spindle does |
| --- | --- | --- |
| Model names an unknown, disabled, or hidden relationship | Lifecycle call | Tool error, nothing created (rules 10 and 11). |
| Model omits `name` or required child arguments | Lifecycle call | Tool error from `minLength`, or `subagent_arguments_required` with field paths (rule 13). |
| Two sibling calls exceed `maxInstances: 1` | Create transaction | Count and insert share one fenced transaction, so the second fails (rule 15). |
| Two invocations continue one singleton concurrently | Blocking wait | Each creates its own wait row bound to the session taking its own entry (rules 31 and 32). |
| Continuation arrives while previous session is closing | Blocking wait | Entry is not yet taken, so the closing session cannot answer it (rule 32). |
| Parent origin expires before create commits | Create transaction | Fence refuses commit; no child exists. |
| Process dies after create or delivery commits, or before first take | Supervisor | `wake` entry remains pending and takeover starts the thread ([thread ownership](thread-ownership.md), parent-and-child decision 6). |
| Child run is lost | Recovery | If `session_flow` matches, `execution_lost` closes the session, answers waits, and queues delivery (rules 1, 4, and 38); a lost direct run on a parked child closes nothing. |
| Parent dies after child answered its wait | Recovery | Recovery writes the committed answer as the call's result ([thread ownership](thread-ownership.md), parent-and-child decision 4). |
| Child stalls without closing its session | Blocking wait | Wait ends with an error once the child's subtree is not live (rule 36). |
| Child answers and is then terminated | Blocking wait | Committed answer wins (rule 36). |
| Setup error stops a run before taking its entry | Start | Sets `start_failed_at`, ends waits, notifies an `implicit` parent once ([thread ownership](thread-ownership.md), decision 7, rule 38). |
| Caller expires or aborts while relayed direct run initializes target | Start | Initialization runs under target flow; completes or aborts cleanly without setting `start_failed_at` (rule C35). |
| Child hits `maxSessionTurns` | Close | Parent receives limit notice with last side A reply; blocking wait gets an error result (rules 5 and 38). |
| Child awaits a human who never answers | Blocking wait | Wait holds until answered, aborted, or terminated. |
| Result attachment deleted or replaced before close | Close | Delivery degrades to text with a note and close commits (rule 39). |
| Parent terminated before child closes | Close | Queue entry drops and close commits. |
| Child secret appears in result, error, notification, label, or filename | Upward crossing | Redacted with child's secrets before admission (rule 43). |
| Hook sets invalid `subagent_id` | `before_create_message` | Hook fails (rule 24). |
| Relayed hook or tool expires before commit | Relayed write | Fence refuses with `HandleExpired`; nothing commits (rules C7, C16, and C30). |
| Tool with `uses` queues or invokes an unlisted target on a child | Relayed admission or direct run | `queueTool` throws; `invokeTool` returns error result without claiming (rule C15). |
| Relayed tool arguments or plain data writes hold a source secret | Admission, direct run, data write | Refused without printing value or writing (rules C9, C17, C22, and C24). |
| Relayed message write carries a source secret | Relayed message write | Draft redacted with full set before target's first hook (rules C23 and C36). |
| Relayed direct-run tool hangs and parent aborts | Direct run | Abort propagates to child direct run (rule C29). |
| Relayed `invokeTool` targets a running child | Direct run | Rejects `ThreadBusy` before running code (rule C24). |
| Blocking create-or-continue closes a wait cycle | Blocking wait | Refused with `subagent_wait_cycle`; nothing commits (rule C34). |
| Another process takes over caller flow during relayed direct run | Direct run | Writes refuse with `HandleExpired`; direct run settles and releases claim (rule C30). |
| Two threads' hooks write back and forth | Relayed message write | Write depth crosses and stops at `NestedWriteLimit` (rule C27). |
| Secret read via relayed `env()` written on reader's thread | Relayed read | Value joined reader's live set at read, so writes redact it (rule C18). |
| Another handle classifies a value while relayed call waits | Relayed write or direct run | Commit and receipt re-read the full set; target code is best effort (rules C36, C40, and C41). |
| Relayed `setEnv` name, message ID, or path holds a secret | Relayed write | Refused with `SecretInValue`, never redacted (rule C36). |
| Caller reuses buffer while relayed `writeFile` awaits gate | Relayed data write | Bytes copied at the call before suspension (rule C36). |
| Relayed `invokeTool` returns target secret or target file ref | Direct run | Text redacted at return; refs copied to caller tree or dropped with note (rule C37). |
| Required parent hook fails to load | Hook resolution | `fatal_error` naming relationship and hook, or refused creation for `after_thread_created` (rules 58 and 59). |
| `setEnv` reaches terminated descendant or `scoped: true` | Propagation | Skips terminated threads and stops walk at scoped declarer (rule 48). |
| Transferred `text` value interpolated in child prompt | Interpolation | Refused because `transfer` mark classifies it secret (rule 47). |
| Immediate relationships form a cycle | Definition check | Refused with `subagent_immediate_cycle` (rule 64). |
| Parent and child message each other indefinitely | Durable wake | Each run obeys `stepCap`; Ctrl-C, abort, or terminate stops the tree. |

## 15. Decisions the spec leaves open

### Relationship and session choices

Operator decisions (2026-12-01):

1. **A blocking wait ends without an answer only when the child's subtree is not live** (rule 36), so a child waiting on grandchildren is not treated as stalled.
2. **Terminating a parent terminates its descendants** ([thread ownership](thread-ownership.md), parent-and-child decision 3), matching Client API thread deletion.
3. **A CLI command waits for the addressed thread's subtree using database state, and prompts for parked children's human answers** ([thread ownership](thread-ownership.md), parent-and-child decision 5).
4. **`status` displays `status_text` over `running` and `idle`, never over `terminated`, `failed`, or `awaiting_human`, while `statusText` always holds the raw label** (section 1).
5. **Errors deliver failure messages and `maxSessionTurns` delivers a limit message in `implicit` mode** (rules 5 and 38), rather than reporting a turn limit as a returned result.
6. **Pre-test design recheck** (historical process decision, completed).
7. **`stopSession({ result })` delivers like `sessionStop` in `implicit` mode** (rule 38), following Runtime section 8.3 over the package doc comment.
8. **A start failure notifies an `implicit` parent once** (rule 38).
9. **An abort ends a waited-on child's run only when no other wait is bound to its session** ([thread ownership](thread-ownership.md), parent-and-child decision 2).
10. **Blocking plus `implicit` delivers both the tool result and the queued parent message** (rule 38), following Subagents section 6.2.

### Decided by this note

- The registry, waits, and sessions live in SQLite tables and columns (not JSON on the parent) so `maxInstances`, status, and waits have indexed reads under concurrent writers.
- `subagent_create.arguments` uses one object schema validated per relationship at call time.
- Immediate spawning skips the optional bootstrap model pass, and Spindle does not synthesize lifecycle status messages.

## 16. Spec interpretations

The [divergence register](../../packages/conformance/DIVERGENCES.md) records hook ordering, relayed writes, blocking cycles, and session outcomes. [Server section 11](server.md#11-scoped-variable-bootstrap) defines the bootstrap request for missing scoped values. The store seals transferred values like other [environment values](secrets.md).

## 17. Scope

Spindle does not archive or evict idle children. It does not provide a composition UI. The disclosure requirement for a child's hooks remains partial until such a UI exists.
