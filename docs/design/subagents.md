# Subagents

**Status.** Draft for milestone M3b, revised on 2026-12-01 after GPT-6.2 Astra's adversarial review of the first draft (`ac8f25a`), which found 14 blocking defects, again after its recheck of `0035aa5`, which found 8 of them partly fixed and 4 new defects, once more by the lead for the 7 edge cases its second recheck of `8e483ae` found, a fourth time for the operator's decisions of 2026-12-01, taken after GPT-6.2 Astra and Gemini 4 Neon each answered the open questions independently (section 15), and a fifth time for section 6a, after GPT-6.2 Astra's third recheck of the M3b-1 build at `6d495d5` found six defects of one class. It was revised a sixth time on 2026-12-02 for the operator's decision to narrow relayed handles (section 6a), after GPT-6.2 Astra's design review of `08f04af` found 16 blocking defects and a note. It was revised a seventh time on 2026-12-04 for M3b-6, which widens relayed handles to match the spec (section 6a, from `main` at `8b865930`), and an eighth time on 2026-12-05 for M3b-6c, which moves every fact a call can change from the handle to a per-call context (section 6a, rules C39 to C44, from `main` at `37d1300f`). Written from Standard Agent Specification 0.2.0 (`f462a67`), `@standardagents/spec` as installed, and Spindle at `c576279`. Section 15 lists the choices the operator can overrule. How a parent's flow and a child's flow live and end together is in `docs/design/thread-ownership.md`, section "Decisions for M3b".

Today a thread has no children. `ThreadState.children` is an empty array, `getChildThread` and `getParentThread` return `null`, `setStatus` does nothing, and `notifyParent` rejects with "It arrives with M3". A side's `subagents` declarations pass the definition check and are then ignored. M3b makes a declared relationship spawn a child thread, gives the parent a registry and three lifecycle tools, routes the child's results back, and composes the child's required parent hooks.

Every rule below is written as a definition that holds by construction. Where the first draft listed cases, the review found a case it missed, so each list of cases is now derived from one stored fact.

## 1. Data shape

Each fact has one home. Everything else is derived from it at read time.

**The child's `threads` row.** A child is an ordinary thread. Migration `0013` adds these columns to `threads`.

- `parent_id` already exists (migration `0001`) and is the only record of the parent link. An index on it serves every registry read.
- `creation_arguments`, a JSON object or null, written once at create and never updated. It is the validated `subagent_create.arguments`. `threads.arguments` keeps its M2b meaning, the arguments of the latest invocation, which a handoff replaces. Section 6 says which one `ThreadState.arguments` returns.
- `session_id`, a UUID or null. It is set when a session opens and cleared when it closes (section 2).
- `session_due`, `a`, `b`, or null. The human-backed side whose turn is next while the session is open and no run is live, and null when control passes to no human.
- `session_seq`, the message sequence at which the open session began, so a close can find the messages of its own session (rule 5).
- `session_flow`, the flow id of the run that last took part in the open session (rule 1), written in the transaction where that run first takes an entry or a turn. Recovery in any process reads it to learn whether a lost run took part.
- `initialized_at`, set when `after_thread_created` has run, and `start_failed_at`, set when a run claimed for a start obligation failed before it took an entry (thread-ownership M3b decision 7).

**The registry, a new `subagents` table.** One row per child, keyed by `reference`, which is the child's thread id and a foreign key to `threads`. Its other columns hold only facts no other row holds: `side` (`a` or `b`, the owning side), `relationship`, `agent` (the implementing agent's qualified name), `title`, `description`, `blocking`, `thread_name`, `spawn_group_id`, `parent_communication`, and `status_text`. It has no `parent_id`, no `created_at`, and no `initial_arguments`, because the child's `threads` row holds each of them.

**Queue entries.** `queue` gains an integer `wake` column. An entry with `wake` set is a durable obligation to start its thread, and taking the entry discharges it (thread-ownership M3b decision 6). The obligation lives on the entry, not on the thread, so it exists exactly while the work it stands for is pending.

**Blocking waits, a new `subagent_waits` table.** One row per waiting invocation. Columns are `wait_id` (a UUID made when the invocation starts), `child` (the reference), `origin` (the parent flow id, plus the sequence of the stored call message whenever the lifecycle call has one, which is true of a model call and of a `queueTool` call that the drain stored as a caller), `entry_seq` (the child queue entry the wait admitted), `session_id` (null until the child takes that entry, section 7), and the answer, `outcome`, `result`, and `attachments`, null until the session closes. M3b-6b adds `waiters`, the JSON list of the flow ids of the chain that the waiting call runs under, empty for a call with no chain (migration `0016`). A wait's waiters in rule C34 are `origin_flow` and these.

**Messages.** `messages` gains a nullable `subagent_id` column. The other eight `subagent_*` fields of `Message` are projected from the registry row it names, and are null when there is none.

**Derived at read time.**

- A registry entry's `parent` is the child's `parent_id`, `createdAt` the child's `created_at`, and `initialArguments` the child's `creation_arguments`.
- A registry entry's **lifecycle** comes from the child's row, in this order. `terminated_at` set gives `terminated`. `session_id` set, `session_due` naming a human-backed side, and `run_state` not `running` gives `awaiting_human`. `run_state` `failed` gives `failed`. `run_state` `running` gives `running`. Anything else gives `idle`. Lifecycle reads the session's disposition, not the reason of the last run, so a direct tool on a parked child leaves it `awaiting_human` whether that tool succeeds or fails. The approval is still open, and a closing failure clears `session_id`, so `failed` still shows for every failure that ended a session (review finding 4).
- A registry entry's **`status`** is the lifecycle when it is `terminated`, `failed`, or `awaiting_human`, because each needs attention and a label must never hide it. Otherwise it is `status_text` when that is set, and the lifecycle when it is not. Rule 2 clears `status_text` when a new session opens. So `stopSession({ status: 'waiting for clarification' })` reads back as that label after the session stops, as Threads section 9.3 shows, and a failure always reads `failed` (operator decision 4, section 15).
- `SubagentRegistryEntry` maps these fields, and Spindle adds `statusText`, always the raw `status_text`. The scheduler and every rule in this note read the lifecycle, never `status`.

**Why `reference` is the child thread id.** The package documents `reference` as "Child thread UUID used as stable reference address".

## 2. Sessions

A session is the span of turns from the first message a thread takes after it has no open session, to the settlement that closes it. M2a counts its turns in `threads.session_turns`. M3b makes the session itself durable, because the registry, the blocking waits, and delivery to the parent all read it.

1. **Disposition.** A run takes part in a session when it takes a queue entry or takes a turn. A direct tool or a hook at rest does neither. Every settlement of a run that takes part has exactly one disposition, computed in one function, which is the only place the mapping lives. The transaction where a run first takes part writes its flow id to `session_flow`. The settlement **closes** the session when a session-terminal action happened in the run (a `sessionStop` or `sessionFail` call, `state.stopSession()`, or the `maxSessionTurns` cap), or when the run ends with `step_error`, `fatal_error`, or `execution_lost`. This is the set that `docs/design/sides-and-turns.md` rule 12 resets `session_turns` for. Every other settlement of a run that takes part **pauses** the session. A run that does not take part never pauses the session, and closes it only through a session-terminal action. So `state.stopSession()` from a direct tool on a parked child closes the session, and a crash or a load failure of that direct run leaves it open with its waits holding (recheck 2). The counter reset, `session_id`, `session_due`, the registry status, waits, and delivery all read the disposition. None of them reads a reason.
2. **Open.** The transaction that delivers a queue entry to a thread with `session_id` null sets `session_id` to a fresh UUID and `session_seq` to the next message sequence, and clears `status_text`. Every transaction that takes an entry or starts a turn clears `session_due`, because the side that was due has now acted, so an answered approval reads `running`, not `awaiting_human` (recheck 3).
3. **Pause.** A pausing settlement writes `session_due`, the human-backed side whose turn would come next, or null when the next turn is not a human's. A run that took an entry and no turn, because the entry prompts a human side, writes that human side, so a child whose side A is human reads `awaiting_human` after its first entry (recheck 2). A handoff to a human side writes that side, whatever the reason is called (`stop_on_response`, `stop_tool`, `forced_human_turn`, or `awaiting_human`). A handler turn that succeeded and wrote a reply opposite a human side hands the turn to that human. A handler turn that throws hands nothing over, as `handler.ts` already requires success for a handoff, so its settlement stays `handler_error` and does not mark the human due (recheck 3). `handler.ts` settles that case `handler_idle` today, and the build makes the settlement write `session_due` as the human side (recheck 3 item, Gemini 4 Neon). A direct tool or a hook at rest takes no turn and does not change `session_due`.
4. **Close.** A closing settlement clears `session_id` and `session_due`, answers the waits bound to that session (section 7), and writes its delivery to the parent (section 8), all in the settlement transaction.
5. **Outcome and result.** A close has one of three outcomes. `session_stop` and `state_stop_session` **succeed**. `session_fail`, `step_error`, `fatal_error`, and `execution_lost` **fail**. `max_session_turns` **reaches the limit**, which is neither, because the session ended without a declared result. In a worker and reviewer pair the last reply can be an unapproved draft, and the spec's banner example has the parent tell the person when no approved banner returned (`getting-started/examples.md`, operator decision 5). The result of `session_stop` and `session_fail` is the bound tool's `messageProperty` argument, with its `attachmentsProperty` paths (`specification:agents:38b9d170`). The result of `state_stop_session` is its `result` option. A limit close carries no result, and its last reply is the text of the child's last message in the side A role whose sequence is at least `session_seq`, or none, so a draft from an earlier session is never quoted (recheck 3). The result of a failure close by error is the run's error text. A result is redacted with the child's secrets before it leaves the child (section 9).

## 3. Relationships

6. A relationship's name is its `as`, or the unqualified part of `agent`. The definition check refuses a reserved name with `subagent_relationship_reserved_name`, the code the package's validator already uses.
7. A relationship is **enabled** when it has no `optional`, or when the flag named by `optional` resolves on the parent to `true`, `1`, or `yes` in any case. A flag that does not resolve disables it.
8. A relationship is **model-visible** when it is enabled and not `hidden`.
9. Enablement and visibility are read at the moment they are used, never from a prepared copy. The lifecycle tool definitions in a request are computed when that request is assembled. A lifecycle call checks the relationship again when it runs. `turn.ts` prepares a prompt's tool map once per side, so the lifecycle tools are not entries of that map. They are a function of the parent's current flags (review finding 11).
10. A lifecycle call that names an undeclared or disabled relationship fails and creates nothing (`specification:subagents:0d1b886d`). A call from a model that names a hidden relationship fails the same way. A call from code may name a hidden enabled relationship.

## 4. Lifecycle tools

Spindle adds a runtime lifecycle tool to `Callable` in `turn.ts`, beside function, prompt, and agent tools. A request offers the three lifecycle tools after the prompt's own tools when the side has at least one model-visible relationship. Code reaches them through `state.invokeTool` and `state.queueTool` on any prompt-backed or handler-backed side that declares a relationship.

11. **The caller's view.** Each lifecycle call has a view, the set of relationships it may see. For a model call, that set is the side's model-visible relationships. For a call from code, it is the side's enabled relationships. Every lifecycle tool filters by the view, so a hidden child never appears in a model's result.
12. **`subagents`** takes no arguments. It returns one object per registry row of a relationship in the view, in creation order: `reference`, `relationship`, `agent`, `name` (the display name), `status`, `statusText`, `initialArguments`, and `createdAt` (`specification:subagents:d5c2f061`). Its description tells the model to call it before `subagent_create`.
13. **`subagent_create`** takes `agent`, a string whose `enum` is the view's relationship names, `name`, a string with `minLength: 1`, and `arguments`, an object. Spindle validates `arguments` against the chosen child's side A `requiredSchema` when the call runs, because one JSON Schema cannot tie `arguments` to the value of `agent` in a form that providers accept. Missing or invalid fields fail with a `ToolResult` whose `error_code` is `subagent_arguments_required` and whose `error_data` is `{ missing: [paths], invalid: [paths] }` (`specification:subagents:d1a641f8`). The create stores the schema's output, the validated arguments of Subagents section 5.1, so the child keeps a value the schema trimmed or defaulted, and a key the schema drops is not stored. A child whose side A has no schema keeps the arguments as sent (review finding 12 of the narrowed build).
14. **`subagent_message`** takes `agent` (the same `enum`), `reference`, `content`, and an optional `attachments` array of paths in the parent's tree. The reference must name a child of the parent spawned under that relationship, or the call fails. It queues a `user` message on the child (section 6).
15. **`maxInstances`** counts the parent's registry rows for that relationship whose child is not terminated. A create that would exceed it fails with `error_code` `subagent_max_instances`, and its text names the cap and the existing references, and suggests `subagent_message` (`infrastructure:runtime:b987b6e8`). The count and the insert share one transaction fenced on the parent's origin.
16. **Create-or-continue.** With `blocking: true`, `maxInstances: 1`, and a live instance, `subagent_create` messages that instance and waits for the session that takes the message (section 7). The message is an admission, as `subagent_message` is. It is fenced on the chain of `cross` of the lifecycle call, redacted with the caller's live set, and stored with `wake` (rules C5, C9, and C12). The new `arguments` are validated and not stored.

### What a create writes

17. One transaction, fenced on the parent's origin, writes the child's `threads` row (`parent_id`, `agent_id`, `creation_arguments`, and `arguments` equal to it), the registry row, the child's transferred values (section 10), the copied attachments (section 11), and the child's first queue entry, with `wake` set. That entry is a `user` message whose content is `arguments[initUserMessageProperty]` when that is a string, else the JSON text of `arguments`. `initAgentNameProperty` names the field whose string becomes `thread_name`, else `name` does (`infrastructure:runtime:8e8fb06b`, `df77dcf4`). The origin is the lifecycle call's own, which carries a chain only when the call runs inside a direct run at rest. The first entry is a message from code under the admission policy of rule C9, so it is redacted with the caller's live set, as every value the create writes to the child is. The transaction applies that redaction to the title, the description, the arguments, the thread name, and the first entry after its fence, so a value the caller learns while the create waits for the connection is redacted too (recheck finding 11).
18. The child's run starts from its first entry's `wake`, as thread-ownership M3b decision 6 defines. The child's first run calls `after_thread_created` before it takes any entry (decision 7).
19. `after_subagent_created` runs on the parent after commit, with the parent's state and a relayed handle on the child (section 6). Each hook call gets its own handle, built by `cross` of that call, so it stops working when that hook call ends (rule C5). The handle offers every member (rule C1). The hooks set no order on the child's start, so the child may already run when a hook reaches it (rule C33). Its failure is logged and does not undo the create.
20. A non-blocking create returns `{ reference, relationship, status }`. A blocking create returns the answer of its wait (section 7). A relationship option or argument that a later pull request builds (`blocking`, `scopedEnv`, `initAttachmentsProperty`, `immediate`, and the `attachments` of `subagent_message` and of a relayed `queueMessage`) is refused by the pull requests before it with an error that names the one that builds it, so no public operation ships ahead of what it needs (recheck finding 15). Until M3b-6b, a method that a relayed handle still refuses names no pull request (rule C13).

## 5. Perspective and provenance

21. Traffic from a parent enters the child as `role: 'user'`.
22. Traffic from a child enters the parent as `user` when the relationship is owned by side A and `assistant` when it is owned by side B (`specification:threads/messages:3170d519`). The registry row's `side` decides it, so a later edit of the parent's definition cannot reroute an existing child.
23. Every message a child's traffic creates in its parent carries `subagent_id`, and `metadata.subagent_id`, set to the child's reference. A message a parent sends a child carries `metadata.forwarded_from`, the parent's thread id. Routing never reads them (`specification:threads/messages:5199f30e`).
24. A `before_create_message` hook may set `subagent_id` to null or to the reference of a child of this thread. Any other value fails the hook, as a hook that returns a taken message id fails it today (`specification:hooks:41d77a88`). A hook's values for the eight projected fields are ignored.

## 6. `ThreadState` across threads

25. `children` is the registry of this thread, read once per handle, on the first access, so a step that never reads it pays nothing (M3b-1 build: reading it when the handle was built cost a step 2.1 ms to 7.1 ms at 1000 children). It is a property in the package type, so it cannot query SQLite on every access. A handle built later sees later children.
26. `getChildThread(reference)` returns a relayed handle on a child of this thread, else `null`. `getParentThread()` returns a relayed handle on the parent, or `null` on a root (`specification:threads:28e54701`). A relayed handle offers every member of `ThreadState` (rule C1). Section 16 item 11 says what is recorded in `DIVERGENCES.md`.
27. **Authority is a chain.** Section 6a defines it. Every member checks the chain before it runs (rule C14). Every write through a relayed handle commits only while every authority the handle was reached through still holds (rule C7). Target code that a crossing runs is bounded by the same chain (rule C20), and a direct run on another thread is aborted when a flow of the chain is (rule C29). An admission ends the chain (rule C12, recheck new defect 3).
28. A relayed handle acts on its target as an external caller, because its origin has no flow (rule C4). It has `execution: null`. So `stopSession` rejects, because the package documents it as throwing outside an active execution. `notifyParent` and `setStatus` follow rule C25.
29. **Two argument objects, each with one reader.** `ThreadState.arguments` on a child is `creation_arguments`, on every run and through every handle (`specification:threads:ef0531e9`). `threads.arguments` holds the invocation arguments. A create writes it equal to `creation_arguments`, and a handoff inside a child replaces it with the handoff's own arguments, as M2b does on a root. A side prompt's `requiredSchema` validates `threads.arguments` alone, so a strict handoff target sees only the keys it was given. A nested prompt tool validates its own call's inputs, as today, and never thread arguments. The handoff rule is recorded in `DIVERGENCES.md`.
30. **Interpolation on a child.** Both sides of a child render with the top-level keys of `creation_arguments`, then the keys of the validated `threads.arguments` that `creation_arguments` lacks, in every included prompt as well (`specification:subagents:3890a235`). Creation keys win, because Subagents section 5.1 makes them available on every activation for the life of the thread (recheck 2). A side with no `requiredSchema` renders the stored objects, which side A's schema validated at create. Today `assemble.ts` passes arguments to rendering only after a schema validates them, so side B of a child would see none (review finding 6).

## 6a. Crossings

A crossing is a point where work for one thread acts on another thread. Three review rounds of M3b-1 found the same defect at a new site each time. A crossing kept the write fence and lost the source's secrets, or kept the secrets and lost the deadline, because the build threaded each fact through each call site by hand. The first version of this section (`08f04af`) put every fact in one value and kept every crossing. Its design review found 16 blocking defects and a note, most of them in crossings that run code on the other thread. On 2026-12-02 the operator narrowed relayed handles for M3b-1. The handle refused every method that runs code of its target or changes what the target's later runs read. On 2026-12-04 the operator decided that Spindle matches the spec as closely as it can, and gave the widening to M3b-6.

This is M3b-6's revision. A relayed handle offers every member that the package's `ThreadState` declares (rule C1). Each fact a crossing carries has one owner, which the table below names. A crossing runs target code in only two shapes:
- for a message write, the target's hooks run inside the caller's call (rule C23);
- for `invokeTool`, a direct run on the target serves the caller (rule C24).

Every finding of the reviews listed at the end of this section is answered by a rule here, or does not apply because the rule it attacked no longer exists.

Rules C1 to C18 keep the numbers that the reviews and the tests cite. C1, C13, C31, and C33 are rewritten. C8, C10, and C11 stay deleted, and their numbers are not reused. C19 to C38 are new. C34 to C38 answer the design review of `32f65aeb`. The appendix lists the sites M3b-6 opens and the rule that covers each.

