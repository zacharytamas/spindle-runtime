# Subagents

**Status.** Draft for milestone M3b, revised on 2026-12-01 after GPT-6.2 Astra's adversarial review of the first draft (`ac8f25a`), which found 14 blocking defects, again after its recheck of `0035aa5`, which found 8 of them partly fixed and 4 new defects, once more by the lead for the 7 edge cases its second recheck of `8e483ae` found, a fourth time for the operator's decisions of 2026-12-01, taken after GPT-6.2 Astra and Gemini 4 Neon each answered the open questions independently (section 15), and a fifth time for section 6a, after GPT-6.2 Astra's third recheck of the M3b-1 build at `6d495d5` found six defects of one class. It was revised a sixth time on 2026-12-02 for the operator's decision to narrow relayed handles (section 6a), after GPT-6.2 Astra's design review of `08f04af` found 16 blocking defects and a note. Written from Standard Agent Specification 0.2.0 (`f462a67`), `@standardagents/spec` as installed, and Spindle at `c576279`. Section 15 lists the choices the operator can overrule. How a parent's flow and a child's flow live and end together is in `docs/design/thread-ownership.md`, section "Decisions for M3b".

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
13. **`subagent_create`** takes `agent`, a string whose `enum` is the view's relationship names, `name`, a string with `minLength: 1`, and `arguments`, an object. Spindle validates `arguments` against the chosen child's side A `requiredSchema` when the call runs, because one JSON Schema cannot tie `arguments` to the value of `agent` in a form that providers accept. Missing or invalid fields fail with a `ToolResult` whose `error_code` is `subagent_arguments_required` and whose `error_data` is `{ missing: [paths], invalid: [paths] }` (`specification:subagents:d1a641f8`). The create stores the schema's output, the validated arguments of Subagents section 5.1, so the child keeps a value the schema trimmed or defaulted, and a key the schema drops is not stored. A child whose side A has no schema keeps the arguments as sent (review finding 12 of the narrowed build).
14. **`subagent_message`** takes `agent` (the same `enum`), `reference`, `content`, and an optional `attachments` array of paths in the parent's tree. The reference must name a child of the parent spawned under that relationship, or the call fails. It queues a `user` message on the child (section 6).
15. **`maxInstances`** counts the parent's registry rows for that relationship whose child is not terminated. A create that would exceed it fails with `error_code` `subagent_max_instances`, and its text names the cap and the existing references, and suggests `subagent_message` (`infrastructure:runtime:b987b6e8`). The count and the insert share one transaction fenced on the parent's origin.
16. **Create-or-continue.** With `blocking: true`, `maxInstances: 1`, and a live instance, `subagent_create` messages that instance and waits for the session that takes the message (section 7). The message is an admission, as `subagent_message` is. It is fenced on the chain of `cross` of the lifecycle call, redacted with the caller's live set, and stored with `wake` (rules C5, C9, and C12). The new `arguments` are validated and not stored.

### What a create writes

17. One transaction, fenced on the parent's origin, writes the child's `threads` row (`parent_id`, `agent_id`, `creation_arguments`, and `arguments` equal to it), the registry row, the child's transferred values (section 10), the copied attachments (section 11), and the child's first queue entry, with `wake` set. That entry is a `user` message whose content is `arguments[initUserMessageProperty]` when that is a string, else the JSON text of `arguments`. `initAgentNameProperty` names the field whose string becomes `thread_name`, else `name` does (`infrastructure:runtime:8e8fb06b`, `df77dcf4`). The origin is the lifecycle call's own, which carries a chain only when the call runs inside a direct run at rest. The first entry is a message from code under the admission policy of rule C9, so it is redacted with the caller's live set, as every value the create writes to the child is. The transaction applies that redaction to the title, the description, the arguments, the thread name, and the first entry after its fence, so a value the caller learns while the create waits for the connection is redacted too (recheck finding 11).
18. The child's run starts from its first entry's `wake`, as thread-ownership M3b decision 6 defines. The child's first run calls `after_thread_created` before it takes any entry (decision 7).
19. `after_subagent_created` runs on the parent after commit, with the parent's state and a relayed handle on the child (section 6). Each hook call gets its own handle, built by `cross` of that call, so it stops working when that hook call ends (rule C5). The handle offers what rule C1 allows. The hook can track the child, set its values, and queue its messages and tools, but it cannot seed the child's history or files (section 16 item 11). Its failure is logged and does not undo the create.
20. A non-blocking create returns `{ reference, relationship, status }`. A blocking create returns the answer of its wait (section 7). A relationship option or argument that a later pull request builds (`blocking`, `scopedEnv`, `initAttachmentsProperty`, `immediate`, and the `attachments` of `subagent_message` and of a relayed `queueMessage`) is refused by the pull requests before it with an error that names the one that builds it, so no public operation ships ahead of what it needs (recheck finding 15). A method that rule C1 refuses on a relayed handle names no pull request (rule C13).

## 5. Perspective and provenance

21. Traffic from a parent enters the child as `role: 'user'`.
22. Traffic from a child enters the parent as `user` when the relationship is owned by side A and `assistant` when it is owned by side B (`specification:threads/messages:3170d519`). The registry row's `side` decides it, so a later edit of the parent's definition cannot reroute an existing child.
23. Every message a child's traffic creates in its parent carries `subagent_id`, and `metadata.subagent_id`, set to the child's reference. A message a parent sends a child carries `metadata.forwarded_from`, the parent's thread id. Routing never reads them (`specification:threads/messages:5199f30e`).
24. A `before_create_message` hook may set `subagent_id` to null or to the reference of a child of this thread. Any other value fails the hook, as a hook that returns a taken message id fails it today (`specification:hooks:41d77a88`). A hook's values for the eight projected fields are ignored.

## 6. `ThreadState` across threads

25. `children` is the registry of this thread, read once per handle, on the first access, so a step that never reads it pays nothing (M3b-1 build: reading it when the handle was built cost a step 2.1 ms to 7.1 ms at 1000 children). It is a property in the package type, so it cannot query SQLite on every access. A handle built later sees later children.
26. `getChildThread(reference)` returns a relayed handle on a child of this thread, else `null`. `getParentThread()` returns a relayed handle on the parent, or `null` on a root (`specification:threads:28e54701`). A relayed handle keeps every read, `queueMessage`, `queueTool`, `terminate`, and `setValue`, and refuses every method that would start a run on its target in its own call or run a hook of its target (rule C1). This is recorded in `DIVERGENCES.md` (section 16 item 11).
27. **Authority is a chain.** Section 6a defines it for the crossings a relayed handle keeps. Every method checks the chain before it runs (rule C14). An admission, a `terminate`, and a `setValue` through a relayed handle commit only while every authority the handle was reached through still holds (rule C7). An admission ends the chain (rule C12, recheck new defect 3). A relayed handle runs no work on its target in its own call, so no write on the target outlives the call that asked for it.
28. A relayed handle acts on its target as an external caller, because its origin has no flow (rule C4). It has `execution: null`. It cannot call `stopSession` or `notifyParent` for the target, because both act on the caller's own session. They reject as they do today, not with the error of rule C13.
29. **Two argument objects, each with one reader.** `ThreadState.arguments` on a child is `creation_arguments`, on every run and through every handle (`specification:threads:ef0531e9`). `threads.arguments` holds the invocation arguments. A create writes it equal to `creation_arguments`, and a handoff inside a child replaces it with the handoff's own arguments, as M2b does on a root. A side prompt's `requiredSchema` validates `threads.arguments` alone, so a strict handoff target sees only the keys it was given. A nested prompt tool validates its own call's inputs, as today, and never thread arguments. The handoff rule is recorded in `DIVERGENCES.md`.
30. **Interpolation on a child.** Both sides of a child render with the top-level keys of `creation_arguments`, then the keys of the validated `threads.arguments` that `creation_arguments` lacks, in every included prompt as well (`specification:subagents:3890a235`). Creation keys win, because Subagents section 5.1 makes them available on every activation for the life of the thread (recheck 2). A side with no `requiredSchema` renders the stored objects, which side A's schema validated at create. Today `assemble.ts` passes arguments to rendering only after a schema validates them, so side B of a child would see none (review finding 6).

