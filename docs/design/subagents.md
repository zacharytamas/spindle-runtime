# Subagents

**Status.** Draft for milestone M3b, revised on 2026-12-01 after GPT-6.2 Astra's adversarial review of the first draft (`ac8f25a`), which found 14 blocking defects, again after its recheck of `0035aa5`, which found 8 of them partly fixed and 4 new defects, once more by the lead for the 7 edge cases its second recheck of `8e483ae` found, a fourth time for the operator's decisions of 2026-12-01, taken after GPT-6.2 Astra and Gemini 4 Neon each answered the open questions independently (section 15), and a fifth time for section 6a, after GPT-6.2 Astra's third recheck of the M3b-1 build at `6d495d5` found six defects of one class. Written from Standard Agent Specification 0.2.0 (`f462a67`), `@standardagents/spec` as installed, and Spindle at `c576279`. Section 15 lists the choices the operator can overrule. How a parent's flow and a child's flow live and end together is in `docs/design/thread-ownership.md`, section "Decisions for M3b".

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

**Blocking waits, a new `subagent_waits` table.** One row per waiting invocation. Columns are `wait_id` (a UUID made when the invocation starts), `child` (the reference), `origin` (the parent flow id, plus the sequence of the stored call message whenever the lifecycle call has one, which is true of a model call and of a `queueTool` call that the drain stored as a caller), `entry_seq` (the child queue entry the wait admitted), `session_id` (null until the child takes that entry, section 7), and the answer, `outcome`, `result`, and `attachments`, null until the session closes.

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
13. **`subagent_create`** takes `agent`, a string whose `enum` is the view's relationship names, `name`, a string with `minLength: 1`, and `arguments`, an object. Spindle validates `arguments` against the chosen child's side A `requiredSchema` when the call runs, because one JSON Schema cannot tie `arguments` to the value of `agent` in a form that providers accept. Missing or invalid fields fail with a `ToolResult` whose `error_code` is `subagent_arguments_required` and whose `error_data` is `{ missing: [paths], invalid: [paths] }` (`specification:subagents:d1a641f8`).
14. **`subagent_message`** takes `agent` (the same `enum`), `reference`, `content`, and an optional `attachments` array of paths in the parent's tree. The reference must name a child of the parent spawned under that relationship, or the call fails. It queues a `user` message on the child (section 6).
15. **`maxInstances`** counts the parent's registry rows for that relationship whose child is not terminated. A create that would exceed it fails with `error_code` `subagent_max_instances`, and its text names the cap and the existing references, and suggests `subagent_message` (`infrastructure:runtime:b987b6e8`). The count and the insert share one transaction fenced on the parent's origin.
16. **Create-or-continue.** With `blocking: true`, `maxInstances: 1`, and a live instance, `subagent_create` messages that instance and waits for the session that takes the message (section 7). The new `arguments` are validated and not stored.

### What a create writes

17. One transaction, fenced on the parent's origin, writes the child's `threads` row (`parent_id`, `agent_id`, `creation_arguments`, and `arguments` equal to it), the registry row, the child's transferred values (section 10), the copied attachments (section 11), and the child's first queue entry, with `wake` set. That entry is a `user` message whose content is `arguments[initUserMessageProperty]` when that is a string, else the JSON text of `arguments`. `initAgentNameProperty` names the field whose string becomes `thread_name`, else `name` does (`infrastructure:runtime:8e8fb06b`, `df77dcf4`).
18. The child's run starts from its first entry's `wake`, as thread-ownership M3b decision 6 defines. The child's first run calls `after_thread_created` before it takes any entry (decision 7).
19. `after_subagent_created` runs on the parent after commit, with the parent's state and a relayed handle on the child (section 6). Its failure is logged and does not undo the create.
20. A non-blocking create returns `{ reference, relationship, status }`. A blocking create returns the answer of its wait (section 7). A relationship option or argument that a later pull request builds (`blocking`, `scopedEnv`, `initAttachmentsProperty`, `immediate`, and the `attachments` of `subagent_message` and of a relayed `queueMessage` or `injectMessage`) is refused by the pull requests before it with an error that names the one that builds it, so no public operation ships ahead of what it needs (recheck finding 15).

## 5. Perspective and provenance

21. Traffic from a parent enters the child as `role: 'user'`.
22. Traffic from a child enters the parent as `user` when the relationship is owned by side A and `assistant` when it is owned by side B (`specification:threads/messages:3170d519`). The registry row's `side` decides it, so a later edit of the parent's definition cannot reroute an existing child.
23. Every message a child's traffic creates in its parent carries `subagent_id`, and `metadata.subagent_id`, set to the child's reference. A message a parent sends a child carries `metadata.forwarded_from`, the parent's thread id. Routing never reads them (`specification:threads/messages:5199f30e`).
24. A `before_create_message` hook may set `subagent_id` to null or to the reference of a child of this thread. Any other value fails the hook, as a hook that returns a taken message id fails it today (`specification:hooks:41d77a88`). A hook's values for the eight projected fields are ignored.