M3b-6c adds rules C39 to C44, "The call context". M3b-6b kept on the handle the facts that change while a call runs, and its fix rounds applied each rule at the sites a review found. The final recheck of `45746682` still found seven problems of four kinds. C39 to C44 give those facts to the call, and define each kind once. They change what C9, C14, C23, C24, C26, C32, C36, C37, and C38 say about those facts, and each of those rules now points to them. On 2026-12-05 the operator also narrowed the secret guarantee of rule C36. Storage, logs, and returns are guaranteed, each in its own transaction. Target code during a call is best effort.

### Who owns each fact

| Fact | Owner | How a crossing carries it | Where it ends |
|---|---|---|---|
| The source's live secret set | The execution of the code that took the outermost handle (rule C6), or the set of that code at rest | `Authority.secrets`, the same object and never a copy (C4) | At admission (C12). Target code redacts with a set linked over it (C28) |
| The target's classification | The target's rows and its current agent's declarations | `cross` learns it into the source's set when it makes the handle (C4). Each call's check classifies every thread of the crossing with the declarations its gate fixed, and each commit and receipt adds the agents current in its transaction (C41) | The call's declarations end with the call. The source's set never loses a value |
| The call's context | The call, from its gate until it resolves or rejects (C39) | Made by the gate. The call's check, every commit, and the receipt of the call read it (C40, C43) | When the call ends |
| The write fence | The origin of each link | `Authority.chain`, checked at every commit (C7) | At admission (C12). A link's end is the caller's expiry, never the target's loss (C30) |
| The deadline | The callback of the code that took the outermost handle | `Authority.deadline` (C26), which bounds each call as one span (C42) | At admission (C12) |
| The hook write depth | The write call of that code | `Authority.depth` (C27) | At admission (C12) |
| Generations | On the source side, the origin of each link, as today. On the target side, the target's current agent, read at each call | Not stored (C32) | A handoff in the source's run ends its link. A handoff on the target changes only which agent the next call runs |
| The writer | The code that holds the handle | `Authority.writer`: its thread, its definition, its tool, and the names it classifies secret (C20) | Target code that a crossing runs is a new writer |
| The target's termination | The target's row | `Authority.terminated`, the snapshot that `cross` read (C19) | Never. It decides only whether an injection may enter a terminated target |
| The flow the work runs in | None, for every member but `invokeTool`. For `invokeTool`, the direct run's own flow on the target (C24) | The direct run's claim | The direct run's settlement |
| What the caller waits on | The call. A direct run's call and a blocking wait each wait on a flow of another thread (C34) | `subagent_waits.waiters` for a blocking wait, and the chain for a direct run | When the call returns |
| Initialization of the target | The target, whatever claimed it (C35) | Nothing. It borrows no fact of the authority | When `initialized_at` commits, or at a start failure of the target's own |
| The data a member takes | The call, from before its first suspension (C36) | Inert data, checked once for target code and against the full set wherever it is stored, logged, or returned (C40) | At the member's own commit (C38) |
| A direct run's result | The run, until it crosses back (C37) | Its files copied to the writer's thread and its text redacted by the run's publication, and its text redacted again by the call's receipt (C43) | When the receipt returns it |

### The boundary and the value

C1. **A relayed handle offers every member of `ThreadState`.** A relayed handle is one that `getChildThread` or `getParentThread` returns, on any state or handle, or that `after_subagent_created` receives. It acts on its target as an external caller (rule 28), so its `execution` is null. Each member belongs to one of six kinds, and each kind has its rule.

1. **Reads.** These are `getMessages`, `getMessage`, `getValue`, `children`, `arguments`, `terminated`, `status`, `user`, the definition loaders and lists, every file read, `getChildThread`, `getParentThread`, `env`, `envType`, and `instanceEnv`. A read writes nothing (rules C14 and C18).
2. **Admissions.** These are `queueMessage`, `queueTool`, and `runAgent`. Each admits one entry, which the target takes in its own run (rules C9, C12, C15, and C21).
3. **Data writes.** These are `setValue`, `setEnv`, every file write (`writeFile`, `unlinkFile`, `mkdirFile`, `rmdirFile`, `moveFile`, `renameFile`), `deleteMessage`, and `terminate`. Each is one fenced transaction that runs no code of the target (rules C16, C17, and C22).
4. **Message writes.** These are `injectMessage` and `updateMessage`. Each runs the target's message hooks inside the caller's call (rule C23).
5. **Direct invocation.** This is `invokeTool`, the lifecycle tools included. It starts a direct run on the target, which serves the caller (rule C24).
6. **Session members.** `stopSession` rejects as rule 28 says, because the package documents it as throwing "if called outside an active execution context", and a relayed handle has no execution. `notifyParent` and `setStatus` act as the target toward its own parent (rule C25).

`emit` does nothing. The members that arrive with M4, M5, M7, and the Users page reject on a relayed handle as on every handle. A relayed handle offers what a handle at rest on its target offers. The rules of this section add the source's secrets, the caller's deadline and depth, and the chain.

**The value.** One value, `Authority`, carries what every crossing reads. `cross` makes it for one target, so a control bound to it cannot act on another thread (finding 9 of the design review of `56df693`). It holds these facts.

- `chain`, the write origins the handle was reached through, outermost first, each with its thread id. Its last link is the origin of the state or handle that crossed. The fence of every write through the handle reads it (rule C7), and every member checks it before it runs (rule C14).
- `secrets`, the live secret set of the outermost source. It is that same object and never a copy, so a secret the source learns after it took the handle is still covered (rules C9, C17, C18, C22, and C28).
- `writer`, the code that holds the handle: its thread, its definition, the tool whose state it is when it is a tool, and the names it classifies secret (rule C20).
- `deadline`, the earliest deadline of the callback of the code that holds the handle, or none (rule C26).
- `depth`, the hook write depth of that code's write call (rule C27).
- `terminated`, the target's termination time as `cross` read it, or null (rule C19).

The value of `08f04af` had six facts. Two of them are still left out.
- `flowId`. A handle acts on its target as an external caller (rule 28), so its flow is always null. Only a direct run has a flow, and it is the run's own (rule C24).
- `refusal`. A handle holds while every link of its chain holds, and each link's origin already answers that by today's rules (ownership decision 6).

`deadlineNanos` and `depth` come back as `deadline` and `depth`. They reach only the target code that a crossing runs, never a local boundary, and admission ends them (rule C12).

C2. **The settings a run reports with are a fact of the tree, not of a handle.** The supervisor holds one entry per tree, keyed by the tree's root thread, with the settings of the command that sent:
- the observer and `onHold`;
- the caps, the provider, and the tool time limit;
- the printing secret set;
- the loggers, and the console those loggers write to.

Every run the supervisor starts in a tree reads that entry as its claim commits, with no yield between them, and a sender's reclaim after a wait is such a claim. A run's warnings go to the loggers of the entry it claimed with, and to the console those loggers write to, which the entry also holds, because Effect's console loggers read it from the fiber that logs (recheck finding 9). The one exception is the claim a human send makes in its own admission, which reports with the send's settings (rule C3). `childOutput` labels the entry for the run's own thread. So a run that an admission through a relayed handle starts reports to the command that is current when it starts, not to the command whose run took the handle. A direct run on another thread is such a claim too (rule C24). A run learns into the printing set of the settings it claimed with, and its events, its errors, and its hold text go to that same entry's observer and `onHold`. So the set a run learns into is the set its output is redacted with (finding 11). The fence reads no setting, and no admitted text is redacted with one.

C3. **Only an admitted human send replaces a tree's settings, and it does so at its commit.** `send` passes its settings to its admission. The admission's transaction commits, and in the same step, with no yield and no interruption between them, the supervisor installs the settings as its tree's entry. So no other claim in this process reads the entry between the commit and the install. An entry is keyed by its send's queue sequence, and an install replaces only an entry with a lower one, so an older send never replaces a newer one (finding 10). The claim that the send makes in its own transaction reports with the send's settings, which are the ones just installed. The supervisor then attaches the claimed run, and only after that calls the send's `onAdmitted`. A throw from `onAdmitted` is logged, redacted with the send's printing set, and changes nothing, because the entry and the claim are durable and the run is attached (finding 10). A send that admission refuses, for an invalid option or a terminated thread, changes nothing. Only an admitted send clears the stop flag that a first Ctrl-C sets (ownership decision 5). Every other caller that opens a tree registers the tree with the supervisor's defaults when it has no entry, and never replaces one. These are a control, `stateAtRest`, and a takeover.

### Who builds it

C4. **`execution/authority.ts` is the only module that makes an `Authority`, and it has one builder.** `cross(source, target)` takes the code that asks for a handle and the target thread. The source is a local state, a relayed handle, or a lifecycle call's tool context. Each of them has:
- a thread and its own write origin;
- a chain, when it has one;
- its live secret set;
- its deadline and its write call;
- its writer.

The new chain is the source's chain followed by the source's own link. When the source is a relayed handle, the secret set, the writer, the deadline, and the depth are the handle's. Otherwise they are the source code's own. `cross` reads the target's row once, for its termination (rule C19) and its agent. It learns the target's classification into the secret set, meaning the target's thread secrets and the values and secret names its sides declare, so redaction through the handle only widens. It reads the definitions as loaded and prepares no side, so it converts no schema, and a tool or a model that no longer resolves drops no other declaration. A definition is the project's own code, as its module's top level is, so a getter in it may run here, with no deadline, as it would in a run of the target (known limit below). The registry's secrets are already in the set, because every source's own setup learned them (finding 5 of the design review of `56df693`). `cross` resolves no hook and runs no code of the target. A hook resolves only when a write that runs it is made (rule C23).

`originOf(authority)` makes the `WriteOrigin` the store reads:
- its kind is `handle`;
- its flow is null;
- its termination snapshot is the authority's;
- it has expired when any link of the chain has;
- it carries the chain.

`Authority` is a class whose fields are ECMAScript private fields. TypeScript types such a class nominally, and an object spread copies none of those fields. So a value that `cross` did not make, or a spread of one with a field replaced, does not type-check as an `Authority` (finding 12). A direct run on another thread takes its chain, set, deadline, depth, and writer from an `Authority`, never from loose fields (rule C24). The builders `root`, `external`, and `enter` of `08f04af` are not built. Each served a local boundary whose lifetime stays as it is. No lint rule is added. The crossings probe lists every site that builds a chain, and review reads it.

Since M3b-6c an `Authority` holds no fact that a call changes. The declarations a call classifies with, its liveness, and its deadline span belong to the call's context (rule C39).

C5. **Each crossing derives its value in one call.**

| Crossing | Its authority |
|---|---|
| `getChildThread` and `getParentThread`, on a state or a handle | `cross(state, target)` |
| The child handle of `after_subagent_created` | `cross` of each hook call, so its last link ends with that hook call, and with the lifecycle call before it (rule 19) |
| `subagent_message`, and a create-or-continue's message (rule 16) | `cross` of the lifecycle call's tool context, consumed by the admission (rule C9) |
| A target hook that a relayed message write runs | None of its own. It gets a local state of the target, bounded by the handle's chain, with the target as its writer (rules C20 and C23) |
| A direct run that a relayed `invokeTool` starts | The handle's authority, which the run's call takes whole (rule C24). The tool's state is a local state of the target, bounded by the chain, with the target as its writer (rule C20) |
| A create's first entry (rule 17) | None. It commits in the create's transaction, fenced on the lifecycle call's own origin, under the admission policy of rule C9 |
| A child's delivery, notification, or `status_text` | None. The child run's settlement writes it under rule 43, with the admission policy of rule C9 and the child run's own set |
| A human send, a CLI command, an endpoint | None. Each is external, as today |

C6. **An execution owns one secret set, which its initialization shares.** The `Execution` holds the set. Its initialization, its steps or its direct tool, and every callback inside it redact with that one set. For a direct run at rest, it is linked over the direct call's set and the printing set of the settings the run claimed with. That holds for a direct run on another thread too, where the call's set is the authority's (rule C28). Otherwise it is the printing set of the settings the run claimed with, or a fresh set when they give none. So initialization and the run redact with one set, as they share one `state.context` (`docs/design/sides-and-turns.md` rule 6, third recheck finding 6).

### Where it is applied

C7. **The fence reads the chain.** Every store mutator that commits an effect user code asked for takes a `WriteOrigin`. For a write through a relayed handle, which is any member of kinds 2 to 4 of rule C1 or of rule C25, that origin is `originOf(authority)`. For a write by target code that a crossing runs, it is that code's own origin, whose chain is the crossing's. `database.fence` checks the target and every link of the chain at commit. A link whose flow no longer owns its thread, or whose origin has expired, refuses the commit with `HandleExpired` (rule C30), and the transaction changes nothing. The runtime's own transitions commit nothing user code asked for, and take a flow id: claim, take, complete a turn, release, and recover. A write within one thread takes its state's origin, as today.

C8. **Deleted.** It fenced a settlement's session action on the chain of a direct run that a relayed handle started. Rule C31 replaces it. A session action is checked when code asks for it, and no settlement reads the chain.

C9. **One policy per payload kind, applied where the payload crosses, to the payload the store keeps.** One function applies the policy. The supervisor's admission (`admit` in `ThreadSupervisor.ts`) calls it below every `ThreadState` method and lifecycle call that admits. The settlement that writes a delivery calls it too, as do the relayed members of rules C23 and C24, at the call's check and at commit (rule C40). It takes the payload's kind, the payload, and the source's live set. It reads the payload once into inert data before the store's transaction, and a relayed member does so in the call itself, before its first suspension (rule C36). The transaction applies the policy to that data with the set as it is at the commit, and that result is what the store keeps. For a crossing, that set is the full set of rule C36, read inside the commit's transaction over every thread of the crossing (rule C41). So no getter, class instance, or later change to the caller's object can make what is stored differ from what was checked (finding 16). No path stores a crossed payload without it.

- **A message from code.** These are:
  - `queueMessage` on any handle;
  - `subagent_message`;
  - a create's first entry;
  - a delivery or a notification;
  - the draft of a relayed `injectMessage` and the patch of a relayed `updateMessage` (rule C23).

  Its content, its metadata, and the display fields of its attachments are redacted with the live set. Nothing is refused for a secret.
- **A human's message.** `send` stores the text as the person typed it, because a canonical human message keeps its original text (`docs/design/secrets.md` section 3.5, rule 5). The final check redacts it from every request.
- **Tool arguments.** These are `queueTool` on any handle, and a relayed `invokeTool` (rule C24). The policy refuses with `SecretInArguments` when any string or key of the encoded arguments contains a value of the live set, and its message prints no value (ownership decision 10 of the M1-6 round). The package types `queueTool` as returning `void`, so it runs its admission in one synchronous step and the refusal throws synchronously.
- **An agent entry.** This is `runAgent` on any handle. It holds only a qualified name that the registry resolved and no text from the caller, so no policy applies (rule C21).
- **Data.** These are a relayed `setValue`, `setEnv`, and file write. The policy refuses with `SecretInValue` (rules C17 and C22).
- **An identifier.** This is a key, an env name, a message id, or a file path that a relayed member takes, and every path the file store builds from one. Whatever the member's kind, an identifier that holds a secret is refused with `SecretInValue` and never redacted, because a redacted identifier names another object (rule C36).

The upward texts of a close (rule 43) are messages from code, and their live set is the child run's.

C10. **Deleted.** It gave every user-code boundary, local ones included, its deadline from an authority. Rule C26 gives a deadline only to the target code that a crossing runs. Every local boundary keeps today's deadline, inherited within one thread (`docs/design/secrets.md` section 5.3).

C11. **Deleted.** It redefined when every authority ends, and so changed local runs. A handle lasts as long as every link of its chain, and ownership decision 6 already sets each link's lifetime (rule C14). Rule C29 adds the one thing a direct run on another thread needs beyond that: an abort of a flow in its chain aborts it.

C12. **Admission ends every fact of the value.** An entry that a crossing admits is redacted or refused by rule C9 and fenced by rule C7 in the admission's transaction. Nothing of the authority is stored with it.
- The chain ends, so the flow that takes the entry is not bound by the handle.
- The secret set ends, so the run that takes the entry redacts with its own set (rule C6).
- The deadline and the depth end, so queued work runs with fresh budgets at depth 0 (`docs/design/secrets.md` section 5.2, the `queueMessage` row).
- The run reports with its tree's settings at its claim (rule C2).

The entry keeps only data: its text, `wake`, and its provenance (rule 23). The provenance names the chain's last link. That link is the thread whose state or handle crossed, which is the immediate source and not an ancestor (finding 13, and rule C20). An admission through a relayed handle sets `wake`, as the runtime's own admissions in ownership decision 6 do.

C13. **Retired by M3b-6.** In M3b-1 every method that rule C1 refused rejected with `RelayedHandleUnsupported` (`code: "relayed_handle_unsupported"`). After M3b-6a only `invokeTool`, `injectMessage`, and `updateMessage` still do. M3b-6b deletes the error. The number is not reused.

C14. **Every member of a relayed handle checks its chain first.** A member rejects with `HandleExpired` once any link of the chain has ended, as a local handle does once its callback ends (ownership decision 6). This covers every read and every write. Before it reads an argument, a member checks the chain that this process knows, in memory. So a handle lasts as long as the callback that took it, and a handle taken through another handle lasts no longer than that one. A write checks the chain again at commit (rule C7). A method that returns a Promise then reads its arguments into inert data (rule C36) and waits for the store gate, so it waits out a connection that another transaction holds. After the gate, it checks the chain in the store, which finds a link that another process recovered. An expiry found there discards what the call read. The gate starts the call and makes its context (rule C39). In the same transaction it reads the identity of every thread of the crossing, which gives the call's declarations (rule C41). A property, or a method the package declares synchronous, cannot wait. While another transaction in this process holds the connection, it stops the gate before the gate runs a statement and checks only the chain this process knows (recheck regression 1). The first read of `children` is itself a synchronous registry read on every handle, so while another transaction holds the connection it throws.

C15. **`queueTool` and `invokeTool` through a relayed handle check `uses`.** Before it admits or claims, each checks the target against the `uses` list of the writer's tool (rule C20), as on the writer's own thread (Tools section 2.1, `queueTarget` in `tools.ts`). The tool name resolves on the target thread, in its current agent's namespace, because the tool runs there. Each `uses` entry resolves in the writer's own namespace, which its loaded definition carries. A target outside the list makes `queueTool` throw `QueueRefused` synchronously and admit nothing. It makes `invokeTool` resolve to an error result and claim nothing, as a local `invokeTool` does (`DIVERGENCES.md`, "invokeTool and a target outside uses"). The direct run checks again, after its claim, against the very callable it dispatches, which its claim fixed (rule C32). So a handoff on the target between the call and the claim cannot dispatch a callable that the check did not see. A refusal there returns the same error result, and the run settles without entering a tool. A writer that is a hook, a handler, or an endpoint has no tool, so no `uses` list applies, as on its own thread (finding 4).

C16. **`terminate` through a relayed handle is fenced on its chain at commit.** It is an effect that user code asked for, not a runtime transition. `RunStore.terminate` checks `originOf(authority)` in the transaction that marks the thread, so a hook or a tool that ended before the commit terminates nothing (finding 12). A target that is already terminated returns its timestamp and writes nothing, after the same fence, so an ended chain gets its refusal. The cascade of ownership decision 3 commits in the same transaction under the same fence. After the commit, the runtime cancels the target's local run, a direct run that serves another thread's code included (rule C29).