## 6a. Crossings

A crossing is a point where work for one thread acts on another thread. Three review rounds of M3b-1 found the same defect at a new site each time. A crossing kept the write fence and lost the source's secrets, or kept the secrets and lost the deadline, because the build threaded each fact through each call site by hand. The first version of this section (`08f04af`) put every fact in one value and kept every crossing. Its design review found 16 blocking defects and one note, most of them in crossings that run code on the other thread.

On 2026-12-02 the operator chose to narrow relayed handles (option B), after Claude Fable 5.2 and Gemini 4 Neon each answered the question independently. Both chose B. Both also corrected the lead on two points. Narrowing removes only 5 or 6 of the 16 findings. And it is only partly reversible, because a seam that nothing exercises misleads the next reader, and widening it later is a refactor. So this section builds only what the allowed crossings use.

A relayed handle now does only what starts no run on the other thread in its own call and runs none of its hooks (rule C1). A refused method rejects with one error (rule C13). Each allowed crossing has its own rule, built on one value that holds only what those rules read. The section replaces rule 27, says where rule 43 applies, and extends ownership decisions 1, 5, 6, and 7. It leaves the local lifetime model as it is. Callback lifetimes, validation deadlines, and agent generations within one thread do not change in this pull request.

Rules C1 to C12 keep the numbers that the design review cites. C8, C10, and C11 are deleted, and C13 to C18 are new. The appendix at the end lists today's sites and the rule that covers each.

### The boundary and the value

C1. **A relayed handle starts no run on its target and runs none of its hooks.** A relayed handle is one that `getChildThread` or `getParentThread` returns, on any state or handle, or that `after_subagent_created` receives.

- It keeps every read. That covers `getMessages`, `getMessage`, `getValue`, `children`, `arguments`, `terminated`, `status`, `user`, the definition loaders and lists, every file read, `getChildThread` and `getParentThread`, and `env`, `envType`, and `instanceEnv` (rule C18).
- It keeps `queueMessage` and `queueTool`. Each admits one entry, which the target takes in its own run (rules C9, C12, and C15).
- It keeps `terminate` (rule C16) and `setValue` (rule C17).
- It refuses `invokeTool`, the lifecycle tools included, `injectMessage`, `updateMessage`, `deleteMessage`, `setEnv`, every file write (`writeFile`, `unlinkFile`, `mkdirFile`, `rmdirFile`, `moveFile`, and `renameFile`), and `runAgent` (rule C13). `invokeTool` runs a tool on the target inside the caller's call. The three message writes run the target's message hooks. `runAgent` hands off the target's agent, which changes the hooks and tools of every later run there. `setEnv` and a file write run no hook, but each changes what the target's later runs read, and neither has a policy for the source's secrets. A file's bytes pass through no redaction, and `setEnv` changes the target's classification and, from M3b-4, its descendants' values (rule 48).
- It refuses `stopSession` and `notifyParent` as rule 28 says.
- `emit` does nothing, as on every handle until M6.

**The value.** One value, `Authority`, carries what the allowed crossings read. It has three fields, and it also keeps the target thread that `cross` made it for, so a control bound to it cannot act on another thread (finding 9 of the design review of `56df693`).

- `chain`, the write origins the handle was reached through, outermost first, each with its thread id. Its last link is the origin of the state that took the handle, so it also names the source thread. The fence of every allowed write reads it (rule C7). Every method checks it before it runs (rule C14). `queueMessage` takes its provenance from the last link (rule C12). `getChildThread` and `getParentThread` on the handle extend it.
- `secrets`, the live secret set of the outermost source. It is that same object and never a copy, so a secret the source learns after it took the handle is still covered. Admission redacts or refuses with it (rule C9), `setValue` refuses with it (rule C17), and an `env` read adds to it (rule C18).
- `caller`, the loaded definition of the tool whose state took the outermost handle, which carries the tool's package namespace. It is empty when a hook, a handler, or an endpoint took the handle. Only `queueTool` reads it (rule C15).

The value of `08f04af` had six facts. Four are gone, and nothing replaces them.

- `flowId`. A handle acts on its target as an external caller (rule 28), so its flow is always null.
- `refusal`. A handle holds while every link of its chain holds, and each link's origin already answers that by today's rules (ownership decision 6).
- `deadlineNanos` and `depth`. No allowed crossing runs code of the target in the call that makes it, so nothing on the target needs the caller's deadline or the hook write depth. Queued work runs with fresh budgets (rule C12).

The value takes no termination snapshot either (finding 14). Ownership decision 9 lets only an explicit injected message into a terminated thread, and a relayed handle injects nothing. So every allowed write to a terminated target is refused, whatever the handle's age.

C2. **The settings a run reports with are a fact of the tree, not of a handle.** The observer, `onHold`, the caps, the provider, the tool time limit, the printing secret set, and the loggers of the command that sent are held by the supervisor, one entry per tree, keyed by the tree's root thread. Every run the supervisor starts in a tree reads that entry as its claim commits, with no yield between them, and a sender's reclaim after a wait is such a claim. A run's warnings go to the loggers of the entry it claimed with, and to the console those loggers write to, which the entry also holds, because Effect's console loggers read it from the fiber that logs (recheck finding 9). The one exception is the claim a human send makes in its own admission, which reports with the send's settings (rule C3). `childOutput` labels the entry for the run's own thread. So a run that an admission through a relayed handle starts reports to the command that is current when it starts, not to the command whose run took the handle. A run learns into the printing set of the settings it claimed with, and its events, its errors, and its hold text go to that same entry's observer and `onHold`. So the set a run learns into is the set its output is redacted with (finding 11). The fence reads no setting, and no admitted text is redacted with one.