## 6. `ThreadState` across threads

25. `children` is the registry of this thread, read once per handle, on the first access, so a step that never reads it pays nothing (M3b-1 build: reading it when the handle was built cost a step 2.1 ms to 7.1 ms at 1000 children). It is a property in the package type, so it cannot query SQLite on every access. A handle built later sees later children.
26. `getChildThread(reference)` returns a relayed handle on a child of this thread, else `null`. `getParentThread()` returns a relayed handle on the parent, or `null` on a root (`specification:threads:28e54701`).
27. **Authority is a chain.** Section 6a defines it for every crossing. A write through a relayed handle, and every write by work it runs in its own call, such as a direct tool that `invokeTool` runs on an idle child, commits only while every authority it was reached through still holds (rules C7 and C8, review finding 7). An admission ends the chain (rule C12, recheck new defect 3).
28. A relayed handle acts on its target as an external caller, because its authority has no flow (rule C4). It has `execution: null`. It cannot call `stopSession` or `notifyParent` for the target, because both act on the caller's own session.
29. **Two argument objects, each with one reader.** `ThreadState.arguments` on a child is `creation_arguments`, on every run and through every handle (`specification:threads:ef0531e9`). `threads.arguments` holds the invocation arguments. A create writes it equal to `creation_arguments`, and a handoff inside a child replaces it with the handoff's own arguments, as M2b does on a root. A side prompt's `requiredSchema` validates `threads.arguments` alone, so a strict handoff target sees only the keys it was given. A nested prompt tool validates its own call's inputs, as today, and never thread arguments. The handoff rule is recorded in `DIVERGENCES.md`.
30. **Interpolation on a child.** Both sides of a child render with the top-level keys of `creation_arguments`, then the keys of the validated `threads.arguments` that `creation_arguments` lacks, in every included prompt as well (`specification:subagents:3890a235`). Creation keys win, because Subagents section 5.1 makes them available on every activation for the life of the thread (recheck 2). A side with no `requiredSchema` renders the stored objects, which side A's schema validated at create. Today `assemble.ts` passes arguments to rendering only after a schema validates them, so side B of a child would see none (review finding 6).

## 6a. Crossings

A crossing is a point where work for one thread acts on another thread, or where a callback hands what it may do to code it starts. Three review rounds of M3b-1 found the same defect at a new site each time. A crossing kept the write fence and lost the source's secrets, or kept the secrets and lost the deadline, because the build threaded each fact through each call site by hand. This section replaces that threading with one value, made in one module and read in three places. It replaces rule 27, says where rule 43 applies, and extends ownership decisions 1, 5, 6, and 7. The appendix at its end lists today's sites and the rule that covers each.

### The value

C1. **One value, `Authority`, carries every fact a crossing must keep.** It names the thread it acts on and holds six facts.

- `flowId`, the flow it acts for, or null for a caller that acts on the thread from outside, as a relayed handle and a CLI command do.
- `chain`, the authorities it was reached through, outermost first, each as a thread id and a write origin.
- `refusal`, a function that returns why the authority no longer holds, or nothing while it holds. It covers its own callback (returned, rejected, past its deadline, aborted), the run it belongs to (ended, aborted, handed off), and every authority it was derived from.
- `secrets`, the classification of its thread, whose `values` set is the live set of its outermost source. It is that same object and never a copy, so a secret the source learns after a handle was taken is still redacted.
- `deadlineNanos`, the earliest monotonic deadline of every boundary above it, or none.
- `depth`, the hook write depth that `NestedWriteLimit` bounds. Today it travels as `writeCall` through five signatures, and a relayed write starts again at 0.

An authority **crossed** when its flow is null and its chain is not empty. Only a handle on another thread, and the callbacks that handle runs, has such an authority.

C2. **The settings a run reports with are a fact of the tree, not of the value.** The observer, `onHold`, the caps, the provider, the tool time limit, and the printing secret set are held by the supervisor, one entry per tree, keyed by the tree's root thread. Every run the supervisor starts in a tree reads that entry when it claims, and `childOutput` labels it for its own thread. So a run reports to the command that is current when it starts. A per-write fact would carry the observer of the command that built a handle into every run the handle starts later, which is finding 2 in another form. The fence reads no setting, and no text is redacted with one, so nothing a crossing checks depends on them.