C17. **`setValue` through a relayed handle refuses a value that holds a secret of the source.** Spindle encodes the value once, in the call, and checks the key and every string and key of the encoding against the full set at commit (rule C36). It writes that encoding, fenced on the chain at commit. When one of them contains a secret, it refuses with `SecretInValue`, whose message prints no value, and writes nothing. It refuses rather than redacts, for three reasons.

- A key-value value is data that code reads back, as queued tool arguments are. A redacted value would change what the target's code acts on while the writer believes it wrote the value. Ownership decision 10 of the M1-6 round refused queued tool arguments for the same reason.
- The spec's way to give a child a secret is `scopedEnv` (rule 46), which marks the value secret on the child. A key-value copy would carry the value with no mark, so the child would store it and send it in plain text.
- A later version can relax a refusal into a write without breaking code. It could not turn a redaction into a refusal.

The rule covers both directions. A child that reports through its parent's key-value store, as Subagents section 6.4 suggests, cannot carry one of its own secrets up with the result. A value with no matching string is written as it is. `setValue` on a thread's own handle is unchanged. Rule C22 applies the same policy to `setEnv` and the file writes.

C18. **A value read with `env()` through a relayed handle joins the caller's live set.** `env`, `envType`, and `instanceEnv` resolve on the target with the classification of the target's current agent. Each call classifies with the declarations its own gate fixed (rule C41). So after a handoff that declares a value secret, the next read through a retained handle learns it (finding 4 of the design review of `56df693`). A value the target classifies as secret is added to the authority's set before the read returns. The code that read it then redacts it in every text that passes through redaction:
- a message it writes or queues on its own thread;
- every admission;
- a tool result;
- a log line.

A key-value value and a file's bytes are stored as written on a thread's own handle, so a secret the reader copies into its own key-value store or files stays in plain text there. Through a relayed handle, rules C17 and C22 refuse it. A read writes nothing and is not fenced at commit, but it rejects once a link has ended (rule C14). It is a rule because the set must be the outermost source's own object, never a copy. Rule C28 extends it to every value that target code learns.

### The new rules of M3b-6

C19. **A relayed handle snapshots its target's termination.** `cross` reads the target's `terminated_at` with the row it crosses to, and `originOf` carries it as the origin's `terminated`. So ownership decision 9 holds through a handle as it holds on a local one. An `injectMessage` into a terminated target commits only through a handle whose snapshot equals the stored termination, which is a handle taken after the termination. A handle taken before it is refused with `ThreadTerminated`. Every other write to a terminated target is refused whatever the snapshot (finding 14).

C20. **The writer is the code that holds the handle, and target code is a new writer.** M3b-1 read three facts from one chain. Each now has its own owner.

- **The chain** is every origin whose end ends the authority, outermost first. The fence reads it (rule C7).
- **The provenance source** is the chain's last link, the thread whose state or handle crossed. `forwarded_from` and `subagent_id` name it (rule C12).
- **The writer** is the code that holds the handle: its thread, its definition, its tool when it is a tool, and the names it classifies secret. Its tree supplies the paths of attachments that cross (rule 50, M3b-4a decision D3). Its names classify what it writes (rule 43). Its definition resolves the agent of `runAgent` (rule C21). Its tool's `uses` list governs `queueTool` and `invokeTool` (rule C15).

`cross` from a relayed handle keeps the handle's writer. `cross` from a local state takes that state's own. Target code that a crossing runs, a hook of a relayed message write or the tool of a direct run, gets a local state of the target. Its chain is the crossing's chain, so it ends with the caller (rules C7 and C29). Its writer is the target, because the code is the target's. So when that code crosses again, its attachments resolve in the target's tree and the target's names classify its text, while the fence still reads every link back to the first caller (finding 13).

C21. **`runAgent` through a relayed handle admits an agent entry.** The name resolves in the namespace of the writer's definition, which `Authority.writer` carries for a tool, a hook, or a handler alike, as `runAgent` on the writer's own thread does (`DIVERGENCES.md`, "runAgent on a thread"), and the entry stores the qualified name. The admission works as follows:
- it is fenced on the chain at commit (rule C7);
- it holds no text, so no secret policy applies (rule C9);
- it sets `wake` (rule C12).

The caller never waits for code of the target:
- An idle or failed target is claimed in the admission's transaction for its start obligation, as every admission claims (ownership decision 6). Its run is attached and runs in its own flow, which no fact of the authority bounds (rule C12).
- A running target keeps its flow. That flow takes the entry in queue order and switches its run-scoped agent there (`docs/design/sides-and-turns.md` rules 56 to 59).

The target's stored agent does not change. A terminated target refuses the entry with `ThreadTerminated` and stores nothing. Once the entry commits, the caller's abort, termination, or end does not touch it (note 17).

C22. **A data write through a relayed handle stores no secret of the source as plain data.** `setValue` (rule C17), `setEnv`, and the file writes store data that the target's code reads back. Each reads its arguments into inert data in the call, before its first suspension (rule C36). Each checks them with the full set at commit (rule C36), and refuses with `SecretInValue`, printing no value and writing nothing. Every identifier is checked whatever the value's type (rule C36).