C3. **Only an admitted human send replaces a tree's settings, and it does so at its commit.** `send` passes its settings to its admission. The admission's transaction commits, and in the same step, with no yield and no interruption between them, the supervisor installs the settings as its tree's entry. So no other claim in this process reads the entry between the commit and the install. An entry is keyed by its send's queue sequence, and an install replaces only an entry with a lower one, so an older send never replaces a newer one (finding 10). A throw from `onAdmitted` is logged redacted with the send's printing set. The claim that the send makes in its own transaction reports with the send's settings, which are the ones just installed. The supervisor then attaches the claimed run, and only after that calls the send's `onAdmitted`. A throw from `onAdmitted` is logged and changes nothing, because the entry and the claim are durable and the run is attached (finding 10). A send that admission refuses, for an invalid option or a terminated thread, changes nothing. Only an admitted send clears the stop flag that a first Ctrl-C sets (ownership decision 5). Every other caller that opens a tree, a control, `stateAtRest`, or a takeover, registers the tree with the supervisor's defaults when it has no entry and never replaces one.

### Who builds it

C4. **`execution/authority.ts` is the only module that makes an `Authority`, and it has one builder.** `cross(source, target)` takes the code that asks for a handle and the target thread. The source is a local state, a relayed handle, or a lifecycle call's tool context, and each of them has a thread, its own write origin, a chain when it has one, its live secret set, and its invoking tool. The new chain is the source's chain followed by the source's own link. The secret set and the caller are the source's. `cross` learns the target's classification into that set, meaning the target's thread secrets and the values and secret names its sides declare, so redaction through the handle only widens. It reads the definitions as loaded and prepares no side, so it converts no schema, and a tool or a model that no longer resolves drops no other declaration. A definition is the project's own code, as its module's top level is, so a getter in it may run here, with no deadline, as it would in a run of the target (known limit below). The registry's secrets are already in the set, because every source's own setup learned them (finding 5 of the design review of `56df693`). `originOf(authority)` makes the `WriteOrigin` the store reads. Its kind is `handle`, its flow and its termination snapshot are null, it has expired when any link of the chain has, and it carries the chain.

`Authority` is a class whose fields are ECMAScript private fields. TypeScript types such a class nominally, and an object spread copies none of those fields. So a value that `cross` did not make, or a spread of one with a field replaced, does not type-check as an `Authority` (finding 12). The builders `root`, `external`, and `enter` of `08f04af` are not built. Each served a crossing that rule C1 refuses, or a local boundary whose lifetime stays as it is. No lint rule is added. The crossings probe lists every site that builds a chain, and review reads it.

C5. **Each crossing derives its value in one call.**

| Crossing | Its authority |
|---|---|
| `getChildThread` and `getParentThread`, on a state or a handle | `cross(state, target)` |
| The child handle of `after_subagent_created` | `cross` of each hook call, so its last link ends with that hook call, and with the lifecycle call before it (rule 19) |
| `subagent_message`, and a create-or-continue's message (rule 16) | `cross` of the lifecycle call's tool context, consumed by the admission (rule C9) |
| A create's first entry (rule 17) | None. It commits in the create's transaction, fenced on the lifecycle call's own origin, under the admission policy of rule C9 |
| A child's delivery, notification, or `status_text` (M3b-2) | None. The child run's settlement writes it under rule 43, with the admission policy of rule C9 and the child run's own set |
| A human send, a CLI command, an endpoint | None. Each is external, as today |

C6. **An execution owns one secret set, which its initialization shares.** The `Execution` holds the set. Its initialization, its steps or its direct tool, and every callback inside it redact with that one set. For a direct run at rest it is the direct call's set, as today. Otherwise it is the printing set of the settings the run claimed with, or a fresh set when they give none. So initialization and the run redact with one set, as they share one `state.context` (`docs/design/sides-and-turns.md` rule 6, third recheck finding 6). This is not a crossing. It stays in this section because the same review round found it in this pull request's own child start. Today `child-start.ts` and `step.ts` each make a fresh set when the settings give none, and `child-start.ts` ignores a direct call's set.

### Where it is applied

C7. **The fence reads the chain.** Every store mutator that commits an effect user code asked for takes a `WriteOrigin`. For a write through a relayed handle, which is an admission, a `terminate`, or a `setValue`, that origin is `originOf(authority)`. `database.fence` checks the target and every link of the chain at commit, as it does today. A link whose flow no longer owns its thread, or whose origin has expired, refuses the commit, and the transaction changes nothing. The runtime's own transitions (claim, take, complete a turn, release, and recover) take a flow id and commit nothing user code asked for. A write within one thread takes its state's origin, as today.

C8. **Deleted.** It fenced a settlement's session action on the chain of a direct run that a relayed handle started. A relayed handle starts no direct run (rule C1), so every settlement is today's, with the one disposition of rule 1.

C9. **Admission applies one policy per entry kind, at the admission boundary, to the payload the queue row stores.** One function applies the policy. The supervisor's admission (`admit` in `ThreadSupervisor.ts`) calls it below every `ThreadState` method and lifecycle call that admits, and from M3b-2 the settlement that writes a delivery calls it too. It takes the entry's kind, its payload, and the source's live set. It reads the payload once into inert data before the queue's transaction, and the transaction applies the policy to that data with the live set as it is at the commit, which is what the queue row stores. So no getter, class instance, or later change to the caller's object can make the stored entry differ from the checked one (finding 16). No path stores an entry without it.

- **A message from code.** These are `queueMessage` on any handle, `subagent_message`, a create's first entry, and from M3b-2 a delivery or a notification. Its content, its metadata, and the display fields of its attachments are redacted with the live set. Nothing is refused for a secret. This is today's `queuedMessage`, moved below the control.
- **A human's message.** `send` stores the text as the person typed it, because a canonical human message keeps its original text (`docs/design/secrets.md` section 3.5, rule 5). The final check redacts it from every request.
- **A tool entry.** This is `queueTool` on any handle. The admission refuses with `SecretInArguments` when any string or key of the encoded arguments contains a value of the live set, and its message prints no value (ownership decision 10 of the M1-6 round). The package types `queueTool` as returning `void`, so it runs its admission in one synchronous step and the refusal throws synchronously.
- **An agent entry.** This is `runAgent` on a thread's own handle. It holds only a qualified name that the registry resolved and no text from the caller, so no policy applies. A relayed handle cannot make one (rule C1).

The upward texts of a close (rule 43) are messages from code, and their live set is the child run's.

C10. **Deleted.** It gave every user-code boundary its deadline from an authority. No allowed crossing runs code of the target in the call that makes it, so each boundary keeps today's deadline, inherited within one thread (`docs/design/secrets.md` section 5.3).

C11. **Deleted.** It redefined when every authority ends, and so changed local runs. A handle lasts as long as every link of its chain, and ownership decision 6 already sets each link's lifetime (rule C14).

C12. **Admission ends every fact of the value.** An entry that a crossing admits is redacted or refused by rule C9 and fenced by rule C7 in the admission's transaction. Nothing of the authority is stored with it. The chain ends, so the flow that takes the entry is not bound by the handle. The secret set ends, so the run that takes the entry redacts with its own set (rule C6). Queued work runs with fresh budgets (`docs/design/secrets.md` section 5.2, the `queueMessage` row). The run reports with its tree's settings at its claim (rule C2). The entry keeps only data. That is its text, `wake`, and its provenance (rule 23), which names the chain's last link. That link is the thread whose handle admitted the entry, the immediate source and not an ancestor (finding 13). An admission through a relayed handle sets `wake`, as the runtime's own admissions in ownership decision 6 do.