C3. **Only an admitted human send replaces a tree's settings.** `send` publishes its settings for its tree after the admission commits, and the publish takes the admission's receipt as its argument, so no path reaches it before the entry is durable. A send that admission refuses, for an invalid option or a terminated thread, changes nothing. Only an admitted send clears the stop flag that a first Ctrl-C sets (ownership decision 5). Every other caller that opens a tree, a control, `stateAtRest`, or a takeover, registers the tree with the supervisor's defaults when it has no entry and never replaces one.

### Who builds it

C4. **`execution/authority.ts` is the only module that makes an `Authority`, and it has four builders.** The type is nominal, through a brand that no other module can spell, so a value of the same shape made elsewhere is a type error.

- `root(run, through?)` is the authority of a run. Its flow and its refusal are the run's. Without `through` its chain is empty, it has no deadline, and its depth is 0. With `through`, the authority of the caller of a direct call, its chain is `through`'s chain followed by `through`, and its secret values, deadline, and depth are `through`'s. It is refused when `through` is.
- `external(thread, values?)` is the authority of a caller outside any execution, a CLI command, an endpoint, or `stateAtRest`. It has no flow, an empty chain, no refusal, and no deadline. Its secret values are the caller's printing set when it has one.
- `enter(parent, limit)` is the authority of one callback, a hook call, a tool call, an argument validation, a handler call, or a nested prompt. It returns the `Callback` with it. Thread, flow, chain, and secret values are `parent`'s. Its deadline is its callback's, which starts at `parent`'s and which `limit` can only lower (`docs/design/secrets.md` section 5.3, rules 2 to 5). Its refusal adds the callback's own end to `parent`'s. A hook call's depth is `parent`'s plus 1. `Callback`'s constructor takes an `Authority`, so no user code runs with a deadline that did not come from one.
- `cross(from, target)` is the authority of a handle on `target`. It has no flow, so it acts on `target` as an external caller (rule 28). Its chain is `from`'s chain followed by `from`. Its secret values, deadline, and depth are `from`'s, and it is refused when `from` is. Its classification is `target`'s, learned into `from`'s live set, so redaction through the handle only widens.

`originOf(authority)` makes the `WriteOrigin` the store reads. A lint rule beside the two in `packages/runtime/lint/` rejects an object literal with `kind: "handle"` or `kind: "flow"` outside `authority.ts` and `store/`.

C5. **Each kind of crossing derives its value from its caller's value in one call.**