- **`setEnv`.** The name is an identifier, stored in the `name` column of every row the walk writes, so it is always checked. The value is checked only when its row would be stored as `text`. That happens when the caller passed `type: "text"`, or passed no type for a key whose stored type is `text` (the package's `SetEnvOptions`). A value stored `secret` is written, and the target classifies it secret from then on. A value written as `secret` joins the authority's live set, as a local `setEnv` learns its row. The walk of rule 48 runs from the target, in the same transaction and under the same fence.
- **File writes.**
  - `writeFile` copies its bytes in the call, as a local `writeFile` does (`docs/design/thread-files.md`, writing rule 1). It checks its data, either a string or bytes read as UTF-8, its MIME type, and every string of its metadata.
  - Every path is an identifier: the path of each of the six writes, the source and destination of `moveFile`, and the new name of `renameFile`. So are the paths that the store builds from them at commit: the canonical path, each parent directory it creates, and each path it rewrites below a moved directory.

  Each write is one transaction of today's file store, fenced on the chain.
- **`deleteMessage`.** Its message id is an identifier. It stores nothing else. It is fenced on the chain and keeps ownership decision 8, so a message that holds an open call of a running flow cannot be deleted.

A terminated target refuses each of these writes (ownership decision 9).

C23. **A message write through a relayed handle runs the target's hooks inside the caller's call, as an external write.** `injectMessage` and `updateMessage` keep the target's pipeline (Hooks sections 4.1 to 4.4) with four differences. Each is a fact the crossing carries.

1. **Redacted once, before the first target hook.** The draft's content and metadata, and an update's patch, are read once in the call (rule C36). The call's check redacts them with the full set it reads, and refuses a classified update id, before any authored code runs (rule C40). Every target hook receives that projection and what earlier hooks returned, best effort (rule C36). The pipeline then runs as today, and redacts what the hooks return with the target code's set (rule C28). The own commit redacts every persisted field again with the full set at commit (S5), and refuses a classified id (rule C36). A thread's own writes keep today's order, so a thread's hooks still see its own text (finding 5, third recheck finding 1).
2. **The target's agent hooks.** The hooks are the target's at-rest set, which is its current agent's `hooks` (rule 57, M3b-5 decision D2). The call reads them when it starts (rule C32), whether or not the target is running. The write joins no flow of the target. Its origin has a null flow (rule 28), as an endpoint's write would.
3. **The caller's deadline and depth.** Each hook runs with the deadline of rule C26, at one more than the authority's depth (rule C27).
4. **Provenance and role.** An injected message keeps the role the caller gave. It carries the provenance of rule 23 from the chain's last link, as a relayed `queueMessage` does (rule C12). An update adds no provenance. `InjectMessageInput` and `MessageUpdates` carry no attachments, so nothing crosses under rule 50.

The write commits under `originOf(authority)`, with the termination snapshot of rule C19. Each hook's own writes are local writes of the target, bounded by the chain (rule C20). An abort of a flow in the chain interrupts the hook that is running, as it interrupts any callback of that flow. The call resolves if and only if its own insert or update committed, and every commit made before the abort stands (rule C38). The target's abort or settlement does not touch the write, because the write is not in the target's flow. A target terminated before the commit refuses it, unless rule C19 lets an injection through. When the termination is already stored, the refusal comes before any target hook runs (rule C38).

C24. **`invokeTool` through a relayed handle starts a direct run on the target, which serves the caller.** The run is the direct run at rest of `docs/design/sides-and-turns.md` rules 41 to 53. It claims the target with `claimDirect`, and runs with the agent-level hooks and scope of the target's current agent (rule C32). It differs from a local direct run at rest only in what it takes from the authority.

- **A claim never waits.** A running target rejects with `ThreadBusy`, and a terminated one with `ThreadTerminated`, before any code runs. Each hop claims one more thread, and a hop that would claim a held thread fails at once. Recursion through `invokeTool` is bounded by the number of threads, because no two direct runs in one chain can hold the same thread. Recursion through message hooks is bounded by rule C27. A blocking lifecycle call inside the run does wait, and rule C34 refuses one that would wait on its own caller.
- **The arguments are tool arguments.** They are read once in the call (rule C36). The call's check refuses them with `SecretInArguments` before the claim when any string or key holds a value of the full set it reads (rules C9 and C40). Target code receives them as taken, best effort (rule C36). After the claim, the commits that store them check them again in their own transactions: a handoff's commit of `threads.arguments` checks the original arguments it stores, with its recipient's declarations, and a lifecycle call's create redacts every row it derives with the full set it reads, under rule 17's policy (rules C40 and C41). A refusal at the handoff's commit ends the run before the handoff commits. The call fails as it would before the claim, and the run settles `idle` with `direct_tool`. So no secret of the source is stored by the run's handoff or create, even one classified while the run initialized or the handoff validated (finding 6).
- **`uses`.** The target is checked against the writer's tool's `uses` list (rules C15 and C20).
- **Lifecycle tools** run with the code view of the run's side on the target (rule 11). So a parent's code can create and message grandchildren through a child's handle. A blocking create inside the run keeps its wait in the run's flow. The run's settlement, recovery, or the call's own expiry deletes that wait (rules 35 and 37, ownership decision 2), so no wait is left without an owner (finding 8).
- **Pending from the call.** The call is pending on the caller's flow, when the caller has one, from the call itself (M1c-4 decision 3). So the caller's settlement waits for the run (ownership decision 5), even when the caller did not await it.
- **What it takes from the authority.**
  - its deadline (rule C26);
  - its write depth (rule C27);
  - its chain, with the target as the writer of its code (rules C7 and C20);
  - its secret set, linked over the authority's (rule C28).

  An abort of a flow in its chain aborts it (rule C29).
- **Initialization.** A target that still owes its initialization (ownership decision 7) is initialized by the run before its tool, as any claim of it would be. Initialization borrows nothing from the call (rule C35). It writes under the run's own flow and keeps its own `HookTimeout`. So a caller's expiry cannot become the target's start failure, and an abort from the chain ends it as an abort, which leaves the start obligation for the next claim. The call's chain and depth start to apply once `initialized_at` commits. The deadline runs from the invocation, pauses for an initialization that actually runs, and is tested again when it returns (rule C42). So a call can return after the caller's deadline by up to initialization's own limit.
- **What returns.** The run's `ToolResult` crosses back under rule C37, and reaches the caller only through the receipt of rule C43. Its text is redacted with the full set at the run's publication and again at the receipt. Its references are copied into the caller's tree, and the caller gets references to the copies. An item that cannot cross is dropped with a note, and the result keeps its status.
- **Settlement** is a direct run's.
  - The run settles `idle` with `direct_tool` and releases its claim.
  - Entries admitted above its watermark start afterward, and a start obligation it left pending is claimed again (ownership decision 6).
  - It takes part in no session (rule 1), so it pauses none. It closes one only through a session-terminal action its own code asked for, and only at an owner settlement (rule C31).

C25. **`notifyParent` and `setStatus` through a relayed handle act as the target toward its own parent.** A relayed `notifyParent(content)` queues the silent message of rule 40 on the target's parent, as the target, with `subagent_id` naming the target. A relayed `setStatus(status)` writes the target's `status_text` (rule 41). Each one:
- is fenced on the chain at commit;
- is redacted with the full set at commit (rule 43, rule C9, and rule C36);
- is checked by the one `signalProblem` of rules 40 and 41.

On a root target, each resolves and writes nothing. On 2026-12-02 the lead kept a relayed `setStatus` refused, because `status_text` is the child's own report. On 2026-12-04 the lead allowed both, to match the spec (question 1).

C26. **A crossing's deadline is the deadline of the code that holds the handle.** `cross` takes the deadline from one of these sources:
- the deadline of the source's callback: its hook call, its tool callback, or its prompt callback, whichever is earliest;
- the handle's own deadline, when the source is a relayed handle;
- none, when neither gives one.

Every boundary of target code that a crossing runs takes the earlier of that deadline and its own limit, as a nested hook or tool does within one thread (`docs/design/secrets.md` section 5.3, rules 2 to 5). These boundaries are:
- each target hook of a message write;
- in a direct run, the tool's lookup, its required variables, its argument validation, the tool itself, and every hook and nested tool it starts.

A boundary whose deadline has passed is not entered. Initialization keeps its own limit (rule C35). Admission ends the deadline (rule C12). No local boundary changes (finding 15, third recheck finding 5). Rule C42 bounds the waits the runtime owns between these boundaries, as one span per call.

C27. **The hook write depth crosses.** `cross` takes the write depth from one of these sources:
- the write call of the source code;
- the handle's depth, when the source is a relayed handle;
- 0, when neither gives one.

A target hook of a relayed message write runs at that depth plus one. The writes of a direct run's tool keep that depth, as a direct call from a hook does (`docs/design/sides-and-turns.md` rules 39 and 47). So `NestedWriteLimit` bounds a chain of hooks that write back and forth between threads, as it bounds one within a thread. Admission ends the depth (rule C12).

C28. **Target code redacts with a set linked over the source's live set.** A crossing that runs target code gives that code one set, and a value either side learns joins both.

- The hooks of a relayed message write take the authority's live set itself, with the target's names, and learn into it. The set already holds the target's classification (rules C4 and C32).
- A direct run's one set (rule C6) is linked over two sets: the authority's live set, and the printing set of the tree's settings it claimed with. The run's setup learns the target's registry secrets, rows, and declarations into it, as a local direct run at rest links its call's set (`56df693` finding 6).

So a secret the run reads is redacted in what it writes on the target and in what it prints (finding 11). The result is redacted at return (rule C37), so the caller does not depend on its set to protect a value the result holds. Redaction only widens. No crossing removes a value from any set.

C29. **A direct run on another thread lives no longer than the flows of its chain.** An abort of any flow in its chain aborts the run, whatever caused it:
- the supervisor's abort;
- a terminate of that flow's thread;
- an orderly exit.

The run then follows ownership decision 5 and M1c-4 decision 4, as any aborted run does. Its deadline (rule C26) ends it, at the latest, when the code that holds the handle would have timed out. A link can also end because its callback returned without awaiting the call. Then the run's writes are refused at commit (rule C7), as rule 27 does for a local direct run at rest, and the caller's flow still waits for the run (rule C24). So a caller's abort never waits on a run it cannot reach (finding 1).

C30. **A link's end is the caller's expiry, never the target's loss.** The fence reports a link whose flow no longer holds its thread, or whose origin has expired, as `HandleExpired`. `FlowEnded` names only the thread a write targets, when the writer's own flow lost that thread. So when a link refuses a direct run's write, the call fails the way an expired handle fails it. The run does not settle as a lost run, does not fail its prompt as lost, and does not skip its release. Recovery and the runtime's transitions read only the target's own flow (finding 2).

C31. **A session action through a crossing is accepted when code asks for it, and the transaction that settles the run decides whether it commits.** Code that a direct run runs on the target may call its own state's `stopSession`, `notifyParent`, or `setStatus`, which act on the target's own session.

- **Acceptance.** Each call checks its state's chain in the store when it is called, as a relayed member does after its gate (rule C14). So a link whose flow another process has recovered is found before this process polls. A call made after a link ended rejects with `HandleExpired` and records nothing. `notifyParent` and `setStatus` commit then, fenced on the chain (rule C25). An accepted `stopSession` is recorded on the run, once. A later expiry of the caller does not withdraw it, and nothing records it again. A state with no chain keeps today's check in memory.
- **Two outcomes.** A direct run's end has two outcomes, each with its own rule. The **tool result** is what the caller's call returns. The **session disposition** is what the settling transaction writes to the target's session (rule 1). Neither is derived from the other.
- **Who settles.** One transaction settles the run, and the disposition is computed from the facts that transaction holds.
  - In an **owner settlement**, the run's own flow settles itself: it ends normally, it is aborted by its supervisor or by a flow of its chain (rule C29), or the process exits in order. That transaction carries the run's recorded action, so an accepted `stopSession` closes the session.
  - In a **displacement**, another transaction settles the target first: a terminate, or a recovery after the run's process died or another process took the target's flow. That transaction has no access to the run's memory, so it carries no action. A direct run takes no part in a session (rule 1), so a displacement leaves the session as it was. Termination and recovery keep the dispositions and deliveries that ownership decisions 3 and 4 give them.

| How the run ends | Tool result | Session disposition |
|---|---|---|
| The tool returns | The tool's result, crossed back by rule C37 | Owner settlement. An accepted `stopSession` closes the session. Otherwise it is unchanged |
| The run is aborted by its supervisor, by a flow of its chain, or by an orderly exit | `notRun` before the tool entered, else the aborted error result. Settles `idle` with `aborted_by_user` or `aborted` | Owner settlement. An accepted `stopSession` closes the session |
| The target is terminated | The terminated error result. Settles `idle` with `aborted` | Displacement. The session is unchanged. The thread reads `terminated` |
| Another process takes over the target's flow | The lost error result. Settles `failed` with `execution_lost` | Displacement. Recovery closes nothing for a direct run |
| The process dies | None. The caller ran in the same process and died with it | Displacement by the next recovery, `failed` with `execution_lost`. It closes nothing |

The design review of `32f65aeb` ran both owner settlement and termination on Node and Bun, and found this split in today's code (its problem 10). An abort after an accepted close returned the aborted error result, settled `idle` with `aborted_by_user`, and closed the session. A terminate after the same close returned the terminated error result, settled `idle` with `aborted`, and kept the session. The table makes that the specified behavior. A settlement never reads the chain, so the end of a link changes neither outcome (finding 3, third recheck finding 4).

C32. **A crossing reads its target's agent when each call starts.** A relayed handle is not bound to the target's agent. Each call that runs code reads the target's current agent and runs that agent's code. For a message write that is its hooks, of the agent current when the write prepares them after its check (rule C23). Hooks belong to the thread's agent, so a handoff between the gate and that preparation runs the new agent's hooks, not those of the agent the gate identified. For a direct run it is the tool, the scope, and the hooks, which the run's claim fixes (rule C24). The call's check classifies with the agents its gate identified on every thread of the crossing, and a commit or the receipt adds the agents current in its own transaction (rule C41). On the source side, a handoff in the run that took the handle ends that link, as today, and the handle ends with it (finding 9).

C33. **`after_subagent_created` sets no order on its child's start.** The child's start obligation is durable from the creation commit (ownership decision 6), and any claim may take it from then on. That includes:
- the wake that the creating process sends after the commit;
- the control poll of any supervisor that has the tree open;
- an admission that claims the idle child;
- the restart that follows a direct run's settlement.

The hook runs on the parent after the same commit, in the order M3b-1 built. A create wakes its child and then runs the parent's hooks. A root announces its immediate children and then wakes them. Neither order is a guarantee, because the poll can claim the child while the hook runs. So the hook's handle meets the child in whatever state it is in, and each member behaves as on any target (rule C1):
- a data write or a message write lands whether or not the child runs;
- `invokeTool` runs when the child is idle, and rejects with `ThreadBusy` when the child runs.

**Initialization orders the child's own runs, not writes from outside them.** No run of the child takes an entry or a turn before `after_thread_created` (ownership decision 7), and a direct run initializes its target first (rule C35). A message write runs the child agent's at-rest hooks outside any run of the child (rule C23). So it can run before `after_thread_created`, as an external injection into an uninitialized child does today. Hooks section 1.1 places `after_thread_created` "before execution", and a message write is not an execution of the child.

**Decision D13 is withdrawn.** It said that the hook runs before its child is woken. The design review of `32f65aeb` showed that the root path, which M3b-1 cited as already meeting it, does not (its problem 3). One control poll tick initialized the child while the root's announcement was still open. Holding the order would need these things:
- a reservation that every claim path honours: the poll, an admission, the restart after a direct run, and the wake of each recursive child;
- an exemption for the hook's own direct operation;
- a rule for a hook that fails or times out, or whose process dies;
- for a guarantee across processes, that reservation stored in SQLite.

Hooks section 1.1 asks for none of it. The hook runs "on parent after child thread creation" to "track or initialize child relationships". The cost is that a hook cannot count on reaching the child before its first turn. A project that needs state in place before the first turn can pass it in the create's arguments or its `scopedEnv`, which commit with the child (rules 17 and 46).

C34. **No call waits on a thread that already waits on the call.** Two kinds of call wait for a flow on another thread. A direct run's call waits for the run on its target (rule C24). A blocking lifecycle call waits for the session of its child that takes its entry (rule 16 and section 7). Three definitions decide when such a wait may begin.

- The **waiters** of a call are the flow it runs in and every flow of its chain. None of them can settle before the call returns. The run's flow waits for its callbacks, and each link's flow waits for the call that is pending from it (rule C24). A link with no flow, such as a hook at rest, waits on nothing and holds nothing.
- A thread **waits on** a flow F when the flow that holds the thread is F, or is a waiter of an unanswered blocking wait whose child waits on F. The holder of a thread is its `flow_id`. A blocking wait's row stores its waiters, so every process reads the same relation. An answered row is skipped, because its waiters are about to return.
- A call may begin to wait on a thread only when that thread waits on none of the call's waiters. The check reads the rows of the transaction that establishes the wait, under the write lock, so two waits cannot each pass it by missing the other.

Each call establishes its wait in one transaction.
- **A direct run** establishes its wait with its claim. A claim takes only a thread that no flow holds, and such a thread waits on nothing, so the claim always passes the check. A held thread rejects with `ThreadBusy`, as before.
- **A blocking wait** establishes its wait in the transaction of rule 31, which admits its entry and inserts its row. For create-or-continue, the thread is the live instance that this transaction selected (rule 16). A new child has no holder, so a fresh create always passes. When the check fails, the call returns an error result whose `error_code` is `subagent_wait_cycle` and whose text names the child and says that the child's flow is waiting on this call. The transaction commits nothing, neither the entry nor the wait row.

The check is exact in the case that looks conservative. A flow that holds the child and takes entries in queue order would take the new entry. But the wait is answered only when the session that took its entry closes, at that flow's settlement, and that settlement waits for the call. So the wait could never be answered.

The design review of `32f65aeb` found the cycle that a check at the claim alone misses (its problem 1). A persistent child's handler awaits `parent.invokeTool("subagent_create", …)`. The direct run on the idle parent continues the same child, and waits for a session that the child can open only after its handler returns. The child's flow is a waiter of that call, so rule C34 refuses the wait. A cycle can also pass through another blocking wait. For example, the child's flow waits on a grandchild. The grandchild's code reaches the parent through `getParentThread().getParentThread()` and starts the direct run, so the grandchild's flow is a waiter of the call. The relation follows the stored waiters of every unanswered row, so it finds that cycle too, in any process.

C35. **Initialization belongs to the child, whatever claimed it.** A run that claims a child that still owes its initialization (ownership decision 7) initializes it first. That is `after_thread_created`, the announcement of the child's immediate children, and the write of `initialized_at`. The work runs under the run's own authority:
- its writes, the marker included, are fenced on the run's own flow;
- its hooks take their own `HookTimeout`, at write depth 0;
- it redacts with the run's one set (rule C6).

A claim can lend its run the chain of a direct run, the caller's deadline (rule C26), and the caller's depth (rule C27). None of them applies until `initialized_at` has committed. This holds for every claim: the child's own wake, the control poll, a local direct run at rest, and a direct run on another thread.

So a start failure, which ownership decision 7 defines as a failure before the run takes an entry, is always the child's own. Its hook throws, fails to load, or times out on its own limit, or setup refuses its agent. A caller's expiry, the end of a link, or another process's takeover of a caller's flow cannot fail initialization, because initialization writes under no authority of the caller. An abort of the run is not a failure, whether it comes from its own supervisor or from a flow of its chain (rule C29). A displacement or a loss is not a failure either. Each of them leaves `initialized_at` and `start_failed_at` as they were. So the start obligation still holds, and the next claim runs the hook again, at least once, as ownership decision 7 says.

This changes one local fact. In M3b-1, a local direct run at rest initialized under the call's chain. So a hook that returned without awaiting its `invokeTool` made the fenced marker fail with `HandleExpired`. That turned the child's healthy start into a durable start failure, which the design review of `32f65aeb` reproduced (its problem 2). A caller's deadline already did not shorten initialization (decision D8 of the brief). Now the caller's chain does not bound it either.

C36. **Crossed data is taken at the call, and checked against the full set where it is stored, logged, or returned.** Rules C9, C17, and C22 to C24 apply a policy to what crosses. This rule says what that data is, which set it is checked against, and what is guaranteed where.

- **Taking.** A relayed member reads its arguments into inert data in the call, before its first suspension: strings, the JSON encoding of a value, and a copy of every byte buffer. Only the in-memory chain check of rule C14 comes before it. After that the caller owns its objects again, and nothing it does to them changes the crossing. So a caller that refills a buffer just after `writeFile` returns its promise does not change the stored file. That holds even when the write then waits for the store gate (`docs/design/thread-files.md`, writing rule 1).
- **The full set.** The full set of a crossing at a moment is the union of the authority's live set and every value classified, at that moment, on a thread of the crossing. The threads of a crossing are the threads its chain names and the target. The writer's thread is always among them (rule C20). A thread classifies its rows stored `secret` or transferred, and its text rows whose names the call's declarations for that thread name (rule C41). This is the definition that fix round 2 of #76 (F5) gave `pendingFiles` and that rule 43's upward writes use. It is taken over more threads.
- **Storage, logs, and returns are guaranteed.** Crossed data is never stored, logged, or returned to the caller with a value of the full set in it. Each of these happens in one transaction, a commit or the receipt of rule C43. That transaction reads the full set inside itself, as it is at that moment, and applies the payload's policy to what it stores or returns. Rule C40 lists these points. So a value classified while the call waited, on any thread of the crossing and through any other handle, is redacted or refused before it is stored or returned. A refusal there is the payload's own refusal, `SecretInArguments` or `SecretInValue`, and nothing commits.
- **Target code during a call is best effort.** Target code that a call runs receives crossed data as the call's check projected it, once, before any of that code runs (rule C40). That code is the target's hooks, a tool's schema and `execute`, a handoff target's `requiredSchema`, and a child's `requiredSchema`. The check uses the full set with the declarations the gate fixed (rule C41), and the projection keeps up with what the call itself learns (rule C28). Nothing reads the set again for each hook or each entry. A value classified by someone else after the check may reach target code.
- **Why target code is best effort.** The operator decided it on 2026-12-05, for three reasons.
  - The spec asks for less. Threads section 2.3, on `envType`, says only: "Values marked `secret` should be redacted from tool output and logs; values marked `text` may be displayed."
  - Code on one thread can already read the other thread's env in plain text (rule C18).
  - Target code is in-process code, which the trust boundary treats as trusted. It may have bugs, but it is not an attacker (`docs/design/user-code-at-the-edge.md`).

  Chasing values classified partway through a call into every entry of target code gave #79 and its design review blocking counts of 10, 9, 7, and 10.
- **The principle for reviews.** In-process code seeing a value is not a leak. Storing, logging, or returning it unredacted is. A finding that target code saw a classified value asks one more question: did the value then reach storage, a log, or the caller through a transaction of rule C40 that did not check it? If not, it is not a finding. What target code does with data it received is the target's own act under the target's rules. Its writes and its output redact with its set (rule C28), as on its own thread.
- **Identifiers.** An identifier is a caller-supplied string that selects the object a member acts on. These are:
  - a key, an env name, or a message id;
  - a file path, and every path the file store builds from one at commit;
  - a tool name.

  An identifier is checked at the call's check and at commit, like any crossed string. Whatever the payload's kind, an identifier that holds a value of the full set is refused with `SecretInValue`, and never redacted, because a redacted identifier selects another object. So a classified `updateMessage` id is refused before any hook runs when the call's check finds it, and at the update's commit otherwise. A classified `setEnv` name is refused before any row is written.

The live set alone missed two things, which the design review of `32f65aeb` found (its problems 6 and 7). It missed a value that another writer classified after the handle was taken. It also missed an identifier, which no policy read. And the async gate came before the copy of a buffer (its problem 8).

C37. **A result crosses back to the code that called.** The `ToolResult` of a direct run on another thread is data that leaves the target. It is a crossing in the other direction, whose receiver is the writer's thread (rule C20). It reaches the caller only after two steps. The run's publication runs after the tool returns and before the run settles. The call's receipt runs on the caller's side after that (rule C43).

- **Text.** Every string and key of the result except `status` and `attachments`, and every display field of each attachment, is redacted with the full set at the publication, and again at the call's receipt (rule C43). That full set holds everything the run learned, because the run's set is linked over the authority's (rule C28). So the result holds no value classified on any thread of the crossing. Whichever code later consumes it is protected, whatever state that code writes through and whatever set that state holds. Values the run learned still join the caller's live set (rule C28), for what the caller derives from them.
- **Files.** The result's `attachments` cross under the rules of section 11, as a close's result attachments do.
  - An `AttachmentRef` is resolved by its version in the target's tree, copied into the receiver's `/attachments/<uuid>`, and its display fields are sanitized with the full set (rules 50 to 52).
  - The receiver gets a reference that names its own copy. The copy commits in the run's publication, one transaction fenced on the producer's flow and the chain, which requires a writable receiver only when an item can be copied (rule C43).
  - Inline `ToolAttachment` bytes do not cross, as for every other crossing (`DIVERGENCES.md`, "No inline bytes cross to another thread").
- **One result after the tool acted.** The tool's effects on the target stand whatever happens to its result. An item that cannot cross is dropped from the result. That is an inline item, a missing path, a changed version, a directory, or an item that is neither a reference nor a file. The result's text gains one note that names each dropped item, as a close's delivery degrades (rule 39). The result keeps its own `status` and is never turned into an error, never retried, and never run again. When the fence refuses the copy because a link of the chain ended, the call rejects with `HandleExpired`, as any write through the handle does. The target's effects stand then too, and the run settles as it would have, `idle` with `direct_tool`, because a link's end is not the run's failure (rule C30).

A local `invokeTool` still returns its result as the tool produced it. A tool on the caller's own thread discloses nothing the thread does not already hold.

The design review of `32f65aeb` found two problems with D5, which returned the result as the tool produced it (its problems 4 and 5). Its guarantee covered only a consumer that wrote through the very state whose set the run was linked to. A second state of the same parent stored a child's credential verbatim. And a returned path named a file in the child's tree, so the parent could attach a missing file, or another file at the same path. D5 is reversed.

C38. **Cancellation keeps every commit made before it.** Every relayed member does its work as a sequence of steps. Each step is either a **commit**, one transaction fenced on the chain (rule C7), or a **run of target code**, a target hook or a target tool.

- **Its own commit.** A member's own commit is the one that does what the member names: the entry an admission admits, the data a data write stores, or the message that a message write inserts, updates, or deletes. Every other commit in the sequence belongs to the target code that made it, a hook's own write or a write of a direct run's tool. A direct run has no own commit. Its tool's writes and its return (rule C37) are commits of the run.
- **Cancellation.** A cancellation is the end of a link, an abort of a flow of the chain, a termination of the target, or a takeover of a flow. Each reaches the work at two kinds of point. It refuses each later commit at its fence, and it interrupts the target code that is running when it arrives (rules C23 and C29). Nothing undoes a commit. So every commit made before the cancellation stands, a hook's own writes included, and no commit is made after it.
- **What the caller sees.** A member resolves if and only if its own commit committed, and it resolves with what that commit stored. The commit's transaction decides that acknowledgement: the row or the file record as it stored it. Every field the crossed write set there was checked in that transaction (S5, T4, and rule C36). A field it did not set is the target's own stored data, which a read would return too (rule C1). So the acknowledgement is not projected again after the `after_*` hooks, and a value classified after the commit does not change it, as one classified after a receipt does not change a result. `invokeTool` has no own commit. Rule C31's table says what its run returns, and the receipt of rule C43 decides what its caller sees. A cancellation after the own commit ends the `after_*` hooks still running. The call still resolves, because its write happened, as a failing `after_*` hook leaves a local write in place. A cancellation or a refusal before the own commit rejects the call with its cause, which is `HandleExpired`, `ThreadTerminated`, or the abort. The target then holds none of the member's own write, but it may hold the commits of `before_*` hooks that ran. So a caller that sees a rejection knows that its write did not commit, and retrying it cannot duplicate a message.
- **Refused before any target code runs.** After its gate (rule C14), and before any authored code runs on its behalf, a member checks everything that the fence of its own commit checks, against the store. Authored code includes the target's hooks and the preparation of the target's sides at rest, which can run a sibling tool's Zod default factory. The check covers the chain, the target's termination with the snapshot of rule C19, ownership decision 8 for a delete, whether the object its identifier names exists, and the identifier policy of rule C36. A member that its own commit would refuse on facts already stored is refused there, whether or not the target has hooks, and no authored code runs. This is part of the call's check (rule C40). The fence runs again at commit for facts that changed while the hooks ran.

The design review of `32f65aeb` found the table below promising "nothing commits" for a message write after its insert had committed (its problem 9). It also found a stale handle running target hooks before its known refusal.

### The call context

M3b-6b gave each fact of a crossing an owner. For the facts that change while a call runs, that owner was the handle, `Authority`, which every call through the handle shares. The final recheck of `45746682` found seven problems, U1 to U7, and a Codex thread on #79 found one more case of U1 in a handoff. Each is one of four kinds:
- a value checked at one point and used at a later one (U1, U6, and the handoff case);
- declarations that one call read and another call replaced (U2 and U3);
- a wait of the runtime outside the deadline (U4);
- a return that skipped its fence (U5 and U7).

Rules C39 to C44 move every fact that can change during a call from the handle to the call, and define each of the four kinds once. The first kind is narrowed by rule C36: a value that is stored, logged, or returned is checked in the transaction that does it, and target code is checked once, before it runs.

C39. **Each call through a relayed handle has one context, and every check of the call reads it.** A **call** is one invocation of a member of a relayed handle, from its gate (rule C14) until it resolves or rejects. The gate makes the call's context. Nothing of it outlives the call except what the call committed and what its live set learned. The context holds:
- the handle's `Authority`. It now holds only facts that no call changes: the target, the chain, the writer, the deadline, the write call, the termination snapshot, and the live set, which is one object that only widens (rules C4 and C28);
- the identity of each thread of the crossing as the gate read it, and the declarations derived from those identities (rule C41);
- the call's liveness: its chain, a message write's termination condition on the target, and a direct run's producing flow (rule C44);
- the call's deadline span (rule C42).

The call's check (rule C40), each commit, and the receipt (rule C43) of the call read the context, and nothing on the handle that another call can change. The origin a call commits under is made from its context, so a store's check at commit starts from the call's declarations and adds what it reads in its own transaction (rule C41). Target code that the call runs, a hook of a message write or a direct run with everything its tool starts, gets the call's chain and deadline, so its liveness and its time limit are the call's.

No fact of a call is stored on the handle, so no other call, concurrent or later, can change it. A thread's own state has no context, and every local rule stays as it is.

C40. **Crossed data is checked once for target code, and in its own transaction wherever it is stored, logged, or returned.** Crossed data is what a member took at the call (rule C36), and a result on its way back.

**The call's check.** A member that runs target code, a message write or `invokeTool`, checks once, after its gate and before any authored code runs on its behalf (rule C38). The check is one transaction. It checks the call's liveness (rule C44), refuses on facts its own commit would refuse on (rule C38), refuses a classified identifier (rule C36), and applies the payload's policy with the full set read then, with the gate's declarations (rule C41). A message write redacts its draft or patch. `invokeTool` refuses its arguments with `SecretInArguments` before the claim. Target code receives that projection, best effort (rule C36). The check decides nothing that is stored or returned, so a later point checks again.

**The points that are guaranteed.** Each is one transaction that reads the full set inside itself and applies the payload's policy to the value it actually stores or returns.
- **Every commit of crossed data.** This is a member's own commit (rule C38), including every persisted field a hook can write (S5) and an id a hook chose (T4). It is also a handoff's commit of `threads.arguments`, which checks the original arguments it stores, a lifecycle call's create, which checks the schema's output and every row it derives from it (rules 13 and 17), a lifecycle call's message, and the run's publication of returned files (rule C43). Where the commit needs an agent's declarations, it reads that agent in the same transaction (rule C41).
- **What the caller is returned.** This is the receipt of `invokeTool` (rule C43), the acknowledgement of a write, which its own commit decides in its transaction (rule C38), and every error a member rejects with (fix round 2 of M3b-6a, R5). A read returns the target's own data under rules C1 and C18, which the target stored under its own rules, and is not a return of crossed data.
- **Logs and operator output.** This is every line, event, notice, and callback argument that the runtime itself produces about a call: a log line, an observer event, the text that `onHold` and `onWaiting` receive, and a run's reported error. It carries crossed data only as a transaction of the call projected it, such as the error of R5 or the result of the receipt. Otherwise it carries fixed text, the member's name, and runtime identifiers. So the pending label of a relayed call names the member and the target thread, never the tool name the caller passed. A host's configuration callback, such as the settings' `toolTimeout`, receives the qualified name the registry resolved. That is definition data, not crossed data, and the host's code is trusted.

A prompt tool cannot be reached through a crossing today, because a direct invocation has no stored caller (`DIVERGENCES.md`, "Prompt tools"). When it can be, its stored request and its result join these points.

Target code that has received crossed data holds it as the target's own. What that code then writes or sends is the target's act under the target's rules, and not a point of the call (rule C36).

C41. **A call classifies with the agents its gate identified, and a commit or the receipt adds the agents current in its own transaction.** A thread's **identity** is its `agent_id` and its handoff entry, because a handoff entry scopes what its agent declares. In the transaction of rule C14, the gate reads the identity of every thread of the crossing. Those threads are every thread its chain names, and the target (rule C36). For each thread, the call's **declarations** are the names that every link of the chain carries for that thread (S7 and T6), joined with the declarations of the identity the gate read for it. So every thread of the crossing contributes, not only the target.
- **At the call's check.** The check of rule C40, and every diagnostic before a claim, classify with the call's declarations. Target code is best effort (rule C36), so a handoff after the gate does not change what target code receives. A message write runs the hooks of the target's agent current when it prepares them, and a direct run runs the tool and hooks its claim fixed (rule C32).
- **At a commit and at the receipt.** The transaction reads the identity of every thread of the crossing again, inside itself, and classifies with the call's declarations joined with three more:
  - the declarations of each identity it read;
  - the declarations of every definition the call dispatched, scoped to the thread whose rows they classify: the tool the run entered, by name or from its agent, and a handoff's recipient;
  - the declarations of the identity the commit itself writes, when it changes a thread's agent. A handoff's commit of `threads.arguments` classifies with its recipient.

  A call's declarations only widen, so no commit of the call classifies with fewer names than the gate did. Two sinks are the exception, the error screen of R5 and a lifecycle admission nested in the call. Each makes a fresh context, so it classifies with the identities it reads in its own transaction, without the gate's declarations. Deriving declarations can wait, and a transaction cannot wait while it holds the connection. So when an identity's declarations are not in the memo, the transaction ends with no effect, the call derives them outside any transaction, and the transaction runs again and reads the identities again. Only that transaction runs again, never the target code before it, such as a direct run's tool or a hook whose writes committed. It runs again at most three times, and the deadline can end the retries sooner (rule C42). Under sustained identity churn, the fourth miss rejects the call with `DeclarationsPending`. That refusal is final, so no enclosing retry runs the work before it again. Three places follow from this:
  - **A message write's guard reads no declarations.** The check at each hook's entry and the guard's poll read liveness alone (rule C44), so they never miss the memo, and no hook runs twice or is skipped on a miss. The call's check before the first hook, and each commit, classify.
  - **A create counts every miss against one budget.** A singleton continuation whose recipient's declarations would wait ends the create's transaction as any other miss does, and the recipient is classified outside it. In a crossed create, the recipient's misses and the crossing's misses share the call's three retries.
  - **A publication's last miss refuses the call.** The call rejects with `DeclarationsPending`, and the run settles `idle` with `direct_tool`. The tool ran once and does not run again.
- **They belong to the call.** No other call reads or changes them. A slower call that finishes later cannot replace them, and a call never falls back to the declarations of an identity it did not read.
- **A memo keyed by its inputs.** Deriving an identity's declarations reads its definition and the handoff entry that scoped it, and it can read the process's configuration. The context may take the declarations from a process-wide memo keyed by the registry, the identity, and the configuration it read. So a memo entry stands only for what it was derived from. Each use binds the entry to the call's threads and store, and learns into the call's live set as a fresh derivation would (rule C28). A definition that code changed in place after its derivation is the known limit below. A configuration provider that changes a value in place is another: the key names the provider, not its values, so the entry keeps the value it first read. Effect's default provider snapshots the environment on its first read. Only a provider that an embedder supplies can change in place (B5 in the M3b-6c brief's known limits).
- **`DeclarationsPending`.** A synchronous member cannot wait. `queueTool` is the only synchronous member whose transaction stores crossed data, its admission. Suppose the declarations of an identity its transaction needs are not in the memo and cannot be derived without waiting. Then it throws `DeclarationsPending` before any admission or diagnostic, and never falls back to the previous agent's declarations (T5). A synchronous member that stores nothing reads no declarations and never throws it. These are `emit`, `getAgentNames`, `getModelNames`, `getPromptNames`, and `runCode`, and the property `agentId`. The refusal ends once an awaited call in the process has derived those declarations, for example any awaited member of the same handle. An awaited member can also reject with it, but only after its transaction misses on every retry above. `DIVERGENCES.md` records it (below).