C13. **A refused method rejects with one tagged error.** Each method that rule C1 refuses stays on the handle, because the package's `ThreadState` declares it. Its promise rejects with `RelayedHandleUnsupported`, a tagged error with `code: "relayed_handle_unsupported"` and `method`, the method's name. Its message reads `ThreadState.<method> is not available on a handle to another thread in this version of Spindle.` and promises no release. The refusal comes before the method reads its arguments and before the chain check of rule C14, so the same call always gets the same answer. It registers nothing, as a call from an expired handle registers nothing (ownership M1c-4 decision 3), so no run waits for it.

C14. **Every allowed method of a relayed handle checks its chain first.** A read or a write rejects with `HandleExpired` once any link of the chain has ended, as a local handle does once its callback ends (ownership decision 6). So a handle lasts as long as the callback that took it, and a handle taken through another handle lasts no longer than that one. A write checks the chain again at commit (rule C7). A method that returns a Promise waits for the store gate, so it waits out a connection that another transaction holds. A property, or a method the package declares synchronous, cannot wait. While another transaction in this process holds the connection, it stops the gate before the gate runs a statement and checks only the chain this process knows (recheck regression 1). The first read of `children` is itself a synchronous registry read on every handle, so while another transaction holds the connection it throws.

C15. **`queueTool` through a relayed handle checks `uses`.** Before it admits, `queueTool` checks the target against the `uses` list of the authority's `caller`, as `queueTool` on the caller's own thread does (Tools section 2.1, `queueTarget` in `tools.ts`). The tool name resolves on the target thread, in its agent's namespace, because the queued tool runs there. Each `uses` entry resolves in the caller's own namespace, which its loaded definition carries. A target outside the list throws `QueueRefused` synchronously and admits nothing. A handle that a hook, a handler, or an endpoint took has no caller, so no `uses` list applies, as on its own thread (finding 4).

C16. **`terminate` through a relayed handle is fenced on its chain at commit.** It is an effect that user code asked for, not a runtime transition. `RunStore.terminate` checks `originOf(authority)` in the transaction that marks the thread, so a hook or a tool that ended before the commit terminates nothing (finding 12). A target that is already terminated returns its timestamp and writes nothing, after the same fence, so an ended chain gets its refusal. From M3b-3, the cascade of ownership decision 3 commits in the same transaction under the same fence. Cancelling the target's local run after commit is the runtime's.

C17. **`setValue` through a relayed handle refuses a value that holds a secret of the source.** Spindle encodes the value once, checks the key and every string and key of the encoding against the authority's live set, and writes that encoding, fenced on the chain at commit. When one of them contains a secret, it refuses with `SecretInValue`, whose message prints no value, and writes nothing. It refuses rather than redacts, for three reasons.

- A key-value value is data that code reads back, as queued tool arguments are. A redacted value would change what the target's code acts on while the writer believes it wrote the value. Ownership decision 10 of the M1-6 round refused queued tool arguments for the same reason.
- The spec's way to give a child a secret is `scopedEnv` (rule 46), which marks the value secret on the child. A key-value copy would carry the value with no mark, so the child would store it and send it in plain text.
- A later version can relax a refusal into a write without breaking code. It could not turn a redaction into a refusal.

The rule covers both directions. A child that reports through its parent's key-value store, as Subagents section 6.4 suggests, cannot carry one of its own secrets up with the result. A value with no matching string is written as it is. `setValue` on a thread's own handle is unchanged.

C18. **A value read with `env()` through a relayed handle joins the caller's live set.** `env`, `envType`, and `instanceEnv` resolve on the target with the classification of the target's current agent, which the handle reads again whenever the target's assignment has changed since it last classified. So after a handoff that declares a value secret, the next read through a retained handle learns it (finding 4 of the design review of `56df693`). A value the target classifies as secret is added to the authority's set before the read returns. So the code that read it redacts it afterwards in every text that passes through redaction: a message it writes or queues on its own thread, every admission, a tool result, and a log line. A key-value value and a file's bytes are stored as written on any thread, so a secret the reader copies into its own key-value store or files stays in plain text there. Only a `setValue` through a relayed handle refuses it (rule C17). A read writes nothing and is not fenced at commit, but it rejects once a link has ended (rule C14). It is a rule because the set must be the outermost source's own object, never a copy.

### How it meets the rest

- Rules 25, 29, and 30 read no fact of a crossing and are unchanged.
- Rule 26. `getChildThread` and `getParentThread` build their handles with `cross` (rule C5), and the handle offers what rule C1 allows.
- Rule 27 keeps its number as a pointer to rules C1, C7, C12, and C14.
- Rule 28 is unchanged. The null flow of `originOf` is what makes the handle an external caller.
- Rule 43 keeps its list of upward texts. Rule C9 says with which set they are redacted.
- Section 7, built by M3b-3, writes waits. A lifecycle call reaches another thread only by admission (rule C9), and a relayed handle cannot invoke a lifecycle tool (rule C1). How a wait is cleaned up when the invocation that holds it ends is decided with section 7 (rule 35, review finding 8).
- Ownership decision 1. A write from a parent's code to a child is an admission, a `terminate`, or a `setValue` through a relayed handle, fenced on its chain (rule C7).
- Ownership decisions 2 to 4. Abort and recovery are runtime transitions under rule C7. A `terminate` that user code asked for is fenced on its chain (rule C16).
- Ownership decision 5. A command waits for every run this supervisor started, whatever settings it reports with. The stop flag of a first Ctrl-C clears only on an admitted send (rule C3).
- Ownership decision 6. A claim for a start obligation reads its tree's settings (rule C2).
- Ownership decision 7. Initialization shares its run's one secret set (rule C6).

### What the build deletes

- The relayed branches of `injectMessage`, `updateMessage`, `deleteMessage`, `setEnv`, the file writes, `runAgent`, and `invokeTool` in `thread-state.ts` and `thread-files.ts`, and the `relayedAttachments` refusal for `injectMessage`. One helper makes every refused method of a relayed handle (rule C13).
- The secret check in `toolMethods.queueTool`, and the control's call of `queuedMessage`. Both move into the admission (rule C9).
- `StateContext.source`, and the `chain`, `source`, and `secrets` options that `relayedState` passes to `atRest`. A relayed state holds its `Authority` instead. A local state keeps `chain`, which only a direct run at rest sets.
- `chainOf`, the links that `afterCreated` and `messageChild` build by hand in `subagents.ts`, and the `source` that `relayProvenance` reads. Each becomes `cross` and `originOf`.
- The settings a `ThreadControl` captures, and the supervisor's per-thread `opened` map (rule C2).

The build adds `execution/authority.ts` with `Authority`, `cross`, and `originOf`, the errors `RelayedHandleUnsupported` and `SecretInValue`, the admission policy of rule C9, the tree's settings map with its install at commit (rules C2 and C3), and the one secret set of rule C6. It changes no local lifetime, deadline, or generation.