| Crossing | Built by |
|---|---|
| `getChildThread`, `getParentThread`, and the child handle of `after_subagent_created` | `cross(caller, target)`, once per hook call for `after_subagent_created` (rule 19) |
| `invokeTool` on a thread at rest, through any handle | `root(run, caller)` for the direct run |
| A hook call, a tool call, a validation, a handler call, a nested prompt | `enter(caller, its limit)` |
| A lifecycle call | its tool call's `enter`, so its create transaction, its child handles, and its admissions all take it |
| A child's initialization | `root(run)` of the run that initializes, then `enter` for each `after_thread_created` hook |
| A queued admission (`queueMessage`, `queueTool`, `runAgent`, `subagent_message`, a create's first entry, a delivery) | none, because admission consumes the caller's authority (rule C12) |
| A human send, a CLI command, an endpoint | `external(thread, the command's printing set)` |

C6. **An execution owns one authority and one secret set.** The `Execution` constructor takes the tree's settings and an optional `through`, and makes `root(run, through)` once. Its secret values are `through`'s when given, else the settings' printing set, else a fresh set. Its initialization, its steps or its direct tool, and every boundary inside it derive from that authority by `enter`. So initialization and the run redact with one set, as they share one `state.context` (`docs/design/sides-and-turns.md` rule 6).

### Where it is applied

C7. **The fence reads only the authority.** Every store mutator that commits an effect user code asked for takes `originOf(authority)`. The fence (`database.fence`) checks the flow, the refusal, and every link of the chain at commit. The runtime's own transitions, claim, take, complete a turn, release, and recover, take a flow id and commit nothing user code asked for.

C8. **A settlement fences what user code asked for on the chain of the run's authority.** The settlement transaction has two parts. The release, with the run status and the queue decision, is the runtime's and is checked against the flow alone. The session action, with its result, notification, and status (rules 1, 4, and 42), was asked for by code inside the run and is checked against the chain of the run's root authority. The callback that asked has always returned by then, so its own refusal is not read. When a link of the chain has ended, the session action is dropped and the release commits, so the session stays open and its waits hold. A close that the run's own end causes, `step_error`, `fatal_error`, or `execution_lost`, is the runtime's and commits as rule 39 says. For a run with an empty chain, which is every run but a direct run that a callback started, the settlement is today's.

C9. **Text that crosses is redacted with the authority's live set before any hook of the target sees it.** The target's write pipeline, `prepareWrite` and `updateMessage` in `messages.ts`, takes the authority. When the authority crossed, the pipeline redacts the draft's text fields, its metadata, and its attachments' display fields with `authority.secrets.values` before the first `before_create_message` or `before_update_message` hook, runs the hooks, and redacts again as today. Admission (`queuedMessage`) already redacts before anything stores the entry. The upward texts of a close (rule 43) are written under the child run's root authority and redacted with its set. A write whose authority did not cross keeps today's order, so a thread's own hooks still see its own text. A value that passes from code to code is not text that crosses. That covers a direct call's arguments and its returned `ToolResult`, and a value read with `env()` through a handle. They reach user code and no pipeline, as within one thread, and the code that writes them redacts them with the same live set.

C10. **Every user-code boundary runs under its authority's deadline.** `enter` makes every `Callback`, so every hook, tool, validation, handler, and nested prompt has a deadline taken from its caller's authority. `cross` and `root(run, through)` copy the caller's deadline. A hook of the target that a relayed write runs inherits the deadline of the hook that wrote, as a nested write's hook does within one thread (`docs/design/secrets.md` section 5.3, rule 2).

### What ends it

C11. **An authority ends at the first of these.** Its callback returns, rejects, times out, or is aborted (thread-ownership decision 6 of the M1-6 round). Its run ends, is aborted, or loses its claim. An authority it was derived from ends. An authority from `cross` has no lifetime of its own, so a handle lasts as long as the callback that took it, and a handle reached from `external` lasts as long as its caller holds it.

C12. **Admission ends every fact of the value.** An entry that a crossing admits is redacted with the caller's live set and fenced on the caller's authority in the admission's transaction. Nothing of the authority is stored with it. The chain ends, so the flow that takes the entry is not bound by the handle. The deadline ends, so queued work runs with fresh budgets (`docs/design/secrets.md` section 5.2, the `queueMessage` row). The secret set ends, so the run that takes the entry redacts with its own set (rule C6). The depth ends. The run reports with its tree's settings at its claim (rule C2). The entry keeps only data, its text, `wake`, and its provenance (rule 23). An admission through a crossed authority sets `wake`, as the runtime's own admissions in ownership decision 6 do.

### How it meets the rest

- Rules 25, 29, and 30 read no fact of a crossing and are unchanged.
- Rule 26. `getChildThread` and `getParentThread` build their handles with `cross` (rule C5).
- Rule 27 keeps its number as a pointer to rules C7, C8, C11, and C12.
- Rule 28 is unchanged. The null flow that `cross` gives is what makes the handle an external caller.
- Rule 43 keeps its list of upward texts. Rule C9 says where and with which set they are redacted.
- Section 7, built by M3b-3, and section 8, built by M3b-2, write waits, answers, and deliveries. A wait's row and its deletion take the lifecycle call's authority (rules 31 and 35). A close that user code asked for is a session action under rule C8.
- Ownership decision 1. A write from a parent's tool or hook to a child is fenced on the authority that reached it (rule C7).
- Ownership decisions 2 to 4. Abort, terminate, and recovery are runtime transitions under rule C7, and a lost run's close is the runtime's under rule C8.
- Ownership decision 5. A command waits for every run this supervisor started, whatever settings it reports with. The stop flag of a first Ctrl-C clears only on an admitted send (rule C3).
- Ownership decision 6. A claim for a start obligation reads its tree's settings (rule C2).
- Ownership decision 7. Initialization runs under the run's root authority (rule C6).

### What the build deletes

- `StateContext.chain`, `source`, `secrets`, and `writeCall`, and the deadline it reads from `call`, `callback`, and `promptCallback`. They become `authority`. `call` stays for the hook name that `HookExpired` reports.
- `ToolContext.chain`, `secrets`, `deadlineNanos`, and `expired`, and `HookScope.deadlineNanos`. They become `authority`.
- `DirectCall.deadlineNanos`, `secrets`, `chain`, and `writeCall`, and the `writeCall` parameter of `stateFor`, `executeTool`, and `invokeTool`. They become `authority`.
- The `chain` parameter of `attach` and of `withInitialization`, the secret sets that `initialize` and `directExecution` allocate, and the two-way copy of secret values in `direct.ts`.
- `contextOrigin`, `chainOf`, the links that `afterCreated` and `messageChild` build by hand, and the origin that `initialize` builds.
- The `secrets`, `chain`, and `source` options of `atRest`, and the `target`, `chain`, `source`, and `sourceSecrets` parameters of `relayedState`, which the authority replaces.
- The settings that a `ThreadControl` captures, and the supervisor's per-thread `opened` map.

The build adds `authority.ts` with four builders and `originOf`, an `Authority` parameter on the write pipeline, the settlement, and each `ThreadControl` method, the tree's settings map, and the lint rule of C4.

### Findings 1 to 6 of the third recheck

1. **Hooks see a secret before redaction.** Rule C9. A relayed `injectMessage` or `updateMessage` reaches the target's pipeline with a crossed authority, and the pipeline redacts with the source's live set before the first hook. No caller can skip it, because the redaction is inside the pipeline and keyed by the authority every caller must pass.
2. **Takeover settings are keyed per thread.** Rule C2. Settings are keyed by the tree's root and read at claim, so a send to a child replaces the one entry that a takeover of its sibling reads.
3. **A rejected send replaces the active settings.** Rule C3. The publish takes the admission's receipt, which a refused send never has.
4. **A session close skips the chain.** Rule C8. The settlement checks the session action against the chain of the direct run's root authority, which `root(run, through)` built from the relayed caller.
5. **No deadline through a relayed handle.** Rules C4 and C10. `cross` copies the caller's deadline, `root(run, through)` copies the handle's, and a validation's `Callback` comes from `enter`, which has no deadline but one an authority gives.
6. **`state.context` leaks a secret across secret sets.** Rule C6. Initialization and the run derive from the one root authority the `Execution` made, so they share one secret set, as they share one context.

### Choices the lead can overrule

- **The write depth crosses** (rule C1). A hook chain that writes back and forth between two threads is bounded by `NestedWriteLimit`, as within one thread. Today it starts again at 0 on each crossing and is bounded only by the deadline, which rule C10 now carries.
- **A direct call's arguments pass to the target's tool as they are** (rule C9). The target's tool and its own hooks can then see a value the caller knew. The other choice refuses a direct call whose arguments hold a secret the caller knows, as `queueTool` does (ownership decision 10 of the M1-6 round). Code on either thread can already read the other thread's values with `env()` through a handle, so refusal protects little.
- **A direct run reports with its tree's settings** (rule C2). Today it runs with the supervisor's defaults alone, so a tool time limit or a provider that a command passed does not reach it.
- **Only a crossed write is redacted before hooks** (rule C9). The other choice redacts every write before its hooks, which would also hide a thread's own secrets from its own hooks.

### Appendix. The crossings inventory

`node packages/runtime/scripts/crossings.ts` lists every site that builds or passes a write origin, a chain, a secret set, a deadline, or a run's settings in an expression that names another thread, a chain, a relayed handle, or a tree. At `6d495d5` it found 60 such sites and 53 local ones. It reads text, not types, so the list after it names the local sites that a crossing reaches without naming one. Each line gives the site, the facts, and the rule that covers it after the build.

- `execution/Execution.ts:316` origin. C8, the release on the flow and the session action on the chain (finding 4).
- `execution/ThreadSupervisor.ts:176` settings. C2 and C3, one entry per tree, published on admission (finding 2).
- `execution/ThreadSupervisor.ts:240` settings. C2, read at claim, labelled per thread.
- `execution/ThreadSupervisor.ts:241` settings. C2.
- `execution/ThreadSupervisor.ts:304` chain, settings. C6, the `Execution` makes its root authority, and C2.
- `execution/ThreadSupervisor.ts:311` settings. C2, a re-claim reads the tree's entry.
- `execution/ThreadSupervisor.ts:324` settings. C2 and C6.
- `execution/ThreadSupervisor.ts:346` settings. C2 and C12.
- `execution/ThreadSupervisor.ts:359` settings. C2.
- `execution/ThreadSupervisor.ts:375` settings. C3, registers and never replaces.
- `execution/ThreadSupervisor.ts:376` settings. C2, a control captures no settings.
- `execution/ThreadSupervisor.ts:380` settings. C2 and C5.
- `execution/ThreadSupervisor.ts:381` settings. C2.
- `execution/ThreadSupervisor.ts:391` chain, settings. C4 `root(run, through)`, and C2.
- `execution/ThreadSupervisor.ts:433` origin. C7, a runtime transition.
- `execution/ThreadSupervisor.ts:537` settings. C3 (finding 3).
- `execution/ThreadSupervisor.ts:542` origin. C4 `external`, then C3.
- `execution/child-start.ts:31` secrets. C6 (finding 6).
- `execution/child-start.ts:33` origin, secrets. C6.
- `execution/child-start.ts:40` to `:42` origin. C6 and C7, `originOf` the run's root authority.
- `execution/direct.ts:35` and `:37` secrets. C6.
- `execution/direct.ts:56` chain. C4 `root(run, through)`.
- `execution/direct.ts:62` secrets. C6, a classification over the run's one set.
- `execution/direct.ts:67` deadline. C4 and C10.
- `execution/handoff.ts:99` origin. C7, `originOf` the handoff's `enter`. A handoff stays in its thread and carries the chain only inside a direct run.
- `execution/handoff.ts:106` secrets. C6, the handoff's classification over the run's one set.
- `execution/subagents.ts:131` chain. C4, deleted.
- `execution/subagents.ts:177` origin. C5, `cross` of each hook call's `enter`.
- `execution/subagents.ts:179` handle. C5.
- `execution/subagents.ts:181` chain. C4.
- `execution/subagents.ts:182` handle. C2 and C5.
- `execution/subagents.ts:241` handle. C2 and C12.
- `execution/subagents.ts:255` secrets. Not a crossing. A fresh set for a boolean flag read, with which no text is redacted.
- `execution/subagents.ts:278` origin. C5 `cross`, then C12.
- `execution/subagents.ts:283` chain. C4.
- `execution/subagents.ts:287` secrets, handle. C9 at admission and C12.
- `execution/thread-state.ts:303` origin. C7 and C11, `originOf` the state's authority.
- `execution/thread-state.ts:407` write. C9 (finding 1).
- `execution/thread-state.ts:438` secrets, handle. C12.
- `execution/thread-state.ts:447` secrets, handle. C12.
- `execution/thread-state.ts:577` handle. C12, `wake` when the authority crossed.
- `execution/thread-state.ts:596` handle. C5, `root(run, caller)`.
- `execution/thread-state.ts:601` deadline. C4 and C10 (finding 5).
- `execution/thread-state.ts:603` secrets. C4 and C6.
- `execution/thread-state.ts:621` deadline. C10, a nested call within one thread, `enter`.
- `execution/thread-state.ts:703` chain. C4 `cross`.
- `execution/thread-state.ts:705` secrets, handle. C4 `cross`, which carries the deadline that this call drops today (finding 5).
- `execution/thread-state.ts:848` and `:851` secrets. C4, `external` or `cross` supplies the set.
- `execution/thread-state.ts:867` chain. C4, deleted.
- `execution/thread-state.ts:888` secrets. C4.
- `execution/tool-scope.ts:31` deadline. C10, the hook scope takes the authority.
- `execution/tool-scope.ts:63` secrets. C6.
- `execution/tool-scope.ts:68` chain. C4 and C6.
- `execution/tools.ts:289` and `:295` origin, chain. C7, deleted with `contextOrigin`.
- `execution/tools.ts:304` secrets. Not a crossing. The side's own flags, read with its own set.

Local to the scanner, reached by a crossing.

- `execution/messages.ts:162` and `:298`, the redaction of the write pipeline. C9 (finding 1).
- `execution/thread-state.ts:383`, the write context of a handle. C9.
- `execution/thread-state.ts:425`, a relayed `updateMessage`. C9.
- `execution/subagents.ts:103`, a child's argument validation. C10 (finding 5).
- `execution/tools.ts:217` and `:232`, a tool's validation and its call. C10.
- `execution/hooks.ts:432`, each hook call. C10, so a target's hooks under a relayed write inherit the writer's deadline.
- `execution/prompt-tool.ts:175`, `execution/handoff.ts:54`, and `execution/handler.ts:119`. C10.
- `execution/step.ts:450` and `:470`, a run's secret set. C6.
- `store/RunStore.ts:304`, `claimDirect`. C7.
- `store/RunStore.ts:523`, `settle`, whose `{ flowId }` parameter the scanner cannot see. C8 (finding 4).

The other local sites build a classification over the run's live set (`registry-secrets.ts`, `prepare-sides.ts`, `learnToolVariables` in `tools.ts` and `drain.ts`), are the CLI's own printing set (`cli/shared.ts`), or are the store's runtime checks against a flow. None of them crosses.

## 7. Blocking waits

31. **A wait is bound to one session by the entry it admitted.** A blocking create or create-or-continue makes a `wait_id`, admits its message to the child, and inserts its `subagent_waits` row with that entry's sequence, in one transaction fenced on the caller's origin. Two concurrent invocations make two rows and never share one (review finding 2).
32. The transaction that delivers entry `entry_seq` to the child writes the child's current `session_id` (rule 2 opens one if none is open) into every wait with that `entry_seq`. A wait whose entry has not been taken has no session, so a close of an earlier session cannot answer it.
33. A closing settlement writes `outcome`, `result`, and the copied result attachments into every wait bound to its `session_id`.
34. The waiting invocation observes its row in SQLite. The supervisor's 250 ms tick wakes it, and an in-process signal wakes it at once when the child ran locally. The child can settle in another process.
35. **Acknowledgement is atomic with the tool result.** the parent's transaction that stores the lifecycle call's result also deletes the wait row, answered or not. A wait from a handler's or a hook's `invokeTool` has no stored result, so the invocation deletes its row in a fenced transaction before it returns the answer to user code (review finding 3).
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

50. **One rule for every crossing.** When a write names attachments and its target thread is not the thread the paths belong to, Spindle copies each file into the target's `/attachments/<uuid>` in the write's transaction, and the stored reference names the target-local path. The crossings are `initAttachmentsProperty`, `subagent_message` attachments, `queueMessage` and `injectMessage` through a relayed handle, and a close's result attachments.
51. A reference names a version. An `AttachmentRef` carries the `id` that names one version of the file (`docs/design/thread-files.md` section 1). The copy checks that the source path still holds that `id`. A path alone, from a tool argument, names the file the path holds when the write runs.
52. A copy inserts one `files` row naming the source's `content_id`, so no bytes are copied and the 256 MiB transaction limit does not count it. It keeps `name` (redacted by rule 43 when crossing upward), `mime_type` (replaced by `application/octet-stream` when it holds a child's secret, as `tools.ts` does for a new attachment), `size`, `metadata`, `width`, and `height`.
53. Outside a close, a missing path, a changed version, or a directory fails the write and copies nothing. Inside a close, rule 39 applies.