C42. **The deadline bounds the call as one span.** The deadline of rule C26 is absolute. A call's **span** runs from the member's invocation, before its gate, until its result is decided. Two kinds of work happen in the span:
- **user callbacks**: hooks, schemas, and tools, and synchronous user code that the runtime runs, such as a Zod default factory;
- **waits the runtime owns**: acquiring the gate, deriving declarations, every store read and transaction, every registry and configuration read, a direct run's lookup before its claim, recovery, the choice of settings, the claim, setup, the call's check, a blocking answer, and the publication of a result.

The span bounds them as a whole, not one wait at a time. One piece of work is exempt. When a direct run actually initializes its target (rule C35), initialization runs under its own limit even past the deadline. When it returns, the run tests the deadline again before it does anything more. A target that is already initialized has no such pause.

**Who observes the deadline.** The fiber that owns the work observes it. For a direct run that is the producer, the run's own fiber, not a timeout that the caller wraps around its wait for the run. So an expiry stops the producer's work, and a continuation that resumes after the expiry enters no code and writes nothing. When the deadline passes, four things follow.
- **No user callback outstanding.** The work ends at once, whatever wait of the runtime is still suspended. A direct run settles `idle` with `direct_tool` and releases its claim. A message write rejects with `HandleExpired`, unless its own commit committed (rule C38).
- **A user callback outstanding.** The callback holds the claim until it settles or until its own limit, the earlier of the deadline and the callback's timeout (rule C26), ends it. Then the run settles as above. An abort while the callback is still within its limit follows ownership decision 5. A user callback is registered as a callback, as a tool's argument schema is today, so the runtime can tell it from a suspended read of its own. That includes a handoff target's and a child's `requiredSchema`.
- **An atomic step already entered.** A transaction that has begun to commit, a claim's registration, and a release finish or roll back, and the runtime records which. None is abandoned halfway. A message write whose own commit committed resolves with what it stored (rule C38). The claim is released whatever the caller is then told.
- **What the caller is told.** The deadline is that of a callback of the code that holds the handle, or of the code that holds an outer handle (rule C26). When it passes, that callback has timed out, so a link of the call's chain has ended (ownership decision 6), and the call rejects with `HandleExpired`. Memory decides that, with no store read (rule C44), and it carries no data. A receipt or a commit whose transaction began before the deadline finishes, and its outcome stands.

Known limit: the deadline ends these waits of the runtime while they are suspended: acquiring the gate, deriving declarations, the read that decides initialization, setup, the tool's invocation with every read a lifecycle tool makes, a message write's hooks and commits, the publication, and the receipt. Three single reads are not ended, and finish before the deadline is checked. Two come before a direct run's claim: the target's recovery read and the registry lookup that selects its settings. At the deadline the caller is told `HandleExpired`, but the run's registration holds the caller's flow until the read returns, so another direct call on that flow gets `ThreadBusy` meanwhile. The third is an awaited member's own read after its gate, such as `getValue`, whose promise stays pending until the read returns. Each blocks only while another transaction holds the connection, and none loses data (B9 in the M3b-6c brief's known limits).

Synchronous user code cannot be outstanding at a point where the runtime observes the deadline. The setup of every direct run calls `prepareSides`, which converts each exposed tool's schema with `toJSONSchema`. That conversion runs a Zod default factory (the final recheck of `45746682`, note 4). The factory runs to completion inside the span. When it returns, the runtime reads the clock before it enters more user code, commits, or returns a result. If the deadline has passed, the run settles as above and holds nothing on the factory's account. A factory that never returns blocks the process, as any synchronous user code does, and no deadline can stop it.

C43. **Every outcome of `invokeTool` passes one receipt, after the run published its result.** A relayed `invokeTool` has no own commit (rule C38). Two steps take its place, each with its own authority.

The run's **publication** comes first, inside the run, after the tool returns and before the run settles and releases its claim (rule C37). It needs the producing flow, so it is one transaction fenced on the producer's flow and on every link of the caller's chain (S1). It runs for every result the tool produced, with or without files. It redacts the result's text with the full set it reads, as it does today, and copies the returned files into the receiver. A publication that committed stands if the caller then expires, and nothing copies its files again. A loss, a termination, a timeout, or an abort has no publication. Its outcome is the one rule C31's table gives.

The **receipt** comes last, on the caller's side. The caller's member takes the whole outcome of the call once, whether the member's promise would fulfill or reject:
- the tool's result, an error result included;
- a refusal before the claim, by the call's check or by `uses`;
- a rejection: invalid input, `ThreadBusy`, `ThreadTerminated`, a refusal at the handoff's or the create's commit, and a fatal setup error;
- the timeout, aborted, terminated, or lost outcome of rule C31's table.

The receipt checks the caller's chain from memory, before and after one transaction. The producing flow is gone by then: settlement cleared it, or a displacement gave it to another run. The transaction reads the full set with the call's declarations and the identities it reads (rule C41). On a memo miss, its retry reads the gate again before it runs, and that read checks the caller's durable flow links, so a retried receipt can also refuse on a link that another process ended. It redacts every string and key of a fulfilled result that the caller sees, each attachment's display fields included (T8), and screens the error of a rejection as R5 does. A fulfilled result stays fulfilled, and a rejection stays a rejection. When a link's callback has expired, the call rejects with `HandleExpired`, whatever the run produced, decided from memory with no read (rule C44). When the caller's own flow was aborted or terminated, the code still awaiting the run gets the outcome rules C29 and C31 give. The receipt tells that case by the run's abort signal alone. It does not tell a callback still awaiting the run from one that had already returned, so a returned callback whose flow then aborted is not told `HandleExpired` either. So no path of the run reaches a caller this process saw end (U5). A call whose gate never made a context, because the chain had already ended, rejects with `HandleExpired` and carries nothing.

Known limit: the receipt does not read the caller's links from the store. A takeover of the caller's flow by another process, committed between the publication and the receipt, can leave the displaced caller the result, redacted at both steps. Every later write of the displaced caller is fenced (rule C7).

The publication's redaction stays when the receipt redacts again. A value can be classified at the publication and rotated away from its only row before the receipt. The receipt alone would then return it. Redacting twice only removes more, so the caller sees a value classified at either moment redacted.

The receiver must be writable exactly when the publication would change it (U7). So the publication first decides by reads which items can be copied, and drops the others with a note:
- an item that is not a versioned reference, or that no longer resolves in the producer's tree (S10);
- every item, when the receiver's `/attachments` is held by something that is not a directory.

Only when an item is left does the transaction require a writable receiver, then create the directory and copy. A publication that copies nothing keeps the tool's status and its drop note, creates no directory, and needs no writable receiver (T9). The copy's display fields, media type, and metadata are sanitized in the copy's transaction, as rule C37 says.

C44. **Liveness is read from the store, and memory only refuses.** A call is **live** while three things hold:
- every link of its chain holds, which means each link's flow still holds its thread and its origin has not expired (rules C7 and C30);
- for a message write, the target's termination still meets the member's condition (rule C19 and S2);
- for a direct run's own work, its writes and its publication, its producing flow still holds the target (S1).

The receipt checks only the first, from memory, because the producing flow is gone by then (rule C43 and its known limit).

The context may answer "not live" from memory: a link that this process saw end, a termination that this database announced and committed (T1), or an abort of a flow of the chain (rule C29). It answers "live" only from a store read, with one exception. The receipt answers "live" from memory, unless a memo miss made its transaction read the gate again (rule C43). The call's check, a commit, and the publication each read liveness in their own transaction.

**Target code reads liveness with its data.** Every operation of target code that the call runs returns data only from a moment at which the call was live (U6). It reads liveness in the same transaction as its own read or commit, or after its read and before it returns the value. Liveness never comes back once lost, so a call that is live after the read was live when the read ran. A read of liveness before the operation can refuse early, but never allows one: a termination and a new handle's insert can commit between it and the read (C19). This covers each awaited state operation of that code whose chain holds the call's and has a link the store checks, a link with a flow or a guard, and each step of an iterator on such a state, such as a file stream's next chunk.

Known limit: some reads of target code carry no durable check of ownership. They are the first read of `children`, the retained history of an execution, the reads of a direct run's producer whose caller was at rest, whose chain has no such link, and the asynchronous lookup of a child or a parent handle. Each is a read only. It can show target code data committed after its call ended, and every write that code then makes is still fenced (rule C7).

That code's state has the call's chain, which for a message write ends with the target's guard (rule C20 and S2). A write already reads liveness at its fence (rule C7).

A store read is the only way one process learns what another committed. So the target code of a call pays one indexed read of each thread of its chain inside each of its operations. The poll of T2 and the notice of T1 only make a waiting member settle sooner. Neither decides an operation.

A property or a synchronous member cannot wait. While another transaction in this process holds the connection, a read-only one checks only memory (rule C14). Until that code's next awaited operation, it can then show target code the target's own data after another process terminated the target. The lead accepted that on 2026-12-05. A synchronous member that acts, such as `queueTool`, either commits in its own transaction, whose fence reads liveness, or throws without acting. It never stores, logs, or returns crossed data that way, because each of those is a transaction (rule C40).

### What ends the work a crossing started

Each cell applies rule C38. "Its own commit" is the member's own commit.

| Event | An admission or a data write | A message write (target hooks in the call) | A direct run on the target |
|---|---|---|---|
| The caller's flow is aborted | Refused at commit if its own commit has not committed (rule C7), and the call rejects. A committed entry stays, and the call resolves | Before its own commit: the running `before_*` hook is interrupted, its own commit is refused, and the call rejects. After: the running `after_*` hook is interrupted, and the call resolves with the stored message. Commits that hooks made stand | Aborted (rule C29). Result and session as rule C31's table says |
| The caller's callback returns, rejects, or times out | Refused at commit (rule C7) | Each later commit, its own and the hooks', is refused at its fence. Earlier commits stand. A timed-out call ends at its deadline (rule C42), and its hooks are discarded | Its writes and its return are refused (rule C7), and its deadline ends it (rule C26). The caller's flow waits for it (rule C24) |
| The caller's thread is terminated | As an abort of the caller's flow | As an abort of the caller's flow | Aborted (rule C29). When the caller is the target's parent, the cascade terminates the target too, and rule C31's terminate row applies |
| Another process takes over the caller's flow | Refused at commit with `HandleExpired` (rule C30) | As a callback's return, with `HandleExpired` | Its writes are refused with `HandleExpired` (rule C30), and it still settles and releases its own claim |
| The target is aborted | Unaffected | Unaffected, because the write is not in the target's flow | Aborted as any run is. Rule C31's abort row |
| The target is terminated | Refused with `ThreadTerminated`, before any commit when the termination is already stored | Refused before any target hook when the termination is already stored, else at its own commit, except an injection that rule C19 allows | Displaced. Rule C31's terminate row |
| The process dies | Durable once committed | Every commit made before the death stands. The call has no caller left | Recovery settles the target `failed` with `execution_lost`. The run is never repeated (`docs/design/sides-and-turns.md` rule 53). Rule C31's last row |

### How it meets the rest

- Rules 25, 29, and 30 read no fact of a crossing and are unchanged.
- Rule 19. The hook's child handle is `cross` of each hook call (rule C5), it offers every member (rule C1), and the hook sets no order on its child's start (rule C33).
- Rule 26. `getChildThread` and `getParentThread` build their handles with `cross` (rule C5), and the handle offers every member (rule C1).
- Rule 27 keeps its number as a pointer to rules C1, C7, C12, C14, C24, and C29.
- Rule 28 is unchanged. The null flow of `originOf` is what makes the handle an external caller. Only `invokeTool` gives the work a flow, and that flow is the direct run's own (rule C24).
- Rule 35. A wait that a lifecycle call holds inside a direct run on another thread belongs to that run's flow (rule C24).
- Rule 43 keeps its list of upward texts. Rule C9 says with which set they are redacted. A relayed message write from a child to its parent is a message from code, redacted with the child's live set before the parent's hooks see it (rule C23).
- Rule 50. `InjectMessageInput` and `MessageUpdates` carry no attachments, so a relayed message write copies nothing. The writer whose tree supplies a path is the authority's writer (rule C20).
- Ownership decision 1. A write from one thread's code to another thread takes one of four routes:
  - an admission;
  - a data write;
  - a message write;
  - a direct run.

  Each is fenced on its chain (rule C7). Only the direct run claims, and a claim never waits (rule C24). So a parent flow never waits for a child's claim. A blocking wait does wait on a flow, and rule C34 refuses one that would close a cycle, so no set of flows can deadlock.
- Ownership decisions 2 to 4. Abort and recovery are runtime transitions under rule C7. A `terminate` that user code asked for is fenced on its chain (rule C16). An abort of a flow aborts every direct run whose chain holds it (rule C29).
- Ownership decision 5. A command waits for every run this supervisor started, whatever settings it reports with. A caller's flow waits for a direct run that it started on another thread (rule C24). The stop flag of a first Ctrl-C clears only on an admitted send (rule C3).
- Ownership decision 6. A claim for a start obligation reads its tree's settings (rule C2), and so does a direct run on another thread.
- Ownership decision 7. Initialization shares its run's one secret set (rule C6). Whatever claims the child, initialization runs under the run's own flow and limit, and borrows nothing from the claim (rule C35). So only the child's own failure is a start failure.
- Ownership decision 9. Rule C19 carries the termination snapshot through a handle.
- `docs/design/sides-and-turns.md` sections 2.2 and 2.3. A relayed handle is a handle at rest on its target, so `invokeTool` and `runAgent` follow those rules, with rules C21 and C24.

### What M3b-6 changes

The split falls on whether the caller awaits code of the target. An admission may start a run of the target, which runs in its own flow and is not awaited.

M3b-6a, the members whose call awaits no code of the target:
- `runAgent` through a relayed handle (rule C21);
- `setEnv`, the file writes, and `deleteMessage` (rule C22);
- `notifyParent` and `setStatus` (rule C25);
- for these members and the relayed admissions that M3b-1 built, the parts of rule C36 that apply where no target code runs. These are taking at the call, the full set at commit, and the refusal of a classified identifier;
- `Authority` gains `writer`, with its thread, its definition, and its tool, and `caller` folds into it. A hook or a handler that holds a handle has no tool, and its definition still names the namespace of rule C21.

`refusedMethods` keeps only `invokeTool`, `injectMessage`, and `updateMessage`.

M3b-6b, the members that run code of the target, and everything they need:
- `Authority` gains `deadline`, `depth`, and `terminated`. `writerOf` reads `writer`, not the chain's head (rules C19, C20, C26, and C27).
- `RelayedControl` gains the direct run, whose call takes the authority whole (rules C4 and C24).
- The fence reports a link's end as `HandleExpired` (rule C30).
- The relayed message write: it redacts before the hooks, resolves the target's hooks when it is called, and applies the deadline and the depth (rule C23).
- The direct run on another thread: its linked set, its abort from the flows of its chain, and its pending registration on the caller's flow (rules C24, C28, and C29).
- The wait cycle check, and the `waiters` column of `subagent_waits` in migration `0016` (rule C34).
- Initialization under the run's own flow and limit, for every claim (rule C35).
- The disclosure checks of rule C36, and the return of rule C37.
- The order of rule C38: a member's pre-check before its first target hook, and its outcome by its own commit.
- `RelayedHandleUnsupported` is deleted (rule C13).

Neither part changes a local deadline or generation. M3b-6b changes one local lifetime. A local direct run at rest no longer bounds initialization with the call's chain (rule C35). M3b-6b adds one migration, a column (rule C34).

### What M3b-6c changes

- The secret guarantee is narrowed (rule C36). Storage, logs, and returns are checked in their own transactions. Target code is checked once, by the call's check, and is best effort.
- The gate of every relayed member makes the call's context (rule C39). It reads the identity of every thread of the crossing with the chain, and gives the call's declarations (rule C41).
- `Authority` keeps no field that a call changes. Its classification, the per-thread names it derived, its identified agent, and the refresh that rewrote them are removed. The names each link carries stay on the chain (S7).
- Every relayed write commits under an origin made from its call's context. Its store check reads the identities of the crossing's threads in its own transaction and adds their declarations to the call's (rule C41).
- The call's check runs once, before any authored code, and the per-entry checks of target code go: before a tool's schema, before its `execute`, and at a hook's entry (rule C40).
- The pending label of a relayed call carries no crossed name (rule C40).
- A write's acknowledgement is what its own commit stored (rule C38).
- One deadline span per call, owned by the producer and started at invocation (rule C42), replaces the bounds placed on single waits of a direct run's preparation.
- One receipt (rule C43) takes every outcome of a relayed `invokeTool`, fulfilled or rejected, and checks only the caller's chain. The publication keeps its redaction and decides by reads which files it copies, before it requires a writable receiver.
- Every operation of target code under a crossing's chain returns data only from a moment at which the call was live. It reads liveness with its read, or after it (rule C44).
- `DeclarationsPending` applies only to `queueTool`, the one synchronous member that stores crossed data (rule C41).