### Findings 1 to 6 of the third recheck

1. **Hooks see a secret before redaction.** Dissolved. Only a relayed `injectMessage` or `updateMessage` reached a target hook, and rule C1 refuses both.
2. **Takeover settings are keyed per thread.** Rule C2. Settings are keyed by the tree's root and read at claim, so a send to a child replaces the one entry that a takeover of its sibling reads.
3. **A rejected send replaces the active settings.** Rule C3. Only an admission's commit installs settings.
4. **A session close skips the chain.** Dissolved. A relayed handle starts no direct run (rule C1), and rule C8 is deleted.
5. **No deadline through a relayed handle.** Dissolved. No allowed crossing runs code of the target in its call. The child argument validation fix of `3aab8c1` stays as built.
6. **`state.context` leaks a secret across secret sets.** Rule C6.

### The design review of `08f04af`

Each of the 16 blocking findings and the note is dissolved by the narrowing, fixed by a rule here, not applicable because the rule it attacked is deleted, or moved to M3b-3, which builds blocking waits and their recovery. Six are dissolved whole, as Fable and Neon predicted.

1. **An abort cannot wake a direct run on another thread.** Dissolved. The deadlock needs `invokeTool` through a relayed handle, which rule C1 refuses. The rules it attacked, `root(run, through)` of C4 and C11, are deleted too.
2. **Losing an ancestor is confused with losing the target.** Dissolved. Only a direct run that a relayed handle started had a chain link with a flow on another thread. A direct run at rest is reached only from a state with no flow, so its links hold no flow, and its fence can return `FlowEnded` only for its own target.
3. **C8 can recreate a refused close.** Not applicable in part, and moved to M3b-3 in part. C8 is deleted, so no settlement drops a session action, and rule 1 still computes one disposition. Rule 1's participation check and its rule that a lost direct run on a parked child closes nothing stay as written. The rest is recovery in another process, which cannot use a live secret set that died with its holder, so a recovered answer needs a durable sanitized text or a fixed loss diagnostic. That answer belongs to a blocking wait, which M3b-3 builds (rule 20 refuses `blocking` until then), so section 7 settles it there.
4. **A tool's `uses` restriction is lost through a child handle.** Fixed by rule C15 for `queueTool`. Dissolved for the direct path, because rule C1 refuses `invokeTool` through a relayed handle.
5. **Hook arguments keep plain text.** Dissolved. Only a relayed `injectMessage` or `updateMessage` handed crossed text to a target hook, and rule C1 refuses both.
6. **Direct arguments persist through a handoff.** Dissolved for direct calls, which rule C1 refuses. A queued handoff through a relayed handle is a tool entry, and rule C9 refuses it when its arguments hold a secret of the source, so no such secret reaches `threads.arguments`.
7. **Inheriting the handler's `finished` breaks a supported nested delivery.** Not applicable. C4's `enter` and C11 are deleted, and the local callback lifetime stays as built.
8. **Blocking-wait cleanup is ownerless.** Not applicable in part, and moved to M3b-3 in part. C5's lifecycle row and C12's binding no longer give a lifecycle call an authority. A relayed handle cannot invoke a lifecycle tool (rule C1), so only a call on the caller's own thread can hold a wait. Where its row is acknowledged, and how a hook's timeout cancels it, are section 7's, built in M3b-3 (rules 35 and 37).
9. **A handoff needs a generation boundary.** Not applicable. C6's root authority and C10 are deleted. A relayed handle's last link is its source's origin, whose expiry already checks the generation, so a handle taken before a handoff ends with that generation, as a local handle does today.
10. **A successful send can leave stale settings.** Fixed by rule C3. The install happens at commit with no yield between, the send's own claim uses its own settings, and `onAdmitted` runs last and cannot undo the attachment.
11. **The printing secret set splits.** Dissolved in its stated form, because no direct run learns into a retained handle's set. Fixed for the rest by rule C2. A run learns into the printing set it claimed with, and its events, errors, and hold text go through that same entry.
12. **Authority loss still type-checks.** Fixed by rule C4 for the type, through private fields, and by rule C16 for termination. Dissolved for direct claims, which a relayed handle no longer makes, and `root(run)` no longer exists.
13. **Ancestry is confused with the current writer.** Dissolved. No relayed write runs a target hook, so no hook of the target inherits a crossed chain. Provenance names the chain's last link, the immediate source (rule C12).
14. **A handle takes no termination snapshot.** Dissolved. Only an explicit `injectMessage` may insert into a terminated thread (ownership decision 9), and rule C1 refuses it on a relayed handle. Every allowed write refuses a terminated target whatever the handle's age.
15. **A validation entry point takes no authority.** Not applicable. C10 is deleted, and validation keeps today's deadlines, the child argument fix of `3aab8c1` included.
16. **Admission policy sits at the call site.** Fixed by rule C9.

**Note 17. The probe missed a relayed `runAgent`.** Dissolved, because rule C1 refuses `runAgent` on a relayed handle, so no relayed trigger waits without `wake`. A local `runAgent` keeps today's behavior. The probe now treats a site inside a member that a relayed handle shares as a crossing, and labels it refused when rule C1 refuses that member.

### The design review of `56df693`

GPT-6.2 Astra reviewed this section at `56df693` and found 11 blocking defects and a note. The build fixes the first nine, each with a test that failed before its fix, and leaves findings 10 and 11 to M3b-2 and M3b-4 (section 18).

1. **`uses` compared spelling.** A `uses` entry resolves in the caller's namespace and must name the very callable, or the lifecycle tool, that the target resolved to. A relayed `queueTool` resolves its name in the target's current agent (rule C15).
2. **A local create showed raw arguments to the child's validator.** The validator sees the arguments redacted with the caller's live set, which is what the create stores. A secret learned while it runs refuses the create, and the first entry goes through the code-message policy of rule C9 (rules 13 and 17).
3. **`after_subagent_created` had two handle paths.** The hooks run with the creating call's inherited deadline, each hook's state writes under the lifecycle call's origin, and the child argument is `cross` of that hook's own state, the same crossing as a lookup through it (rule 19).
4. **A retained handle kept its first classification.** An `env` read classifies by the target's current agent (rule C18).
5. **A lookup ran authored code.** `cross` converts no schema and resolves no hook, and a relayed state is built without the target's hooks (rules C1 and C4). The copy of each definition that this fix and the next round added was removed by the operator's decision of 2026-12-02 (known limit below).
6. **A retained local state's direct run learned into one set and printed with another.** The run's one set is linked over its call's set and its tree's printing set, so a value it learns joins both at once (rules C2 and C6).
7. **Termination and key-value writes fenced too early, and reads trusted memory.** Expiry is checked last before the commit, after the flows were fenced under the same lock. Every call and property through a relayed handle checks its chain in the store first, and a terminated target no longer lets the fence skip its chain (rules C7, C14, C16, and C17).
8. **Admission could not tell authorship apart.** The caller passes who wrote a message as a trusted fact. A relayed `setValue` checks its key before it encodes the value, and redacts the path and finding of an encoding error (rules C9 and C17).
9. **A mismatched authority type-checked.** `ThreadControl.relayed(authority)` returns a control bound to the authority's target, origin, and secret set, which takes neither an origin nor a set from its caller (rule C4).