## 12. Parent hooks

54. **Sources.** For an active prompt, the child sources are the enabled relationships of side A in declaration order, then of side B, then the active prompt's agent tools (handoffs) in prompt tool order. Hidden enabled relationships count (`specification:agents:ad921477`). Relationships follow Hooks section 1.3. Handoffs come after, because Agents section 6 composes them and gives no order.
55. **Order at one position.** All sources' `before_parent` requirements in source order and `parentHooks` order, then the base set (the prompt's `hooks`, else the agent's), then all sources' `after_parent` requirements in the same order. A requirement with no `stage` is `after_parent`.
56. **Every requirement runs as its own invocation.** Two aliases that require the same hook each run it, each with its own provenance, `{ kind: 'child', relationshipName, agentName, package }` (`specification:hooks:44aec096`). Deduplication applies only inside the base set, as `selectHooks` does today (review finding 12).
57. **At rest**, an ordinary operation has no active prompt, and its hooks are the agent's `hooks` only, as Hooks section 1.3 says.
58. **`after_thread_created`** is composed. Its sources are the relationships of both sides, and its base set is the agent's `hooks`. Composition is resolved, which is declarative, in the creation transaction, and a resolution failure refuses the creation. A root thread is not created, and a child create fails with a tool error. A hook that resolved at creation but fails to load when the child's first run calls it (decision 7) settles that run `failed` with `fatal_error`, which no session turn caused, so by rule 1 it closes nothing. The child exists and reports `failed` (recheck finding 12).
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
| A child hits its turn limit | Close | The parent hears that the limit was reached without a result, with the last reply labelled, and a blocking call gets an error result (rules 5 and 38). |
| A child awaits a human who never answers | Blocking wait | The wait holds. Abort, terminate, or answer the child. |
| A result attachment was deleted or replaced before the close | Close | The delivery degrades to text with a note, and the close commits (rule 39). |
| The parent is terminated when the child closes | Close | The queue entry is dropped, and the close commits. |
| A child's secret reaches a result, an error, a notification, a label, or a file name | Upward crossing | Redacted with the child's secrets before admission (rule 43). |
| A hook returns a free-text `subagent_id` | `before_create_message` | The hook fails (rule 24). |
| A parent's hook starts a tool on a child and then expires | Relayed write | The chain check refuses the tool's later writes and its session action, and the run still releases its claim (rules C7 and C8). |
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