There is no migration, no new table, and no change to a local rule. Two timings change. A message write ends at its deadline instead of at its next fence, and each operation of the target code of a call reads liveness in its own transaction.

### Findings 1 to 6 of the third recheck

1. **Hooks see a secret before redaction.** Rule C23, item 1. A relayed draft or patch is redacted with the source's live set before the first target hook.
2. **Takeover settings are keyed per thread.** Rule C2. Settings are keyed by the tree's root and read at claim, so a send to a child replaces the one entry that a takeover of its sibling reads.
3. **A rejected send replaces the active settings.** Rule C3. Only an admission's commit installs settings.
4. **A session close skips the chain.** Rule C31. A `stopSession` is checked against the chain when it is called, and the settlement that commits it is a runtime transition.
5. **No deadline through a relayed handle.** Rule C26. Every target boundary a crossing runs takes the caller's deadline. The child argument validation fix of `3aab8c1` stays as built.
6. **`state.context` leaks a secret across secret sets.** Rule C6, and rule C28 for a direct run on another thread.

### The design review of `08f04af`

Each line names the rule that answers the finding after M3b-6, or says why the finding no longer applies.

1. **An abort cannot wake a direct run on another thread.** Rule C29. An abort of any flow in the chain aborts the run, and the caller's deadline bounds it.
2. **Losing an ancestor is confused with losing the target.** Rule C30. A link's end is `HandleExpired`, and `FlowEnded` names only the target.
3. **C8 can recreate a refused close.** Rule C31. C8 stays deleted. A session action is accepted or refused when it is called, no settlement drops one, and a lost direct run closes nothing.
4. **A tool's `uses` restriction is lost through a child handle.** Rule C15, for `queueTool` and `invokeTool`, read from the writer's tool (rule C20).
5. **Hook arguments keep plain text.** Rule C23, item 1.
6. **Direct arguments persist through a handoff.** Rule C24. A relayed `invokeTool` refuses arguments that hold a secret of the source, so none reaches `threads.arguments`.
7. **Inheriting the handler's `finished` breaks a supported nested delivery.** Does not apply. `enter` is not built, and local callback lifetimes stay as built. Target code that a crossing runs gets its own callback, bounded by the chain as a local nested write is bound to its caller (rules C20 and C29).
8. **Blocking-wait cleanup is ownerless.** Rule C24, with rules 35 and 37 as M3b-3 built them. A wait inside a direct run on another thread belongs to that run's flow.
9. **A handoff needs a generation boundary.** Rule C32. On the source side a link ends with its generation, and on the target side each call reads the current agent.
10. **A successful send can leave stale settings.** Rule C3.
11. **The printing secret set splits.** Rules C2 and C28. A direct run on another thread learns into one set, linked over the authority's set and its tree's printing set.
12. **Authority loss still type-checks.** Rule C4, through private fields, and the direct run takes its facts from an `Authority` (rule C24). Rule C16 covers `terminate`.
13. **Ancestry is confused with the current writer.** Rule C20. The chain, the provenance source, and the writer are three facts, and target code is a new writer.
14. **A handle takes no termination snapshot.** Rule C19.
15. **A validation entry point takes no authority.** Rule C26. A direct run's lookup, required variables, and argument validation run under the crossing's deadline.
16. **Admission policy sits at the call site.** Rule C9, which now also covers the payloads of relayed message writes and `invokeTool`.

**Note 17. The probe missed a relayed `runAgent`.** Rule C21. A relayed `runAgent` admits with `wake`. The probe now labels every member of a relayed handle as allowed.

### The design review of `56df693`

GPT-6.2 Astra reviewed this section at `56df693` and found 11 blocking defects and a note. The M3b-1 build fixed the first nine, each with a test that failed before its fix. M3b-2 and M3b-4a took findings 10 and 11. Each line names the rule that holds after M3b-6.

1. **`uses` compared spelling.** Rule C15, now for `invokeTool` too. A `uses` entry must name the very callable that the target resolved to.
2. **A local create showed raw arguments to the child's validator.** Rules 13 and 17, unchanged.
3. **`after_subagent_created` had two handle paths.** Rules 19 and C5. There is one handle path, `cross` of each hook call. Rule C33 sets no order on the child's start.
4. **A retained handle kept its first classification.** Rules C18 and C32, for every call that runs target code as well as for `env`.
5. **A lookup ran authored code.** Rule C4. `cross` still runs no target code. Hooks resolve only when a write that runs them is made (rule C23).
6. **A retained local state's direct run learned into one set and printed with another.** Rules C6 and C28, for a direct run on another thread as well.
7. **Termination and key-value writes fenced too early, and reads trusted memory.** Rules C7, C14, C16, C17, and C22. Every new data write checks expiry last before commit.
8. **Admission could not tell authorship apart.** Rule C9. The caller passes who wrote a message as a trusted fact, and a relayed message write passes "code".
9. **A mismatched authority type-checked.** Rule C4. `ThreadControl.relayed(authority)` binds the target, the origin, and the set once, and its direct run takes the authority whole.
10. **An implicit child lost in another process, and the timing of standalone `notifyParent` and `setStatus`.** M3b-2 built rule 40 and rule 41 as written. A relayed `notifyParent` or `setStatus` follows them (rule C25).
11. **Relayed attachments and inline bytes.** M3b-4a built them (`DIVERGENCES.md`, "No inline bytes cross to another thread"). A relayed message write carries no attachments (rule C23).

### The review of the narrowed build at `55e9aa9`

GPT-6.2 Astra found 14 blocking defects at `55e9aa9`, with four causes. The build fixed all 14, each with a test that failed at that commit. Each line below covers the findings of one cause, and names the rule that every member opened by M3b-6 also follows.

- **Findings 1, 2, and 10: an untrusted value was read more than once.** Rule C9. Every payload is read once into inert data. That includes the drafts and patches of rule C23, the arguments of rule C24, and the data of rule C22.
- **Findings 7, 8, and 9: settings were chosen outside their commits.** Rules C2 and C3. A direct run on another thread claims with its tree's settings.
- **Findings 3, 5, 6, and 13: a relayed handle read facts it had not gated, or that had gone stale.** Rules C14 and C32. Every member passes the gate before it reads an argument, and every call reads the target's current agent.
- **Findings 4, 11, 12, and 14: separate defects.** These are the linked set of a direct run (rule C28, finding 4), the create's redaction of its description and title (finding 11), the schema's output (rule 13, finding 12), and the parked status test (finding 14). M3b-6 does not change them.

### The recheck of `abbe7ec`

- **Regression 1.** Rule C14. A member that returns a Promise awaits the store gate, and a synchronous member never waits for it. Every member M3b-6 opens returns a Promise.
- **Regressions 2 and 3, and finding 5.** The operator removed the definition copy (known limit below), and M3b-6 adds none.
- **Finding 9.** Rule C2. A send's settings hold its command's console with its loggers.
- **Finding 10.** Rule C9. A relayed message's fields and metadata are read once into plain data, so a getter's error reaches the caller only as the redacted `ValueNotJson`. The relayed message writes of rule C23 read their drafts the same way.
- **A synchronous `queueTool` under contention.** Rule C14. The admission stops before it writes, so the throw means that nothing was queued.
- **Finding 11.** Rule 17. The create's transaction redacts its rows after its fence.

### The design review of `32f65aeb`

GPT-6.2 Astra reviewed this section at `32f65aeb` and found ten problems and three notes, with five probes on Node and Bun. Several problems had one root, so five new rules and two rewritten ones answer them. Each rule is a definition, not a list of cases.

| # | Problem | Rule that answers it |
|---|---|---|
| 1 | A blocking lifecycle call can wait on its own caller | C34. A call may begin to wait on a thread only when that thread waits on none of the call's waiters. The check runs in the transaction that establishes the wait, against the stored waiters of every unanswered wait |
| 2 | A caller's expiry becomes the child's durable start failure | C35. Initialization belongs to the child and runs under the run's own flow and limit, whatever claimed it. So only the child's own failure is a start failure |
| 3 | D13's order does not hold on the poll, admission, or restart paths | C33, rewritten. D13 is withdrawn, and M3b-1's order stays. The hook sets no order on its child's start, and initialization orders only the child's own runs |
| 4 | D5's raw result is protected only through the state whose set was linked | C37. A result crosses back and is redacted with the full set at return. D5 is reversed |
| 5 | A returned attachment path names a file in the child's tree | C37. Its references are version-checked, copied to the receiver under section 11, and made local to it. Inline bytes do not cross, and one result stands after the tool acted |
| 6 | A classification made after lookup or admission is missed | C36. The full set, every value classified on a thread of the crossing joined with the live set, is read at each disclosure and at commit. This is F5's definition, taken over more threads |
| 7 | Env names and message ids carry a secret outside the policy | C36. An identifier is checked like any crossed string and refused, never redacted |
| 8 | File bytes are read after the async gate | C36. A member takes its data before its first suspension. C14 now orders the in-memory chain check, the taking, the gate, and the store's chain check |
| 9 | The cancellation table promises rollback after a commit | C38. Cancellation keeps every commit made before it. A call resolves if and only if its own commit committed, and a refusal known from the store comes before any target hook |
| 10 | Owner settlement and displacement give different session states | C31, rewritten. The tool result and the session disposition are two outcomes. The settling transaction decides the disposition: an owner settlement commits an accepted close, and a displacement carries none. Acceptance checks the chain in the store |

The three notes:
- **The pull request boundary.** The split now falls on whether the caller awaits code of the target. `Authority.writer`, with its definition, moves to M3b-6a, because rule C21 needs the namespace of a hook or a handler too. C21 no longer says that admission never claims.
- **The C32 test.** It uses a durable handoff on the target, not a `runAgent` switch, which changes only the run's agent. A separate case checks that an active `runAgent` leaves at-rest hooks on the stored agent. Rule C15's `uses` check reads the callable that the claimed run dispatches.
- **Deadlines and abort.** Initialization keeps its own limit, so a call can return after the caller's deadline by up to that limit (rule C24). The hanging-child test separates a tool that waits on its abort signal from one that ignores it and holds its run, as ownership decision 5 already allows.

### The final recheck of `45746682`

GPT-6.2 Astra's final recheck of #79 confirmed T1, T3, T4, T5, and T8, and three regression controls: a source abort around the member's own commit, a forced recovery of the caller that clears a wait the target owns, and an abort of the middle of three links. It found seven blocking problems. The operator landed #79 with them open and gave them to M3b-6c. A Codex thread on #79 found one more case of U1. Rules C39 to C44 answer them, and keep everything the recheck confirmed. Under the narrowed rule C36, U1 and the part of the Codex case that concerns target code are dropped. The part of the Codex case that concerns storage is kept.

| # | Problem | Rule that answers it |
|---|---|---|
| U1 | The first hook of a message write receives what an earlier read allowed, and the read at its entry is discarded | Dropped. It concerns only target code seeing a value partway through a call (C36). The own commit still redacts the stored row and refuses a classified id in its transaction (C38, C40) |
| Codex | A handoff hands the arguments to its target's `requiredSchema` after reads of the registry and the environment, with no check after them | Kept for storage. The handoff's commit of `threads.arguments` checks the arguments it stores in its own transaction, with its recipient's declarations (C40, C41). The schema is target code, best effort (C36) |
| U2 | An older call's lookup of the target's declarations replaces a newer call's | C39 and C41. Declarations belong to the call that fixed them, nothing on the handle holds them, and a commit reads the current identities again |
| U3 | Only the target's current agent contributes declarations, so a handoff on the source is missed | C41. Every thread of the crossing contributes, at the gate and again in each commit and receipt |
| U4 | A read of the runtime between initialization and tool entry holds the claim past the deadline | C42. The deadline bounds the call as one span from invocation, the producer observes it, and an expiry with no user callback outstanding releases the claim |
| U5 | A timeout in preparation returns its result to an expired caller | C43. Every outcome, fulfilled or rejected, passes the one receipt, which checks the caller's chain |
| U6 | A resumed hook reads local state after another store or process terminated its target | C44. Each operation of target code reads liveness with its data, or after it, before it returns a value |
| U7 | A file that cannot be copied still requires a writable receiver, so the report is lost | C43. The publication decides by reads which items can be copied before it requires a writable receiver |

The recheck also had four notes for the M3b close. M3b-6c takes three of them:
- `DeclarationsPending` is recorded here (rule C41) and in `DIVERGENCES.md`;
- the source comment that says direct setup runs no user code is corrected (rule C42);
- the 16 MiB `writeFile` and three-link `setValue` benchmarks are run.

The fourth note judged the 250 ms poll and the final failure check, and needs no change (rule C44).

### The design review of `e7e03c99`

GPT-6.2 Astra reviewed rules C39 to C44 at `e7e03c99` and found ten problems. On 2026-12-05 the operator narrowed rule C36 in answer. Problems 4 to 8 and 10 concern lost results, expired callers, work past the deadline, termination, snapshots, and the receipt's authority, and the rules above fix them. Problems 1, 2, 3, and 5 are kept for what is stored or returned, and dropped for what target code sees. Problem 9 falls under logs. `docs/plans/briefs/m3b-6c.md` maps each problem to its rule.

### Known limit: definitions are module code

On 2026-12-02, after GPT-6.2 Astra's recheck of `abbe7ec`, the operator chose to stop isolating agent definitions. A definition is the project's own code, the same as its module's top level, so Spindle treats what it does as module code.

- `loadModel`, `loadPrompt`, and `loadAgent` return the registry's definition as loaded, on every handle. A tool that changes a loaded definition changes the registry's copy, and every later run and lookup in the process reads the change.
- A getter in a definition may run, with no deadline, when a thread looks up a child or a parent, because `cross` reads the target's sides, prompts, tools, models, and provider config slots to classify it (rule C4). It runs the same getter that a run of the target runs.
- No schema is converted on a lookup, and a tool or a model that no longer resolves leaves a prompt's other declarations in place (finding 3).
- The memo of rule C41 derives an identity's declarations once per registry and configuration. A secret declaration that code adds to a loaded definition in place is not seen by a crossing until the process derives that identity again.

`packages/conformance/DIVERGENCES.md`, "A definition that a thread loads is the registry's", records the same limit.

### The divergence and the ledger

**M3b-6a** edits the entry "A relayed handle starts no work on the other thread". The handle now refuses only `invokeTool`, `injectMessage`, and `updateMessage`. The two ledger entries stay `partial`.

**M3b-6b** makes these changes.
- It deletes that entry.
- It edits "invokeTool at rest" to say that a relayed handle is a handle at rest on its target, so a running target rejects with `ThreadBusy`.
- It edits "runAgent on a thread" to say that the writer's namespace resolves the name through a relayed handle too.
- It adds an entry for `subagent_wait_cycle` (section 16 item 12). Subagents section 6.3 says a blocking create waits for the child's session, and says nothing of a child whose flow waits on the caller.
- It adds this entry, because the spec gives these methods no policy for another thread's secrets.

> ## A write through a handle on another thread refuses a secret of the writer
>
> - **Spec.** Threads section 1.2 makes `ThreadState` "the unified interface for all thread operations", and section 9 returns one from `getChildThread` and `getParentThread`. Neither says how a value one thread knows as secret reaches another thread's data.
> - **Package.** `setValue`, `setEnv`, `writeFile`, and `invokeTool` in `@standardagents/spec` 0.45.13 accept any value.
> - **Disagreement.** None between the two. Both are silent.
> - **Spindle.** Through a handle from `getChildThread`, `getParentThread`, or `after_subagent_created`, a value that holds a secret of the writer is refused, and nothing is written:
>   - `setValue`, a `setEnv` stored as `text`, and a file write refuse it with `SecretInValue`;
>   - `invokeTool`'s arguments refuse it with `SecretInArguments`, as `queueTool`'s do on any handle.
>
>   Each error prints no value. A `setEnv` stored as `secret` is written. An identifier that holds such a secret, a key, an env name, a message id, or a path, is refused whatever the member. The result of `invokeTool` returns with every value classified on either thread redacted, and its file references are copied into the caller's tree (Threads section 9.1). A local `invokeTool` returns its result unchanged. Design note section 6a, rules C17, C22, C24, C36, and C37. `<the build names the tests>` show it.

It moves two entries to `covered`, each naming an M3b-6b test:
- `infrastructure:runtime:fc8cb7d6` (Runtime section 7.1, "expose parent/child lookup through `ThreadState`"). Its test is a handle from each lookup on which every member works.
- `specification:hooks:118d0ec4` (Hooks section 1.1, `after_subagent_created`, "Track or initialize child relationships"). Its test is a hook that tracks the child on the parent and initializes it through the handle. It writes the child's values, env, and files, and injects a message, while the child's first turn is held. Then it checks that the child's next turn reads them. It does not assert an order between the hook and the child's start (rule C33).

Both keep milestone `M3b`, the milestone that covers them.

**M3b-6c** changes no ledger entry. It adds this entry, because the package declares these members synchronous and the spec gives them no failure for a classification that is still loading (rule C41).

> ## A synchronous member of a handle on another thread can throw DeclarationsPending
>
> - **Spec.** Threads section 2 lists `queueTool(toolName, args)` with the return type `void`. Tools section 2.1 says that `queueTool()` throws for a target outside `uses`, and names no other failure. Section 11.3 says methods SHOULD NOT throw on missing optional data.
> - **Package.** `queueTool` in `@standardagents/spec` 0.45.13 returns `void`, so it cannot wait.
> - **Disagreement.** None between the two. A relayed `queueTool` checks its arguments against the declarations of the current agent of every thread of the crossing. When one of those agents changed since the process last derived its declarations, the derivation may need to read configuration, which can wait. Falling back to the previous agent's declarations would let through a value the current agent declares secret.
> - **Spindle.** A relayed `queueTool` throws `DeclarationsPending` before it admits anything or formats any diagnostic, when it cannot derive those declarations without waiting. It admits nothing, so a retry is safe. The refusal ends once an awaited call in the process has derived them, for example any awaited member of the same handle, such as `await handle.getValue(key)`. The other synchronous members and properties of a relayed handle (`emit`, `getAgentNames`, `getModelNames`, `getPromptNames`, `runCode`, and `agentId`) store no crossed data, read no declarations, and never throw it. Design note section 6a, rule C41. `<the build names the tests>` show it.

M3b-1 rewrote the tests for `specification:subagents:6900ef7a`, `specification:threads/messages:4f934f65`, and `specification:subagents:c78e83fa`. Those entries are `covered` by those tests, so M3b-6 leaves them alone. M3b-6b deletes or inverts the M3b-1 tests that assert `relayed_handle_unsupported`, in `relayed-handles.test.ts` and `thread-state-tree.test.ts`. None of them backs a ledger entry.

### Choices the lead can overrule