### The review of the narrowed build at `55e9aa9`

GPT-6.2 Astra reviewed the build at `55e9aa9` and found 14 blocking defects. Each has a test that failed at that commit, and the build fixes all 14. They had four causes.

- **An untrusted value was read more than once (findings 1, 2, 10).** Admission reads a payload once into inert data, and the queue's or the key-value write's transaction applies the policy to it (rules C9 and C17). A relayed `setValue` checks its key after it reads the value, on both paths. Every encoding error is redacted with the live set, its path included.
- **Settings were chosen outside their commits (findings 7, 8, 9).** Rules C2 and C3 above.
- **A relayed handle read facts it had not gated, or that had gone stale (findings 3, 5, 6, 13).** Every allowed method passes the store gate before it reads an argument (rule C14). `agentId` and `terminated` come from the target's current row on each read. Classification collects a prompt's declarations without preparing its side, so a tool or a model that no longer resolves drops none (rule C4). This round also copied each definition a handle read. The operator removed the copy after the recheck of `abbe7ec`, because it dropped accessor-backed defaults and declarations and lost a schema's metadata (known limit below).
- **Separate defects (findings 4, 11, 12, 14).** Each set of a direct run's linked set starts with what the other held. A create redacts the relationship's description and the child's title. A create stores the schema's output (rule 13). The session test of `specification:subagents:c78e83fa` asserts the parked status.

### The recheck of `abbe7ec`

GPT-6.2 Astra rechecked the build at `abbe7ec`. It found five of the 14 findings open and three regressions. The operator removed the definition copy, which settles regressions 2 and 3 and finding 5 (known limit below), and keeps finding 3's classification without preparing a side. Regression 1 and findings 9, 10, and 11 each have a test that fails at `abbe7ec`.

- **Regression 1.** A relayed method that returns a Promise awaits the store gate. A synchronous member never waits for it (rule C14).
- **Finding 9.** A send's settings hold its command's console with its loggers (rule C2).
- **Finding 10.** A relayed message's own fields are read once, and its metadata is read once into plain data before its provenance is added, so a getter's error at either level reaches the caller only as the redacted `ValueNotJson` (rule C9). The narrow recheck of `c2d6a0e` found the first read missing for the message's own fields, and `plainFields` adds it.
- **A synchronous `queueTool` under contention.** When the admission would wait for the connection, `runSync` stops it before it writes, so the throw means nothing was queued. Before the narrow recheck of `c2d6a0e`, the admission resumed after the throw and its tool ran, so a caller that retried ran it twice.
- **Finding 11.** The create's transaction redacts its rows after its fence (rule 17).

### Known limit: definitions are module code

On 2026-12-02, after GPT-6.2 Astra's recheck of `abbe7ec`, the operator chose to stop isolating agent definitions. A definition is the project's own code, the same as its module's top level, so Spindle treats what it does as module code.

- `loadModel`, `loadPrompt`, and `loadAgent` return the registry's definition as loaded, on every handle. A tool that changes a loaded definition changes the registry's copy, and every later run and lookup in the process reads the change.
- A getter in a definition may run, with no deadline, when a thread looks up a child or a parent, because `cross` reads the target's sides, prompts, tools, models, and provider config slots to classify it (rule C4). It runs the same getter that a run of the target runs.
- No schema is converted on a lookup, and a tool or a model that no longer resolves leaves a prompt's other declarations in place (finding 3).

`packages/conformance/DIVERGENCES.md`, "A definition that a thread loads is the registry's", records the same limit.

### The divergence and the ledger

The build adds this entry to `packages/conformance/DIVERGENCES.md`.

> ## A relayed handle starts no work on the other thread
>
> - **Spec.** Threads section 1.2 calls `ThreadState` "the unified interface for all thread operations", and section 9 returns one from `getChildThread` and `getParentThread` (`infrastructure:runtime:fc8cb7d6`). Subagents section 6.4 lets an `explicit` child deliver its results through another channel, and names the parent's key-value store as one. Hooks section 1.1 gives `after_subagent_created` the purpose "Track or initialize child relationships" (`specification:hooks:118d0ec4`).
> - **Package.** `ThreadState` in `@standardagents/spec` 0.45.13 declares every method on every handle, and `getChildThread` and `getParentThread` return `Promise<ThreadState | null>`.
> - **Disagreement.** None between the two. Both imply that a handle on another thread offers every operation, and Spindle offers fewer in this version.
> - **Spindle.** A handle from `getChildThread`, `getParentThread`, or `after_subagent_created` keeps every read, `queueMessage`, `queueTool`, `terminate`, and `setValue`. It refuses `invokeTool`, the lifecycle tools included, `injectMessage`, `updateMessage`, `deleteMessage`, `setEnv`, every file write, and `runAgent`, each with `RelayedHandleUnsupported` and `code: "relayed_handle_unsupported"`, and it refuses `stopSession` and `notifyParent` as before. So forwarding to a child with `queueMessage` works, and so does the key-value pattern of Subagents section 6.4, through `setValue` on the parent's handle, except that a value holding a secret of the writer is refused with `SecretInValue`. An `after_subagent_created` hook can track a child, set its values, and queue its messages and tools, but it cannot seed the child's history or files (design note section 6a, rules C1, C13, and C17, and section 16 item 11). `<the build names the test>` shows it.

These ledger statements move from `covered` to `partial`. The build edits `ledger.json`.

- `infrastructure:runtime:fc8cb7d6` (Runtime section 7.1, "expose parent/child lookup through `ThreadState`"). Lookup works, and the handle it returns refuses the methods of rule C1.
- `specification:hooks:118d0ec4` (Hooks section 1.1, `after_subagent_created` "Track or initialize child relationships"). The hook can track and partly initialize a child, but not seed its history or files.

These statements stay `covered`, but a test they name calls a refused method through a handle, so the build rewrites that test and renames it in the entry.

- `specification:subagents:6900ef7a` and `specification:threads/messages:4f934f65` name `thread-state-tree.test.ts > rules 20, 27 and 28 relayed calls write the target with the caller role and provenance and refuse session and attachment operations`, which uses a relayed `injectMessage`. The rewrite uses `queueMessage`. Other tests back both statements too.
- `specification:subagents:c78e83fa` names `sessions.test.ts > rule 2 an answered child reads running through its parent's handle before the answering turn ends`, which calls `invokeTool("subagents")` through the parent's handle. The rewrite reads the handle's `children`.

The DIVERGENCES entry "A hook's values for the projected subagent fields" names `thread-state-tree.test.ts > rule 24 every message a caller or a hook receives carries the projection as of that read`, which uses a relayed `injectMessage`, so the build updates that entry with the test. The other tests that call a refused method through a handle (`relayed-lifetimes.test.ts`, and the rule 27 tests of `thread-state-tree.test.ts` on a relayed write, create, and handoff) back no ledger entry. The build rewrites each to assert `relayed_handle_unsupported`, or moves it to an allowed crossing that still exercises the same fence.