## 17. Not in M3b

- The scoped-variable bootstrap endpoints. They move to M4 with the server.
- Encryption of transferred values at rest, deferred with M2b's two statements.
- The bootstrap model pass for immediate spawns, a MAY.
- The disclosure of a child's hook ID, reason, and stage before a composition UI enables a relationship (Agents section 6). Spindle has no composition UI. The statement goes to M5 with the client API.
- Archival or eviction of idle children.

## 18. Ledger mapping

The ledger names 103 statements for M3b, about twice the 50 that `docs/plans/milestones.md` estimated. Each pull request below settles the statements listed for it. A statement listed for a later pull request stays `planned` or `partial` until then. The five bootstrap statements move to M4, one MAY becomes `not-implemented`, and one stays deferred with the M2b encryption statements.

- **M3b-1** (31, 3 of them partial today): `infrastructure:runtime:561548ef`, `infrastructure:runtime:8e8fb06b`, `infrastructure:runtime:a3334b21`, `infrastructure:runtime:b987b6e8`, `infrastructure:runtime:c146d0dd`, `infrastructure:runtime:c8fcd64f`, `infrastructure:runtime:ccbb1047`, `infrastructure:runtime:e32d5b36`, `infrastructure:runtime:e65dd4b8`, `infrastructure:runtime:f4e7b1f2`, `infrastructure:runtime:fc8cb7d6`, `specification:agents:2d27cbb9`, `specification:hooks:118d0ec4`, `specification:hooks:41d77a88`, `specification:subagents:0d1b886d`, `specification:subagents:33e1b504`, `specification:subagents:3890a235`, `specification:subagents:48abb804`, `specification:subagents:6900ef7a`, `specification:subagents:acaa04fa`, `specification:subagents:c2501258`, `specification:subagents:d1a641f8`, `specification:subagents:d4f8fd38`, `specification:subagents:d5c2f061`, `specification:subagents:fe1c0e17`, `specification:threads/messages:4f934f65`, `specification:threads:28e54701`, `specification:threads:9b4acd53`, `specification:threads:e6e64d26`, `specification:threads:ef0531e9`, `specification:threads:fd9152b3`.
- **M3b-2** (17, 2 of them partial today): `infrastructure:runtime:1a18a5ea`, `infrastructure:runtime:2d21d911`, `infrastructure:runtime:7e19608c`, `infrastructure:runtime:86cae814`, `infrastructure:runtime:9a6fefbb`, `infrastructure:runtime:e96197b3`, `infrastructure:runtime:ec175c0b`, `specification:subagents:5898017d`, `specification:subagents:72d479f3`, `specification:subagents:caab9448`, `specification:subagents:ce7cb361`, `specification:subagents:f90a913f`, `specification:threads/execution-state:d0569ee5`, `specification:threads/messages:3170d519`, `specification:threads/messages:5199f30e`, `specification:threads/messages:eef7a3ba`, `specification:threads:6a8e34ca`.
- **M3b-3** (4): `infrastructure:runtime:3a060edd`, `specification:agents:f990f511`, `specification:subagents:2adf940e`, `specification:threads:e674679a`.
- **M3b-4** (27, 2 of them partial today): `infrastructure:runtime:128dcfef`, `infrastructure:runtime:65371315`, `infrastructure:runtime:927e781c`, `infrastructure:runtime:aa3bc01f`, `infrastructure:runtime:ad46a01d`, `infrastructure:runtime:d58efebf`, `infrastructure:runtime:d9092106`, `infrastructure:runtime:d93cf063`, `infrastructure:runtime:df77dcf4`, `infrastructure:runtime:eb83472c`, `infrastructure:runtime:f89eb38a`, `specification:agents:38b9d170`, `specification:subagents:149f2374`, `specification:subagents:332f8028`, `specification:subagents:33a03ae5`, `specification:subagents:99c0788e`, `specification:subagents:bf140dbe`, `specification:subagents:f3d43096`, `specification:threads/messages:fabe486e`, `specification:threads:318dc3fd`, `specification:threads:4e919532`, `specification:threads:9e3d249c`, `specification:threads:d5168724`, `specification:threads:d5d4f874`, `specification:tools:1bd04cf2`, `specification:tools:70b6bb88`, `specification:tools:f50277e6`.
- **M3b-5** (17, 4 of them partial today): `distribution:packaging:e7c13b74`, `infrastructure:runtime:54b1505b`, `infrastructure:runtime:71c24464`, `infrastructure:runtime:a7507250`, `specification:agents:0e84ace1`, `specification:agents:33001fe2`, `specification:agents:3df5dfaf`, `specification:agents:695692ce`, `specification:agents:6b09f66f`, `specification:agents:ad921477`, `specification:agents:b7f504f1`, `specification:agents:fd653f22`, `specification:hooks:44aec096`, `specification:hooks:6fc64bc7`, `specification:hooks:9633e5d2`, `specification:hooks:b7d23996`, `specification:hooks:e1f01e0b`.
- **M4** (5): `infrastructure:runtime:100eb1d6`, `infrastructure:runtime:875c2e22`, `infrastructure:runtime:c36ba9d1`, `specification:subagents:1c066041`, `specification:subagents:c300b4f1`.
- **not-implemented** (1): `specification:subagents:34e53437`.
- **deferred** (1): `infrastructure:runtime:021cec7c`.

The pull requests and what each builds:

- **M3b-1, spawn and registry.** Sections 1 to 6a, sessions included, and thread-ownership M3b decisions 1, 5, 6, and 7, so that a child starts from its durable wake and `spindle run` waits for it. Rule 20 refuses `blocking`, `scopedEnv`, attachment properties, and `immediate` until the pull request that builds each. The human-answer part of decision 5 lands in M3b-3.
- **M3b-2, child to parent.** Sections 8 and 9.
- **M3b-3, blocking waits and the tree's lifetime.** Section 7 and thread-ownership M3b decisions 2 to 4, with the CLI's human answer.
- **M3b-4, files, values, and immediate spawning.** Sections 10, 11, and 13.
- **M3b-5, parent hooks.** Section 12.

Each build reads the Subagents page and Runtime sections 7, 8, and 10 for statements that carry no keyword, and adds the ones it finds to `requirements.extra.json`.