- **A relayed data write refuses a value with a secret of the source** (rules C17 and C22), rather than redacting it. `setEnv` refuses only a value it would store as `text`.
- **`setValue`'s check covers the key and every nested string**, not only a value that is itself a string, because a nested string carries the same secret.
- **A tool's name resolves in the target agent's namespace, and its `uses` entries in the writer's** (rules C15 and C24). That is today's resolution for `queueTool`.
- **An agent's name resolves in the writer's namespace** (rule C21), unlike a tool's name. An agent runs from the registry, not from the target's tool list, and code that names an agent means the one its own namespace names, as it does on its own thread.
- **A running target rejects a relayed `invokeTool` with `ThreadBusy`** (rule C24), as it rejects a handle at rest. The other choice waits for the target, and a wait between two threads' claims can deadlock.
- **A relayed `invokeTool` refuses arguments that hold a secret of the source** (rule C24). The `08f04af` draft passed them, and its finding 6 showed them persisting through a handoff.
- **A `ToolResult` from another thread is redacted at return, and its references are copied into the caller's tree** (rule C37). This reverses D5. The other choice returned it raw and relied on the caller's set. The design review of `32f65aeb` showed that no set reaches every consumer of a result. The cost is that the caller's code acts on `[redacted]` where the tool returned a value classified on the target. `env()` through a handle still returns the raw value (rule C18), because reading a secret is its purpose.
- **A relayed message write on a running target runs the target agent's hooks and joins no flow** (rule C23), as an endpoint's write will in M4. The other choice queues it for the running flow, which is `queueMessage`.
- **The write depth crosses** (rule C27).
- **A blocking wait that would close a cycle is refused with `subagent_wait_cycle`** (rule C34). The other choice lets the wait hold until an abort, which the spec's blocking semantics allow, but nothing could ever answer it.
- **Initialization borrows nothing from the claim that runs it** (rule C35). The other choice bounds it with the caller's chain and needs a rule that tells a caller's expiry from the child's own failure.
- **An identifier that holds a secret is refused, never redacted** (rule C36), because a redacted identifier names another object.
- **Inline bytes in a returned result are dropped with a note, and the result keeps its status** (rule C37), as a close degrades. The other choice stores them as a new file in the caller's tree, as a local tool result does.
- **`after_subagent_created` sets no order on its child's start** (rule C33). The other choice reserves the child for the hook on every claim path, and across processes in SQLite.
- **Target code during a call is best effort** (rule C36). The operator decided it on 2026-12-05. Storage, logs, and returns stay guaranteed. The other choice checks the set again at every entry of target code, which the spec does not ask for.
- **The call's check uses the agents its gate identified, and a commit or the receipt adds the agents current in its own transaction** (rule C41). A miss in the memo ends the transaction with no effect, and the call derives outside it and runs it again. The other choice holds a derivation that can wait inside a transaction.
- **`DeclarationsPending` applies only to `queueTool`, the one synchronous member that stores crossed data** (rule C41). The other choice keeps the refusal on all six synchronous members, as fix round 2 of M3b-6b built it, at the cost of a divergence on five members that read no declarations.
- **The deadline bounds a call as one span** (rule C42), so a message write ends at its deadline instead of at its next fence. The other choice bounds each wait of the runtime on its own, which is the site-by-site pattern that U4 came from.
- **Target code under a crossing reads liveness from the store with each operation's data, or after it** (rule C44). The other choice relies on the 250 ms poll, so a hook can read its target's data for up to one poll after another process terminated the target.

### Questions for the lead, answered on 2026-12-04

1. **`notifyParent` and `setStatus` through a relayed handle** (rule C25). On 2026-12-02 the lead kept a relayed `setStatus` refused, because `status_text` is the child's own report. Since 2026-12-04, Spindle matches the spec where it can. Threads section 1.2 makes `ThreadState` one interface, and section 9.3 gives `setStatus` the effect "Update this thread's status in the parent registry" with no limit on who calls it. Allowing both would let a parent's code relabel its child's registry entry and send a notification as the child. Users who read the registry would notice either way, and allowing them cannot be taken back without breaking code. **Answered: allowed under rule C25,** to match the spec.
2. **Provenance on a handle of a handle,** carried over from M3b-1, where this note found no answer. `forwarded_from` and `subagent_id` name the chain's last link, the immediate source (rules C12 and C20). So a message that a root's code writes through `child.getChildThread(grandchild)` says it came from the child. Subagents section 6.5 calls `forwarded_from` "the origin thread/message of forwarded content", which can be read as the root. M3b-6 extends the question to `injectMessage`. **Answered: the immediate source,** which is today's behavior and matches the relationship that decides the role (rule 22).

### Appendix. The crossings inventory

`node packages/runtime/scripts/crossings.ts` lists every site that builds or passes a write origin, a chain, a secret set, a deadline, or a run's settings. It lists a site whose expression names another thread, a chain, a relayed handle, or a tree, and a site inside a member that a relayed handle shares. It labels a site `refused` when it sits inside a member that rule C1 refused in M3b-1, or inside the control's `direct` or `directExecution`, which only `invokeTool` reaches from a handle. At `8b865930` it finds 107 allowed crossing sites, 32 refused crossing sites, and 142 local sites. It reads text, not types.

M3b-6 opens every refused site. Each line gives the site at `8b865930`, the facts it passes, and the rule that covers it.

- `execution/ThreadSupervisor.ts:619`, `:625`, `:628`, `:629` (origin, secrets, settings). Rules C2, C24, and C28. A direct run on another thread claims with `claimDirect`, takes its chain and set from the authority, and claims with its tree's settings.
- `execution/ThreadSupervisor.ts:634`, `:635` (origin). Rule C21. The relayed control's `runAgent` admits under `originOf(authority)` with `wake`.
- `execution/direct.ts:35`, `:37`, `:54` (secrets). Rule C28. The run's set is linked over the authority's set and the tree's printing set.
- `execution/direct.ts:49` (chain). Rules C7, C20, and C29. The authority's chain bounds the run's code, and the target is its writer.
- `execution/direct.ts:61` (deadline). Rule C26.
- `execution/messages.ts:285`, `:286` (secrets, write). Rule C23. A relayed patch was already redacted with the source's set before the hooks, and is redacted again with the target code's set.
- `execution/thread-files.ts:138`, `:143`, `:144`, `:145`, `:150`, `:161` (origin). Rule C22.
- `execution/thread-state.ts:460`, `:478` (write). Rule C23, through one call to the relayed message-write module.
- `execution/thread-state.ts:483` (origin). Rule C22.
- `execution/thread-state.ts:593`, `:594` (origin, secrets). Rule C22. A value stored `secret` joins the authority's set.
- `execution/thread-state.ts:658`, `:663`, `:665`, `:683` (handle, deadline, secrets). Rules C24, C26, and C28. Line 683 is the nested call within an execution, which a relayed handle never reaches.
- `execution/thread-state.ts:876` (origin, handle). Rule C21.
- `execution/tools.ts:417` (secrets). Rule C24. A lifecycle tool in a direct run on another thread takes the run's linked set.
- `store/MessageStore.ts:209`, `:232` (origin). Rules C7, C19, C22, and C23. The relayed origin carries the chain and the termination snapshot.

M3b-6 changes these allowed sites:

- `execution/authority.ts:25` to `:114`. Rules C4, C19, C20, C26, and C27. `cross` takes the writer, the deadline, the depth, and the termination snapshot.
- `execution/crossing-files.ts`, `writerOf`. Rule C20. The writer comes from the authority, not the chain's head.
- `execution/ThreadSupervisor.ts:406` and the relayed control around it. Rules C21 and C24.
- `store/database.ts`, `fence`. Rule C30.

Every other allowed site keeps the rule that the M3b-1 inventory gave it (`git show 8b865930:docs/design/subagents.md`). The build runs the probe again after M3b-6b and puts its counts in the pull request. The probe's `refused` label then marks nothing, and the build deletes it.

## 7. Blocking waits

31. **A wait is bound to one session by the entry it admitted.** A blocking create or create-or-continue makes a `wait_id`, admits its message to the child, and inserts its `subagent_waits` row with that entry's sequence, in one transaction fenced on the caller's origin. Two concurrent invocations make two rows and never share one (review finding 2).
32. The transaction that delivers entry `entry_seq` to the child writes the child's current `session_id` (rule 2 opens one if none is open) into every wait with that `entry_seq`. A wait whose entry has not been taken has no session, so a close of an earlier session cannot answer it.
33. A closing settlement writes `outcome`, `result`, and the copied result attachments into every wait bound to its `session_id`.
34. The waiting invocation observes its row in SQLite. The supervisor's 250 ms tick wakes it, and an in-process signal wakes it at once when the child ran locally. The child can settle in another process.
35. **Acknowledgement is atomic with the tool result.** The parent's transaction that stores the lifecycle call's result also deletes the wait row, answered or not. A wait from a handler's or a hook's `invokeTool` has no stored result, so the invocation deletes its row in a fenced transaction before it returns the answer to user code (review finding 3). An `invokeTool` through a relayed handle runs in a direct run on the handle's target, and a wait it holds belongs to that run's flow (rule C24). Its row also stores the flows of the run's chain, the wait's waiters, and the transaction of rule 31 refuses a wait that would close a cycle (rule C34). The design review of `08f04af` found this cleanup ownerless when the hook's time limit ends while the wait polls, or when the result is stored after the invocation's authority ended (its finding 8). M3b-3 settles it with the rest of section 7, binding the acknowledgement to the wait id and the parent flow, and keeping rule 37's wait outside the tool time limit.
36. **An answered wait returns its answer.** A committed answer wins over everything below, as it does in recovery, so a child that answers and is then terminated still delivers that answer (recheck 3 item, GPT-6.2 Astra). **An unanswered wait holds** until its entry is taken, and after that while its bound session is open and the child's **subtree is live**. The subtree is the child and every descendant that is not terminated. It is live when any thread of it runs, holds a start obligation (ownership decision 6), or awaits a human (a `session_due` on a human-backed side). A child that waits on its own children's results is therefore not stalled (operator decision 1, from Gemini 4 Neon). **An unanswered wait ends without an answer** when any of these holds. The child is terminated. The wait's entry became a failed delivery. Or its entry has been taken, its bound session is open, and its subtree is not live. In each, nothing will move the child except a new message, so the invocation returns an error result that names the child's state and says the child stays addressable with `subagent_message`. A continuation admitted behind a paused session keeps its wait until the child takes it (recheck new defect 1).
37. The wait has no time limit. A lifecycle tool is not user code, so the tool time limit does not apply. Abort, terminate, and recovery end it (thread-ownership M3b decisions 2 to 4).

## 8. Child to parent

38. **What a close delivers.** One table decides it. "Queued" means a silent message on the parent in the perspective of rule 22.

| Close | `implicit` | `explicit` |
|---|---|---|
| `session_stop` | Queued `Subagent (reference: {uuid}) has returned the following result:`, a blank line, then the result | Nothing |
| `session_fail` | Queued `Subagent (reference: {uuid}) failed:`, a blank line, then the result | Nothing |
| `step_error`, `fatal_error`, `execution_lost` | Queued failure message, as for `session_fail`, with the error text | Nothing |
| `max_session_turns` | Queued `Subagent (reference: {uuid}) reached its turn limit without returning a result.`, then, when the session has one, a blank line, `Last reply:`, and that reply | Nothing |
| `state_stop_session` | Queued result message, as for `session_stop`, with the `result` option. `notifyParent`, when given, is queued too. | `notifyParent`, when given, is queued |

A start failure (ownership decision 7) is not a close, because no session opened. Its transaction answers every unanswered wait whose entry is still pending on the thread with a `start_failed` outcome and the error text, so a later admission that clears `start_failed_at` cannot revive a wait whose start already failed (recheck 3). In `implicit` mode the same transaction queues one `Subagent (reference: {uuid}) failed to start:` message with the error text (operator decision 8, from GPT-6.2 Astra). In `explicit` mode it queues nothing. The transaction always commits, as rule 39 says of a close.

Waits are answered by rule 33 in every row, whatever the mode. A wait answered by a limit close returns an error tool result with the limit message's text, because the session returned no result. A blocking create in `implicit` mode receives its answer as the tool result and also leaves the queued message, because Subagents section 6.2 queues it whenever the session ends by `sessionStop` and says nothing that exempts a blocking caller (review finding 10, kept by operator decision 10). `state.stopSession({ result })` delivers like `sessionStop` in `implicit` mode, because Runtime section 8.3 says to "treat this as a successful terminal child run for blocking and non-blocking subagent lifecycle handling", and a handler-backed child has no other way to report a result to a non-blocking parent. The package's documentation says `result` alone sends no parent message, which the spec text overrules under rule 3 of `CLAUDE.md` (operator decision 7, from Gemini 4 Neon). Rows 3 to 5 are recorded in `DIVERGENCES.md`.

38a. **Order.** Deliveries from several children reach a parent in the order their queue entries commit, which is the order the parent takes them.

39. **The delivery is part of the close, and the close always commits.** The settlement transaction writes the parent's queue entry, with `wake` set, when rule 38's table queues one, the waits' answers, and `status_text`. A cell that queues nothing writes no entry and so wakes nothing (recheck new defect 4). If a result attachment cannot be copied, because its file is missing or its reference names a version the path no longer holds, the delivery degrades. It carries the outcome and the result text with a note naming the attachment, and it copies nothing. If the parent is terminated, the queue entry is dropped. Nothing in the delivery can roll back the child's settlement (review finding 9).
40. **`notifyParent(content)`** rejects an empty string. On a child it queues a silent message on the parent in the perspective of rule 22, with `wake` set. On a root it resolves and queues nothing (`infrastructure:runtime:9a6fefbb`).
41. **`setStatus(status)`** rejects an empty string. On a child it writes `status_text`. On a root it resolves and writes nothing. A `sessionStatus` binding writes its `messageProperty` argument the same way (`infrastructure:runtime:2d21d911`).
42. **`stopSession({ result, notifyParent, status })`** records its options and ends the session at the next boundary. The settlement transaction writes `status_text`, the notification, and the close together, so a crash can never leave the notification without the close (review finding 10). The notification's queue entry commits before the result message's, because the package documents `notifyParent` as queued "before stopping".

## 9. Secrets across threads

43. **Text that leaves a child is redacted with the child's secrets before it is admitted to the parent.** This covers results, error texts, notifications, `status_text`, and the display name, media type, and metadata of a copied attachment. The parent cannot redact a value only the child knows (review finding 8). Rule C9 says where the redaction runs and with which set. The parent's own redaction then applies as for any insert.
44. `subagent_id` holds only null or a child reference (rule 24), so it carries no free text.
45. Projected registry fields come from the parent's registry, which holds only values the parent or the runtime wrote, `status_text` redacted by rule 43.

## 10. Values across threads

46. **Transfer.** At create, for each name in the relationship's `scopedEnv`, and in the immediate object form's `scopedEnv`, Spindle resolves the name on the parent, reading value and type together in one lookup, and writes both to the child's `thread_env` with a `transfer` mark. A name that does not resolve fails the create with `error_code` `subagent_env_required` and `error_data` `{ missing: [names] }`, without a bootstrap request id until M4.
47. **A transferred value never reaches a model** unless the immediate object form names it in `nameEnv` or `descriptionEnv` (`specification:subagents:bf140dbe`). Prompt interpolation refuses a transferred value whatever its type. A tool may read it with `env()`, and the child's runtime treats it as a secret whatever its display type, so the redaction of `docs/design/secrets.md` removes it from stored tool results, from every request by the final check, and from logs. A tool that returns the value therefore stores `[redacted]`. The `transfer` mark, not the display type, decides both (review finding 1, and the PR #59 review).
48. **Propagation.** `setEnv(name, value, options)` on thread T writes T, then walks T's descendants whose `terminated_at` is null. At a descendant D whose agent graph declares `name` with `scoped: true` on a tool or prompt, the walk stops, so D and everything below D keep their own value. Otherwise D is written with the same value and type, and the walk goes on to D's children. This follows the package's `VariableDefinition.scoped`: scoped variables do not inherit parent values, and the declarer's own descendants inherit from the declarer (`specification:threads:4e919532`). The whole walk is one transaction.
49. Key-value data and every other thread fact are never copied or synchronized (`infrastructure:runtime:eb83472c`).

## 11. Files across threads

50. **One rule for every crossing.** When a write names attachments and its target thread is not the thread the paths belong to, Spindle copies each file into the target's `/attachments/<uuid>` in the write's transaction, and the stored reference names the target-local path. The crossings are `initAttachmentsProperty`, `subagent_message` attachments, `queueMessage` through a relayed handle, a close's result attachments, and the result of a relayed `invokeTool` (rule C37). `InjectMessageInput` and `MessageUpdates` carry no attachments, so a relayed message write copies nothing (rule C23). The writer whose tree supplies a path is the authority's writer (rule C20).
51. A reference names a version. An `AttachmentRef` carries the `id` that names one version of the file (`docs/design/thread-files.md` section 1). The copy checks that the source path still holds that `id`. A path alone, from a tool argument, names the file the path holds when the write runs.
52. A copy inserts one `files` row naming the source's `content_id`, so no bytes are copied and the 256 MiB transaction limit does not count it. It keeps `name` (redacted by rule 43 when crossing upward), `mime_type` (replaced by `application/octet-stream` when it holds a child's secret, as `tools.ts` does for a new attachment), `size`, `metadata`, `width`, and `height`.
53. Outside a close, a missing path, a changed version, or a directory fails the write and copies nothing. Inside a close, rule 39 applies. In the result of a relayed `invokeTool`, rule C37 applies: the tool has already acted, so the item is dropped with a note.

## 12. Parent hooks

54. **Sources.** For an active prompt, the child sources are the enabled relationships of side A in declaration order, then of side B, then the active prompt's agent tools (handoffs) in prompt tool order. Hidden enabled relationships count (`specification:agents:ad921477`). Relationships follow Hooks section 1.3. Handoffs come after, because Agents section 6 composes them and gives no order.
55. **Order at one position.** All sources' `before_parent` requirements in source order and `parentHooks` order, then the base set (the prompt's `hooks`, else the agent's), then all sources' `after_parent` requirements in the same order. A requirement with no `stage` is `after_parent`.
56. **Every requirement runs as its own invocation.** Two aliases that require the same hook each run it, each with its own provenance, `{ kind: 'child', relationshipName, agentName, package }` (`specification:hooks:44aec096`). Deduplication applies only inside the base set, as `selectHooks` does today (review finding 12).
57. **At rest**, an ordinary operation has no active prompt, and its hooks are the agent's `hooks` only, as Hooks section 1.3 says.
58. **`after_thread_created`** is composed. Its sources are the relationships of both sides, and its base set is the agent's `hooks`. Composition is resolved, which is declarative, in the creation transaction, and a resolution failure refuses the creation. A root thread is not created, and a child create fails with a tool error. A hook that resolved at creation but fails to load when the child's first run calls it (decision 7) settles that run `failed` with `fatal_error`, which no session turn caused, so by rule 1 it closes nothing. The child exists and reports `failed` (recheck finding 12). Resolution covers every thread the creation transaction writes, each immediate descendant of rule 61 included, so one failure refuses the whole tree and leaves no row.
59. **Resolution.** A requirement resolves in the child agent's package namespace, or the global namespace for an unpacked agent, and runs with the parent's `ThreadState`. A hook that does not resolve, is not a thread hook, or is user-scoped fails closed. The definition check refuses what it can see. At run time a requirement that fails to load settles the run `failed` with `fatal_error`, naming the relationship and the hook, before the position runs.
60. Requirements apply only to direct relationships.

## 13. Immediate spawning