The statements for `invokeTool`, the message writes, `setEnv`, the file writes, and `runAgent` on a thread's own `ThreadState` stay `covered`. Threads section 1.3 names tools, hooks, and endpoints as the contexts that receive a `ThreadState`, and each still gets the full surface. The narrowing is recorded against the two statements about relayed handles.

### Choices the lead can overrule

- **`setValue` refuses a value with a secret** (rule C17), rather than redacting it.
- **`setValue`'s check covers the key and every nested string**, not only a value that is itself a string, because a nested string carries the same secret.
- **A refused method refuses before the chain check** (rule C13), so an expired handle still reports `relayed_handle_unsupported` for a refused method.
- **A relayed `queueTool` resolves its tool name in the target agent's namespace and its `uses` entries in the caller's** (rule C15). This is today's resolution. The other choice resolves the name in the caller's namespace, which would let a parent queue its own package's tool on a child whose agent does not have it.

### Questions for the lead

1. **`setStatus` through a relayed handle, in M3b-2.** Rule C1's line allows it, because it starts no run and runs no hook. Allowed, a parent's code can relabel its child's registry entry, and a child's code can relabel its parent's entry in the grandparent's registry. Refused with rule 28's error, it stays what Threads section 9.3 and Subagents section 6.3 show, a child reporting on itself. Users would notice either way. This note recommends refusing it with rule 28's error, because `status_text` is the child's own report.
2. **Ledger strictness.** Section 6a moves two statements to `partial` and keeps the per-method statements `covered`, because every access context of Threads section 1.3 keeps the full surface. A stricter reading moves every statement whose method a relayed handle refuses. Which reading does the operator want?
3. **Provenance on a handle of a handle.** `forwarded_from` and `subagent_id` name the chain's last link, the immediate source (rule C12, as finding 13 asks). So a message that a root's code queues through `child.getChildThread(grandchild)` says it came from the child. Subagents section 6.5 calls `forwarded_from` "the origin thread/message of forwarded content", which can be read as the root. Users who read metadata would notice. This note recommends the immediate source, which is today's behavior and matches the relationship that decides the role (rule 22).

### Appendix. The crossings inventory

`node packages/runtime/scripts/crossings.ts` lists every site that builds or passes a write origin, a chain, a secret set, a deadline, or a run's settings, in an expression that names another thread, a chain, a relayed handle, or a tree, or inside a member that a relayed handle shares. It labels a site `refused` when it sits inside a member that rule C1 refuses, or inside the control's `direct` or `directExecution`, which only `invokeTool` reaches from a handle. At `4df8036`, over runtime code unchanged since `6d495d5`, it finds 77 allowed crossing sites, 30 refused crossing sites, and 86 local sites. It reads text, not types, so the lists after it name the sites it labels wrongly or misses. Each line gives the site, the facts, and the rule that covers it after the build.

Allowed, a crossing that stays.

- `execution/ThreadSupervisor.ts:176` settings. C2 and C3, one entry per tree, installed at an admission's commit.
- `execution/ThreadSupervisor.ts:240`, `:241` settings. C2, a claim for a start obligation reads the tree's entry.
- `execution/ThreadSupervisor.ts:304` chain, settings. C2 and C6. The chain comes only from a direct run at rest and stays local.
- `execution/ThreadSupervisor.ts:311`, `:324` settings. C2.
- `execution/ThreadSupervisor.ts:342` origin. C7, the admission recovers a lost holder before it fences.
- `execution/ThreadSupervisor.ts:346`, `:359` settings. C2 and C3, the send's own claim uses its settings, and every other claim reads the tree's entry.
- `execution/ThreadSupervisor.ts:368` origin. C16.
- `execution/ThreadSupervisor.ts:375`, `:376`, `:380`, `:381` settings. C2 and C3, a control registers the tree and captures no settings.
- `execution/ThreadSupervisor.ts:397` secrets. C9, the control passes the live set to the admission's policy.
- `execution/ThreadSupervisor.ts:418` origin. C16.
- `execution/ThreadSupervisor.ts:433` origin. C7, a runtime transition.
- `execution/ThreadSupervisor.ts:537` settings. C3, installed only at the admission's commit (third recheck finding 3).
- `execution/ThreadSupervisor.ts:542` origin. C9, a human's message, and C3.
- `execution/child-start.ts:31`, `:33`, `:35` secrets. C6 (third recheck finding 6).
- `execution/child-start.ts:40` to `:43` origin. C6 and C7. The chain comes only from a direct run at rest and stays local.
- `execution/handoff.ts:99`, `:106`. Local. A handoff stays in its thread.
- `execution/subagents.ts:131` chain. C4, deleted.
- `execution/subagents.ts:177` to `:182` origin, chain, handle. C4 and C5, `cross` of each `after_subagent_created` hook call.
- `execution/subagents.ts:241` handle. C2, the child's start claim reads the tree's entry.
- `execution/subagents.ts:255` secrets. Not a crossing. A fresh set for a boolean flag read, with which no text is redacted.
- `execution/subagents.ts:278`, `:283` origin, chain. C4 and C5, `cross` of the lifecycle call.
- `execution/subagents.ts:287` secrets, handle. C9 and C12.
- `execution/thread-files.ts:184`, `:185`, `:187`, `:195`, `:202`, `:212`, `:221`, `:231` origin. C14, a file read checks the chain and writes nothing.
- `execution/thread-state.ts:303` origin. C4 and C14, a relayed state's origin is `originOf` its authority, and a local state's is today's.
- `execution/thread-state.ts:438`, `:447` secrets, handle. C9, C12, and provenance from the chain's last link.
- `execution/thread-state.ts:505`, `:518`, `:519`. C18.
- `execution/thread-state.ts:567` secrets. C9, the check moves into the admission (finding 16).
- `execution/thread-state.ts:577` handle. C9, C12, and C15 (finding 4).
- `execution/thread-state.ts:703`, `:705` chain, secrets, handle. C4, `cross`.
- `execution/thread-state.ts:807` origin. C16.
- `execution/thread-state.ts:821` origin. C17.
- `execution/thread-state.ts:848`, `:851`, `:867`, `:874`, `:888` secrets, chain. C4. `cross` learns the target's classification into the source's set, and `relayedState` takes the authority.
- `execution/tool-scope.ts:31`, `:63`, `:68`. Local. A run's tool scope takes its own set, its own deadline, and, inside a direct run at rest, today's chain.
- `execution/tools.ts:289`, `:295` origin, chain. Local, as today. A lifecycle call's own writes take its context's origin, and C5 crosses from it.
- `execution/tools.ts:304` secrets. Not a crossing. The side's own flags, read with its own set.
- `execution/Execution.ts:316` origin. Local. Settlement is today's (C8 deleted).
- `store/RunStore.ts:219` origin. C16.
- `store/RunStore.ts:242`, `:273` origin. C7, the admission's fence.
- `store/RunStore.ts:367` origin. C6 and C7, initialization's write.
- `store/SubagentStore.ts:168`, `:204` origin. Rule 17. A create writes the child in one transaction fenced on the lifecycle call's own origin.
- `store/ThreadStore.ts:139` origin. C17.

Refused, a crossing that rule C1 or C13 removes. The local path through each site is unchanged.

- `execution/ThreadSupervisor.ts:382`, `:389`, `:391`. C13 for `invokeTool`. The control's `direct` is reached only from a state at rest.
- `execution/ThreadSupervisor.ts:396`. C13 for `runAgent` (note 17).
- `execution/direct.ts:35`, `:37`, `:56`, `:62`, `:67`. C13 for `invokeTool`. A direct run at rest keeps today's set, chain, and deadline.
- `execution/messages.ts:298`, `:299`. C13 for `updateMessage` (finding 5).
- `execution/thread-files.ts:138`, `:143`, `:144`, `:145`, `:150`, `:161`. C13 for the file writes.
- `execution/thread-state.ts:407`, `:425`, `:430`. C13 for the message writes (findings 5 and 14).
- `execution/thread-state.ts:529`, `:530`. C13 for `setEnv`.
- `execution/thread-state.ts:596`, `:601`, `:603`, `:621`. C13 for `invokeTool` (findings 1, 4, and 6). Line 621 is the nested call within an execution, which a relayed handle never reaches.
- `execution/thread-state.ts:784`. C13 for `runAgent` (note 17).
- `store/MessageStore.ts:193`, `:216`. C13 for `updateMessage` and `deleteMessage`.
- `store/ThreadStore.ts:110`. C13 for `setEnv`.

Local to the probe, but reached by a relayed handle today.

- `execution/messages.ts:162`, the redaction of `injectMessage`'s pipeline. C13 removes the relayed path (finding 5).
- `execution/thread-state.ts:383`, the write context of a handle. C13 removes the relayed path.
- `execution/thread-files.ts:177`, a chunk read of `readFileStream`. C14.
- `execution/hooks.ts:432`, `execution/tools.ts:217` and `:232`, and `execution/subagents.ts:103`. Local, as today (C10 deleted).

The other local sites build a classification over the run's live set (`registry-secrets.ts`, `prepare-sides.ts`, and `learnToolVariables` in `tools.ts` and `drain.ts`), are the CLI's own printing set (`cli/shared.ts`), or are the store's runtime checks against a flow. None of them crosses.

## 7. Blocking waits

31. **A wait is bound to one session by the entry it admitted.** A blocking create or create-or-continue makes a `wait_id`, admits its message to the child, and inserts its `subagent_waits` row with that entry's sequence, in one transaction fenced on the caller's origin. Two concurrent invocations make two rows and never share one (review finding 2).
32. The transaction that delivers entry `entry_seq` to the child writes the child's current `session_id` (rule 2 opens one if none is open) into every wait with that `entry_seq`. A wait whose entry has not been taken has no session, so a close of an earlier session cannot answer it.
33. A closing settlement writes `outcome`, `result`, and the copied result attachments into every wait bound to its `session_id`.
34. The waiting invocation observes its row in SQLite. The supervisor's 250 ms tick wakes it, and an in-process signal wakes it at once when the child ran locally. The child can settle in another process.
35. **Acknowledgement is atomic with the tool result.** The parent's transaction that stores the lifecycle call's result also deletes the wait row, answered or not. A wait from a handler's or a hook's `invokeTool` has no stored result, so the invocation deletes its row in a fenced transaction before it returns the answer to user code (review finding 3). Such an `invokeTool` runs on the caller's own thread, because a relayed handle refuses `invokeTool` (rule C1). The design review of `08f04af` found this cleanup ownerless when the hook's time limit ends while the wait polls, or when the result is stored after the invocation's authority ended (its finding 8). M3b-3 settles it with the rest of section 7, binding the acknowledgement to the wait id and the parent flow, and keeping rule 37's wait outside the tool time limit.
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

50. **One rule for every crossing.** When a write names attachments and its target thread is not the thread the paths belong to, Spindle copies each file into the target's `/attachments/<uuid>` in the write's transaction, and the stored reference names the target-local path. The crossings are `initAttachmentsProperty`, `subagent_message` attachments, `queueMessage` through a relayed handle, and a close's result attachments. A relayed `injectMessage` is refused (rule C1), so it copies nothing.
51. A reference names a version. An `AttachmentRef` carries the `id` that names one version of the file (`docs/design/thread-files.md` section 1). The copy checks that the source path still holds that `id`. A path alone, from a tool argument, names the file the path holds when the write runs.
52. A copy inserts one `files` row naming the source's `content_id`, so no bytes are copied and the 256 MiB transaction limit does not count it. It keeps `name` (redacted by rule 43 when crossing upward), `mime_type` (replaced by `application/octet-stream` when it holds a child's secret, as `tools.ts` does for a new attachment), `size`, `metadata`, `width`, and `height`.
53. Outside a close, a missing path, a changed version, or a directory fails the write and copies nothing. Inside a close, rule 39 applies.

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
| A child hits its turn limit | Close | The parent hears that the limit was reached without a result, with the last reply labelled, and a blocking call gets an error result (rules 5 and 38). |
| A child awaits a human who never answers | Blocking wait | The wait holds. Abort, terminate, or answer the child. |
| A result attachment was deleted or replaced before the close | Close | The delivery degrades to text with a note, and the close commits (rule 39). |
| The parent is terminated when the child closes | Close | The queue entry is dropped, and the close commits. |
| A child's secret reaches a result, an error, a notification, a label, or a file name | Upward crossing | Redacted with the child's secrets before admission (rule 43). |
| A hook returns a free-text `subagent_id` | `before_create_message` | The hook fails (rule 24). |
| Code calls `invokeTool`, a message write, `setEnv`, a file write, or `runAgent` through a handle on another thread | Relayed handle | The promise rejects with `RelayedHandleUnsupported`, code `relayed_handle_unsupported`, and nothing runs or registers on either thread (rules C1 and C13). |
| A parent's hook queues work on a child, or terminates it, and expires before the commit | Relayed write | The fence reads the chain at commit and refuses, and nothing is admitted or marked (rules C7 and C16). |
| A tool with a `uses` list queues a tool on a child through a handle | Relayed admission | The target is checked against the caller's `uses` before admission, and a target outside it throws (rule C15). |
| Queued tool arguments, or a value written with `setValue` through a handle, hold a secret of the source | Admission, key-value write | The call throws, prints no value, and writes nothing (rules C9 and C17). |
| A secret is read with `env()` through a handle, then written on the reader's own thread | Relayed read | The value joined the reader's live set at the read, so the write redacts it (rule C18). |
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
11. A relayed handle starts no work on the other thread (rules C1, C13, and C17). Section 6a, "The divergence and the ledger", holds the entry's text.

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

Each build reads the Subagents page and Runtime sections 7, 8, and 10 for statements that carry no keyword, and adds the ones it finds to `requirements.extra.json`.