61. When a thread is created, every enabled `immediate` relationship of both sides spawns in the creation transaction, in the order of rule 54, before `after_thread_created` and before any turn. Each spawn writes the registry row, the child row, and the transferred values, and no first message, so the child waits idle. One thread's immediate children share a `spawn_group_id`.
62. In the object form, `nameEnv` resolves to `thread_name` and `descriptionEnv` to the registry `description`. No bootstrap model pass runs (`specification:subagents:34e53437`, a MAY).
63. Spawning recurses in the same transaction.
64. The definition check refuses a cycle of immediate relationships with `subagent_immediate_cycle`, a Spindle addition.

## 14. Failure modes

Each row names what the model, the network, user code, or the process can do wrong, and the rule that answers it.

| What goes wrong | Where | What Spindle does |
|---|---|---|
| The model names a relationship outside the enum, or a hidden one | Lifecycle call | Tool error, nothing created (rules 10 and 11). |
| The model omits `name`, or required child arguments | Lifecycle call | Tool error from `minLength`, or `subagent_arguments_required` with field paths (rule 13). |
| Two sibling calls in one step both create under `maxInstances: 1` | Create transaction | Count and insert share one fenced transaction, so the second fails (rule 15). |
| Two handler invocations continue one singleton at once | Blocking wait | Each has its own wait row, bound to the session that takes its own entry (rules 31 and 32). |
| A continuation is admitted while the child's previous session is closing | Blocking wait | Its entry is not yet taken, so that close cannot answer it (rule 32). |
| The parent's origin ends between the call and the create's commit | Create transaction | The fence refuses the commit. No child exists. |
| The process dies after a create or a delivery commits, or after a claim and before the first entry is taken | Supervisor | The entry and its `wake` stay pending until a run takes it, and thread-ownership M3b decision 6 starts the thread. |
| The child's run is lost | Recovery | When `session_flow` names the lost flow, `execution_lost` closes the session, so recovery answers bound waits and writes the delivery in its transaction (rules 1, 4, and 38). A lost direct run on a parked child closes nothing. |
| The parent dies after the child answered its wait | Recovery | Recovery writes the committed answer as the call's result instead of the unknown-outcome error (thread-ownership M3b decision 4). |
| A child stalls without closing its session | Blocking wait | The wait ends with an error result once the child's subtree is not live (rule 36). |
| A child is answered and then terminated before the parent reads the answer | Blocking wait | The committed answer wins (rule 36). |
| A setup error or a setup refusal stops a run before it takes its entry | Start | `start_failed_at` is set, the entry stops waking the thread, waits on it end, and an `implicit` parent hears once (ownership decision 7, rule 38). |
| The caller of a direct run expires, is taken over, or is aborted while the run initializes its target | Start | Initialization writes under the run's own flow, so it completes or ends as an abort. The start obligation holds, and `start_failed_at` stays null (rule C35). |
| A child hits its turn limit | Close | The parent hears that the limit was reached without a result, with the last reply labelled, and a blocking call gets an error result (rules 5 and 38). |
| A child awaits a human who never answers | Blocking wait | The wait holds. Abort, terminate, or answer the child. |
| A result attachment was deleted or replaced before the close | Close | The delivery degrades to text with a note, and the close commits (rule 39). |
| The parent is terminated when the child closes | Close | The queue entry is dropped, and the close commits. |
| A child's secret reaches a result, an error, a notification, a label, or a file name | Upward crossing | Redacted with the child's secrets before admission (rule 43). |
| A hook returns a free-text `subagent_id` | `before_create_message` | The hook fails (rule 24). |
| A parent's hook writes to a child, or terminates it, and expires before the commit | Relayed write | The fence reads the chain at commit and refuses with `HandleExpired`, and nothing is admitted, written, or marked (rules C7, C16, and C30). |
| A tool with a `uses` list queues or invokes a tool on a child through a handle | Relayed admission, direct run | The target is checked against the writer's `uses` first. A target outside it makes `queueTool` throw and `invokeTool` return an error result, and nothing is admitted or claimed (rule C15). |
| Queued or invoked tool arguments, or a value written through a handle with `setValue`, `setEnv` as text, or a file write, hold a secret of the source | Admission, direct run, data write | The call fails, prints no value, and writes nothing (rules C9, C17, C22, and C24). |
| A parent's code injects or updates a message on a child whose hooks would see a secret of the parent | Relayed message write | The draft is redacted with the full set before the child's first hook (rules C23 and C36). |
| A parent's tool invokes a tool on a child that hangs, and the parent is aborted | Direct run on another thread | The abort reaches the child's direct run, which settles, so the parent's abort does not wait forever (rule C29). |
| A parent's code invokes a tool on a child that is running | Direct run on another thread | `ThreadBusy`, before any code runs (rule C24). |
| A child's handler makes a blocking create-or-continue on its parent that selects the child itself, or a cycle closes through another blocking wait | Blocking wait | `subagent_wait_cycle`, and no entry or wait row commits (rule C34). |
| The parent's flow is taken over by another process while a child's direct run writes for it | Direct run on another thread | The write is refused with `HandleExpired`, and the child's run still settles and releases its claim (rule C30). |
| Two threads' hooks write to each other through handles | Relayed message write | The write depth crosses, so `NestedWriteLimit` stops the chain (rule C27). |
| A secret is read with `env()` through a handle, then written on the reader's own thread | Relayed read | The value joined the reader's live set at the read, so the write redacts it (rule C18). |
| Another handle classifies a value after this handle took its set, or while its call waits for the gate, a claim, or a handoff preflight | Every relayed write, direct run | Each commit and the receipt read the full set of every thread of the crossing then, with the agents current in their transaction. Target code sees what the call's check let through, best effort (rules C36, C40, and C41). |
| A relayed `setEnv` name, `updateMessage` or `deleteMessage` id, or file path holds a secret | Relayed write | Refused with `SecretInValue`, never redacted: before any hook when the call's check finds it, else at commit (rule C36). |
| A caller reuses its buffer while a relayed `writeFile` waits for the store gate | Relayed data write | The bytes were copied in the call, so the stored file is the one the caller passed (rule C36). |
| A child's tool returns a value the child classifies, or a reference to a file in its own tree, through a relayed `invokeTool` | Direct run on another thread | The text is redacted at return. The reference is copied into the caller's tree, or dropped with a note, and the result keeps its status (rule C37). |
| A required parent hook fails to load | Hook resolution | `fatal_error` naming the relationship and the hook, or a refused creation for `after_thread_created` (rules 58 and 59). |
| `setEnv` meets a terminated descendant or a scoped declaration | Propagation | It skips the terminated one, and stops the walk at the declarer (rule 48). |
| A transferred `text` value is named in a child's prompt | Interpolation | Refused, because the `transfer` mark decides (rule 47). |
| Immediate relationships form a cycle | Definition check | `subagent_immediate_cycle`. |
| A parent and a child keep messaging each other | Durable wake | Each claimed run has its own step cap, and the wake starts the next. The tree runs until Ctrl-C, abort, or terminate, as two prompt sides with no `maxSessionTurns` run until `stepCap`. |

## 15. Decisions the spec leaves open

### For the operator

The operator decided these on 2026-12-01, after GPT-6.2 Astra and Gemini 4 Neon each answered them independently from a brief that named no preference. Where a model's objection changed the lead's first recommendation, the item says so.

1. **A blocking wait ends without an answer only when the child's subtree is not live** (rule 36). Neon found that the lead's first rule failed a child that waits on its own children. Astra preferred the literal spec, which holds the parent's thread until someone messages a stalled child.
2. **Terminating a parent terminates its descendants** (thread-ownership M3b decision 3). All three agreed. Client API section on thread deletion already treats a thread and its descendants as one set.
3. **A command waits for the work it caused in the addressed thread's subtree, reading live state from the database, and asks for a parked child's human answer** (thread-ownership M3b decision 5). Both models found the lead's first scope, the whole tree from its root, too wide, and its quiet test, local executions only, too narrow.
4. **`status` shows the label except over `terminated`, `failed`, and `awaiting_human`, and `statusText` always holds it** (section 1). Astra's middle option. It honors the package type and the Threads section 9.3 example, and keeps Neon's rule that a label never hides a failure.
5. **Errors deliver a failure message, and a turn limit delivers its own limit message, in `implicit` mode** (rules 5 and 38). Both models rejected the lead's first rule, which reported a turn limit as a returned result.
6. **One time-boxed recheck before the M3b-1 tests**, of the items both models named.
7. **`stopSession({ result })` delivers like `sessionStop` in `implicit` mode** (rule 38). Runtime section 8.3 over the package's comment. This reverses part of review finding 10.
8. **A start failure tells an `implicit` parent once** (rule 38).
9. **An abort ends a waited-on child's run only when no other wait is bound to its session** (thread-ownership M3b decision 2).
10. **Blocking plus `implicit` delivers twice**, the tool result and the queued message, as Subagents section 6.2 reads.

### Decided by this note

- The registry, the waits, and the session are tables and columns, not JSON on the parent, because `maxInstances`, status, and waits need indexed reads under concurrent writers.
- `subagent_create.arguments` is one object schema, validated per relationship when the call runs.
- No bootstrap model pass, no scoped-variable bootstrap endpoints before M4, and no synthesized lifecycle status messages (Threads section 9.2, a MAY).

## 16. To record in `DIVERGENCES.md` during the build

1. `statusText`, and a `status` that shows the label except over `terminated`, `failed`, and `awaiting_human`.
2. The end of a blocking wait over a stalled child (rule 36).
3. Cascading termination.
4. `subagent_immediate_cycle`.
5. `subagent_env_required` without a bootstrap request id, until M4.
6. Runtime section 7.3.1 orders child hooks "in prompt tool order", and Hooks section 1.3 by side and declaration. Spindle follows Hooks section 1.3 for relationships and uses prompt tool order only for handoffs.
7. `children` is a snapshot per handle.
8. On a child, a handoff does not change `ThreadState.arguments`, and creation keys win over handoff keys in interpolation (rules 29 and 30).
9. Rows 3 to 5 of rule 38's table, and the start-failure message. Row 5 follows Runtime section 8.3 over the package's documentation of `StopSessionOptions.result`.
10. `subagent_max_instances` as an `error_code`.
11. M3b-1 recorded "A relayed handle starts no work on the other thread" (rules C1, C13, and C17). M3b-6a narrows it, and M3b-6b deletes it and records "A write through a handle on another thread refuses a secret of the writer" (rules C17, C22, C24, C36, and C37). Section 6a, "The divergence and the ledger", holds the texts.
12. `subagent_wait_cycle` as an `error_code`, and the refusal of a blocking wait that would close a cycle (rule C34).

## 17. Not in M3b

- The scoped-variable bootstrap endpoints. They move to M4 with the server.
- Encryption of transferred values at rest, deferred with M2b's two statements.
- The bootstrap model pass for immediate spawns, a MAY.
- The disclosure of a child's hook ID, reason, and stage before a composition UI enables a relationship (Agents section 6). Spindle has no composition UI. The statement goes to M5 with the client API.
- Archival or eviction of idle children.

## 18. Ledger mapping

The ledger names 103 statements for M3b, about twice the 50 that `docs/plans/milestones.md` estimated. Each pull request below settles the statements listed for it. A statement listed for a later pull request stays `planned` or `partial` until then. The five bootstrap statements move to M4, one MAY becomes `not-implemented`, and one stays deferred with the M2b encryption statements.

- **M3b-1** (31, 3 of them partial today. After the narrowing of section 6a, `infrastructure:runtime:fc8cb7d6` and `specification:hooks:118d0ec4` stay partial when M3b-1 ends): `infrastructure:runtime:561548ef`, `infrastructure:runtime:8e8fb06b`, `infrastructure:runtime:a3334b21`, `infrastructure:runtime:b987b6e8`, `infrastructure:runtime:c146d0dd`, `infrastructure:runtime:c8fcd64f`, `infrastructure:runtime:ccbb1047`, `infrastructure:runtime:e32d5b36`, `infrastructure:runtime:e65dd4b8`, `infrastructure:runtime:f4e7b1f2`, `infrastructure:runtime:fc8cb7d6`, `specification:agents:2d27cbb9`, `specification:hooks:118d0ec4`, `specification:hooks:41d77a88`, `specification:subagents:0d1b886d`, `specification:subagents:33e1b504`, `specification:subagents:3890a235`, `specification:subagents:48abb804`, `specification:subagents:6900ef7a`, `specification:subagents:acaa04fa`, `specification:subagents:c2501258`, `specification:subagents:d1a641f8`, `specification:subagents:d4f8fd38`, `specification:subagents:d5c2f061`, `specification:subagents:fe1c0e17`, `specification:threads/messages:4f934f65`, `specification:threads:28e54701`, `specification:threads:9b4acd53`, `specification:threads:e6e64d26`, `specification:threads:ef0531e9`, `specification:threads:fd9152b3`.
- **M3b-2** (17, 2 of them partial today): `infrastructure:runtime:1a18a5ea`, `infrastructure:runtime:2d21d911`, `infrastructure:runtime:7e19608c`, `infrastructure:runtime:86cae814`, `infrastructure:runtime:9a6fefbb`, `infrastructure:runtime:e96197b3`, `infrastructure:runtime:ec175c0b`, `specification:subagents:5898017d`, `specification:subagents:72d479f3`, `specification:subagents:caab9448`, `specification:subagents:ce7cb361`, `specification:subagents:f90a913f`, `specification:threads/execution-state:d0569ee5`, `specification:threads/messages:3170d519`, `specification:threads/messages:5199f30e`, `specification:threads/messages:eef7a3ba`, `specification:threads:6a8e34ca`.
- **M3b-3** (4): `infrastructure:runtime:3a060edd`, `specification:agents:f990f511`, `specification:subagents:2adf940e`, `specification:threads:e674679a`.
- **M3b-4** (27, 2 of them partial today): `infrastructure:runtime:128dcfef`, `infrastructure:runtime:65371315`, `infrastructure:runtime:927e781c`, `infrastructure:runtime:aa3bc01f`, `infrastructure:runtime:ad46a01d`, `infrastructure:runtime:d58efebf`, `infrastructure:runtime:d9092106`, `infrastructure:runtime:d93cf063`, `infrastructure:runtime:df77dcf4`, `infrastructure:runtime:eb83472c`, `infrastructure:runtime:f89eb38a`, `specification:agents:38b9d170`, `specification:subagents:149f2374`, `specification:subagents:332f8028`, `specification:subagents:33a03ae5`, `specification:subagents:99c0788e`, `specification:subagents:bf140dbe`, `specification:subagents:f3d43096`, `specification:threads/messages:fabe486e`, `specification:threads:318dc3fd`, `specification:threads:4e919532`, `specification:threads:9e3d249c`, `specification:threads:d5168724`, `specification:threads:d5d4f874`, `specification:tools:1bd04cf2`, `specification:tools:70b6bb88`, `specification:tools:f50277e6`.
- **M3b-5** (17, 4 of them partial today): `distribution:packaging:e7c13b74`, `infrastructure:runtime:54b1505b`, `infrastructure:runtime:71c24464`, `infrastructure:runtime:a7507250`, `specification:agents:0e84ace1`, `specification:agents:33001fe2`, `specification:agents:3df5dfaf`, `specification:agents:695692ce`, `specification:agents:6b09f66f`, `specification:agents:ad921477`, `specification:agents:b7f504f1`, `specification:agents:fd653f22`, `specification:hooks:44aec096`, `specification:hooks:6fc64bc7`, `specification:hooks:9633e5d2`, `specification:hooks:b7d23996`, `specification:hooks:e1f01e0b`.
- **M4** (5): `infrastructure:runtime:100eb1d6`, `infrastructure:runtime:875c2e22`, `infrastructure:runtime:c36ba9d1`, `specification:subagents:1c066041`, `specification:subagents:c300b4f1`.
- **not-implemented** (1): `specification:subagents:34e53437`.
- **deferred** (1): `infrastructure:runtime:021cec7c`.

The pull requests and what each builds:

- **M3b-1, spawn and registry.** Sections 1 to 6a, sessions included, and thread-ownership M3b decisions 1, 5, 6, and 7, so that a child starts from its durable wake and `spindle run` waits for it. Rule 20 refuses `blocking`, `scopedEnv`, attachment properties, and `immediate` until the pull request that builds each. The human-answer part of decision 5 lands in M3b-3. Section 6a narrows relayed handles. The build refuses the methods of rule C1 with the error of rule C13, adds `authority.ts` with `cross` alone, moves the admission policy below the control (rule C9), adds the `uses` check of rule C15 and the `setValue` check of rule C17, and fixes the settings order of rules C2 and C3 and the one secret set of rule C6. It adds the `DIVERGENCES.md` entry of section 16 item 11, moves `infrastructure:runtime:fc8cb7d6` and `specification:hooks:118d0ec4` to `partial`, and rewrites the tests that section 6a names. It changes no local lifetime, deadline, or generation.
- **M3b-2, child to parent.** Sections 8 and 9. The design review of `56df693` raised a finding that belongs here, and M3b-1 leaves it to this pull request. Its finding 10 reads: "An implicit child lost in another process needs a parent delivery in M3b-2 even without a blocking wait. Its secret set is gone. Specify a fixed loss diagnostic then. Standalone `notifyParent` and `setStatus` also take effect during the callback. Fence and sanitize each then, reserving settlement for close-bound deliveries." M3b-2 decides the loss diagnostic that recovery delivers when the child's live set died with its process, and fences and sanitizes a standalone `notifyParent` or `setStatus` when it takes effect, keeping settlement for the deliveries a close makes. M3b-2 also gives the lifecycle tools to code inside a nested prompt (operator, 2026-12-02, from a Codex thread on PR #60). A prompt that a side invokes as a tool runs on that side, so its tools and hooks reach `subagent_create`, `subagent_message`, and `subagents` through `invokeTool` and `queueTool` with the owning side's relationships. The nested prompt's model is not offered them, because Subagents section 2.5 gives them to "the side's prompt" and says nothing of prompts it calls.
- **M3b-3, blocking waits and the tree's lifetime.** Section 7 and thread-ownership M3b decisions 2 to 4, with the CLI's human answer.
- **M3b-4, files, values, and immediate spawning.** Sections 10, 11, and 13. The design review of `56df693` raised a finding that belongs here, and M3b-1 leaves it to this pull request. Its finding 11 reads: "M3b-4 relayed messages accept attachments. The package permits inline bytes as well as references, so forwarding to ordinary admission can create target files directly. Specify inline-byte refusal or an explicit byte policy and sanitize copied file metadata before insertion in either direction. For a multi-hop handle, specify which source tree supplies the path and verify its version there. Exempt intentionally transferred, classified `scopedEnv` values from rule 17's blanket redaction." M3b-4 decides whether a relayed attachment may carry inline bytes, sanitizes copied file metadata in both directions, names the tree a multi-hop handle's path resolves in and checks its version there, and keeps a classified `scopedEnv` value out of rule 17's redaction.
- **M3b-5, parent hooks.** Section 12.
- **M3b-6, relayed handles that match the spec.** Section 6a as revised on 2026-12-04, in two pull requests. M3b-6a opens the members whose call awaits no code of the target: `runAgent`, `setEnv`, the file writes, `deleteMessage`, `notifyParent`, and `setStatus`, with the data parts of rule C36 and `Authority.writer`. M3b-6b opens `injectMessage`, `updateMessage`, and `invokeTool`, and builds rules C34 to C38. It covers `infrastructure:runtime:fc8cb7d6` and `specification:hooks:118d0ec4`. `docs/plans/briefs/m3b-6.md` is the brief.

Each build reads the Subagents page and Runtime sections 7, 8, and 10 for statements that carry no keyword, and adds the ones it finds to `requirements.extra.json`.
