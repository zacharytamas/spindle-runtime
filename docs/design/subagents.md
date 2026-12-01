# Subagents

**Status.** Draft for milestone M3b, written on 2026-12-01 from Standard Agent Specification 0.2.0 (`f462a67`), `@standardagents/spec` as installed, and Spindle at `c576279`. Section 12 lists the choices the operator can overrule. The rules on how a parent's flow and a child's flow live and end are in `docs/design/thread-ownership.md`, section "Decisions for M3b".

Today a thread has no children. `ThreadState.children` is an empty array, `getChildThread` and `getParentThread` return `null`, `setStatus` does nothing, and `notifyParent` rejects with "It arrives with M3". A side's `subagents` declarations pass the definition check and are then ignored. M3b makes a declared relationship spawn a child thread, gives the parent a registry and three lifecycle tools, routes the child's results back, and composes the child's required parent hooks.

## 1. Data shape

A child is an ordinary thread. Two facts link it to its parent, and one fact is derived.

- **The child's `threads` row.** `parent_id` already exists (migration `0001`) and names the parent. `arguments` already exists and holds the validated creation arguments. `ThreadState.arguments` and prompt interpolation already read it through `validatedArguments` in `assemble.ts`, so a child's arguments reach both of its sides with no new code path.
- **A registry row in a new `subagents` table** (migration `0013`). One row per child. Columns are `reference` (the child thread id, primary key, foreign key to `threads`), `parent_id` (foreign key to `threads`), `side` (`a` or `b`, the owning side), `relationship`, `agent` (the implementing agent's qualified name), `title`, `description`, `blocking`, `thread_name`, `initial_arguments`, `spawn_group_id`, `parent_communication`, `status_text`, `created_at`, and `wait_flow` and `wait_call` (section 6). An index on `(parent_id, relationship)` serves `maxInstances` and the `subagents` tool.
- **Lifecycle status is derived, never stored.** A registry entry's `status` is computed from the child's own `threads` row at read time. `terminated_at` set gives `terminated`. `run_state` `running` gives `running`. `idle` with reason `awaiting_human` gives `awaiting_human`. Any other `idle` gives `idle`, and `failed` gives `failed`. A stored copy would need a write in every settlement, recovery, and termination path, and any path that missed it would show the parent a wrong status. The join costs one indexed lookup per child.

`SubagentRegistryEntry` maps from the row. `reference`, `relationship`, `name` (the implementing agent's unqualified name), `title`, `description`, `blocking`, `threadName`, `initialArguments`, `spawnGroupId`, `createdAt`, and `parentCommunication` come from columns, and `status` from the derivation. Spindle adds one field, `statusText`, which holds the last label from `setStatus` or `sessionStatus` (section 5.3).

**Message fields.** A `Message` has nine `subagent_*` fields, which `store/schema.ts` fills with `null` today. M3b stores one of them. `messages` gains a nullable `subagent_id` column in migration `0013`. The other eight (`subagent_relationship`, `subagent_name`, `subagent_title`, `subagent_description`, `subagent_status`, `subagent_blocking`, `subagent_thread_name`, `subagent_spawn_group_id`) are projected at read time from the registry row that `subagent_id` names in the same thread's registry, and are `null` when there is none. The runtime sets `subagent_id` on every message a child's traffic creates in its parent (section 5) and on the result of a lifecycle call that names one child. A `before_create_message` hook may set or clear `subagent_id`, and the store keeps what it returns (`specification:hooks:41d77a88`). A hook's values for the eight projected fields are ignored, because they are projections, not facts of the message.

**Why `reference` is the child thread id.** The package documents `reference` as "Child thread UUID used as stable reference address". A separate id would need a lookup table and could drift from the thread.

## 2. Relationships and their names

1. A relationship's name is its `as`, or the unqualified part of `agent`. Names are already checked for `/`, for a collision with the side's prompt tools, and for appearing on both sides. M3b adds the reserved-name check with its own code, `subagent_relationship_reserved`, for `subagents`, `subagent_create`, and `subagent_message` (`RESERVED_RELATIONSHIP_NAMES` in the package).
2. A relationship is **enabled** when it has no `optional`, or when `env(optional)` on the parent resolves to `true`, `1`, or `yes` in any case. A flag that does not resolve disables the relationship. Spindle evaluates the flag each time it builds a tool list and each time a lifecycle call names the relationship, so a `setEnv` takes effect at the next step.
3. A relationship is **model-visible** when it is enabled and not `hidden`.
4. Lifecycle calls that name an undeclared or disabled relationship fail with a tool error and create nothing (`specification:subagents:0d1b886d`). A hidden enabled relationship is accepted from code and refused from a model call, because a model call for it can only come from a model that guessed the name.

## 3. Lifecycle tools

Spindle adds a fourth kind of callable to `Callable` in `turn.ts`, a runtime lifecycle tool, beside function tools, prompt tools, and agent tools. `exposedTools` appends the three lifecycle tools after the prompt's own tools when the side has at least one model-visible relationship. `executeTool` dispatches them to `execution/subagents.ts`. They are reachable from code through `state.invokeTool` and `state.queueTool` on any prompt-backed or handler-backed side that declares a relationship, hidden ones included.

5. **`subagents`** takes no arguments. It returns a JSON array with one object per registry row of the calling side's relationships, in `created_at` order: `reference`, `relationship`, `agent`, `name` (the instance display name), `status`, `statusText`, `initialArguments`, and `createdAt`. Its description tells the model to call it before `subagent_create` so that existing instances are reused (`specification:subagents:d5c2f061`).
6. **`subagent_create`** takes `agent`, a string whose JSON Schema `enum` is the side's model-visible relationship names, `name`, a string with `minLength: 1`, and `arguments`, an object. The description lists each relationship's description (its `description`, else the child agent's `toolDescription`) and the fields of its child's side A `requiredSchema`. The schema of `arguments` is not narrowed per relationship, because one JSON Schema cannot tie `arguments` to the value of `agent` in a form that providers accept. Spindle validates `arguments` at call time against the chosen child's side A `requiredSchema`, through the same `validatedArguments` that request assembly uses. Missing required fields fail with a tool error whose text starts `subagent_arguments_required` and names each missing field (`specification:subagents:d1a641f8`).
7. **`subagent_message`** takes `reference` and `content`, and an optional `attachments` array of paths in the parent's file tree. It queues a `user` message on the child (section 5.1). A reference that is not a child of a relationship on the calling side fails with a tool error.
8. **`maxInstances`** counts the parent's registry rows for that relationship whose child is not terminated. When a create would exceed it, the call fails with a tool error that names the cap and suggests `subagent_message` with the existing references (`infrastructure:runtime:b987b6e8`). The count and the insert run in one transaction under the parent's flow fence, so two sibling calls in one step cannot both pass.
9. **Create-or-continue.** When the relationship has `blocking: true` and `maxInstances: 1` and a live instance exists, `subagent_create` messages that instance with the new initial message and waits for that session to close (`specification:subagents:2adf940e`). The new `arguments` are validated but not stored, because the spec makes the creation arguments durable for the life of the thread.

### What a create writes

10. One transaction, fenced on the parent's flow, inserts the child's `threads` row with `parent_id`, `agent_id`, and `arguments`, the registry row, the child's copied `scopedEnv` values (section 8), the copied attachments (section 7), and the child's initial queue entry. The initial entry is a `user` message whose content is `arguments[initUserMessageProperty]` when that property is set and holds a string, else the JSON text of `arguments`. `initAgentNameProperty` names the field whose string becomes `thread_name`, else the `name` argument does (`infrastructure:runtime:8e8fb06b`, `df77dcf4`).
11. After commit, the supervisor claims the child and starts its run, exactly as an external `send` to an idle thread does. A crash between the commit and the claim leaves the child with a pending entry and no run, which the next trigger delivers, as `docs/design/thread-ownership.md` decision 5 already accepts for queued work.
12. After commit, `after_subagent_created` runs on the parent with the parent's `ThreadState` and the child's (section 9). Its failure is logged and does not undo the create, as with every `after_*` hook.
13. The tool result is a JSON object with `reference`, `relationship`, and `status`. A blocking create returns the session result instead (section 6).

## 4. `ThreadState` across threads

14. `children` reads the registry rows of this thread, mapped as in section 1, as a snapshot taken when the handle was built. It is a property in the package type, so it cannot be a fresh read on every access without a getter that queries SQLite synchronously. A handle built for a later step sees later children.
15. `getChildThread(reference)` returns a handle on the child when the registry row names this thread as its parent, else `null` (`specification:threads:28e54701`). `getParentThread()` returns a handle on `parent_id`, or `null` on a root thread.
16. A handle on another thread is a **relayed handle**. It carries the origin of the handle that produced it, so a write through it is fenced on the origin's flow or invocation and expires with it (`docs/design/thread-ownership.md` decision 6). Against the target thread it acts as an external caller. It can read, `queueMessage`, `injectMessage`, `queueTool`, `runAgent`, `invokeTool` at rest, `setEnv`, `terminate`, and use the file methods. It has `execution: null`, because it does not belong to the target's flow. It cannot `stopSession` or `notifyParent` on the target, because those act on the calling thread's own session. Its `parent`-relative methods walk on from the target, so `(await state.getParentThread())?.getParentThread()` reaches the grandparent.
17. A relayed handle on a parent may write only what the child could write as an external caller. The parent's own registry and session are not writable through it.

## 5. Child to parent

### 5.1 Perspective

18. Traffic from a parent enters the child as `role: 'user'`, the side B perspective (`specification:subagents` section 6.1).
19. Traffic from a child enters the parent in the perspective that prompts the owning side, `user` for a relationship on side A and `assistant` for one on side B (`specification:threads/messages:3170d519`). The registry row's `side` column decides it, so a later edit of the parent's agent definition cannot reroute an existing child.
20. Every message that crosses a thread boundary carries `metadata.subagent_id`, the child's reference. A message a parent sends a child also carries `metadata.forwarded_from`, the parent thread's id. Routing never reads either key (`specification:threads/messages:5199f30e`).

### 5.2 Session close

21. **A child session closes** when a run of the child settles with a reason that resets `threads.session_turns`, as `docs/design/sides-and-turns.md` rule 12 defines it: `idle` with `session_stop`, `state_stop_session`, or `max_session_turns`, and `failed` with `session_fail`, `step_error`, `fatal_error`, or `execution_lost`. There is one definition, and the session-turn reset and the subagent lifecycle both read it. A settlement that pauses without closing the session (`awaiting_human`, `stop_on_response`, `handler_idle`, `max_total_steps`, `aborted`, and the rest of rule 12's list) closes nothing.
22. **The session result.** For `session_stop` and `session_fail`, the bound tool's `messageProperty` argument, and its `attachmentsProperty` paths (`specification:agents:38b9d170`). For `state_stop_session`, the `result` option. For `max_session_turns`, the text of the child's last message in the side A role. For `step_error`, `fatal_error`, and `execution_lost`, the run's error text, redacted. An absent result is the empty string.
23. **Implicit delivery.** When the effective `parentCommunication` is `implicit` and no blocking call waits on the session (section 6), the transaction that closes the session also inserts a silent queue entry on the parent in the perspective of rule 19. A successful close uses the spec's text, `Subagent (reference: {uuid}) has returned the following result:` then a blank line and the result. A failed close uses `Subagent (reference: {uuid}) failed:` then a blank line and the result. The entry carries the result's attachments, copied (section 7). After commit, the supervisor wakes the parent as an external admission does. It claims an idle parent, and a running parent takes the entry at its next step.
24. **Explicit mode.** When the effective mode is `explicit`, no close queues anything to the parent (`specification:subagents:ce7cb361`).
25. Writing the parent's entry in the child's settlement transaction makes delivery exactly once. A crash before commit leaves neither, and recovery settles the child `execution_lost`, which is itself a close and writes the failure entry in the recovery transaction.

### 5.3 Escalation from the child

26. `state.notifyParent(content)` rejects an empty string. On a child it queues a silent message with `content` on the parent in the perspective of rule 19, with `metadata.subagent_id`. On a root thread it queues nothing and resolves (`infrastructure:runtime:9a6fefbb`). It is fenced on the calling handle and does not end the session.
27. `state.setStatus(status)` rejects an empty string. On a child it writes `status_text` on the registry row, fenced on the calling handle. On a root thread it resolves and writes nothing. It never changes the derived `status`.
28. A `sessionStatus` binding writes its `messageProperty` argument to `status_text` the same way (`infrastructure:runtime:2d21d911`).
29. `state.stopSession({ result, notifyParent, status })` does its `status` write, then its `notifyParent` write, then ends the session with reason `state_stop_session` and the given `result` as the session result (`infrastructure:runtime:1a18a5ea`).

## 6. Blocking calls

30. A blocking `subagent_create`, and create-or-continue, write `wait_flow` and `wait_call` on the registry row in the transaction that admits the child's message. They name the parent flow and the parent's call message. The tool then waits until the row's wait is answered.
31. When the waited session closes, its closing transaction writes the session result to the waiting call instead of queuing it. The result is a row in a new `subagent_results` table keyed by `(parent_id, wait_flow, wait_call)`, holding `outcome`, `result`, and the copied attachments, and the transaction clears `wait_flow` and `wait_call`. The waiting tool reads the row, deletes it, and returns the result. A `session_fail` or error close returns an error tool result.
32. The wait is observed from SQLite, not from memory, because the child's run can settle in another process. A human may answer an `awaiting_human` child with `spindle send` from a second terminal. The waiting tool is woken by the supervisor's existing 250 ms tick in its own process and at once by an in-process signal when the child ran locally.
33. The blocking wait also ends, with an error tool result, when the child's run settles without closing the session and without `awaiting_human`. The result text names the reason and says the child stays addressable by `subagent_message`. Without this, a child that stops at `max_total_steps` or `handler_idle` would hold the parent's call, and the parent's thread, forever. `awaiting_human` keeps the wait, because an approval gate is the spec's own example.
34. The wait has no time limit of its own. The parent's tool time limit does not apply to a lifecycle tool, because the waiting is the runtime's, not user code's. Abort, terminate, and recovery end it (`docs/design/thread-ownership.md`, section "Decisions for M3b").

## 7. Files across threads

35. **One rule for every crossing.** When a write names attachments and its target thread differs from the thread whose files the paths refer to, Spindle copies each named file into the target's `/attachments/<uuid>` in the write's own transaction and rewrites the reference to the target-local path (`specification:subagents:99c0788e`, `specification:tools:1bd04cf2`). The crossings are `initAttachmentsProperty` at create, `subagent_message` attachments, `queueMessage` and `injectMessage` through a relayed handle, and a session result's attachments into the parent's queue entry or `subagent_results` row.
36. A copy inserts one `files` row that names the source's `content_id`, so it copies no bytes. `docs/design/thread-files.md` section 1 built the content rule for this. The copy keeps `name`, `mime_type`, `size`, `metadata`, `width`, and `height`.
37. A path that does not exist in the source thread fails the write with an error that names the path, and nothing is copied. A directory fails the same way. The copy does not count toward the 256 MiB transaction limit, because it writes no chunk.

## 8. Values across threads

38. **`scopedEnv`.** At create, for each name in the relationship's `scopedEnv` (and, for an immediate spawn, the object form's `scopedEnv`), Spindle resolves the name on the parent with `env()` and `envType()` and writes the value and its type to the child's `thread_env` in the create transaction. A name that does not resolve fails the create with a tool error that names it, the `subagent_env_required` code without a bootstrap request id, because the bootstrap endpoints need M4's server.
39. Copied values are runtime-only. They reach a model only when the child's own prompt names them, as any thread value does. Encryption at rest stays deferred with the two M2b statements, because Spindle has no key boundary (`infrastructure:runtime:021cec7c`).
40. **`setEnv` propagation.** `state.setEnv(name, value, options)` on a thread also writes the value and type to every descendant whose `terminated_at` is null, recursively, in the same transaction (`specification:threads:4e919532`). A descendant skips a name that appears in the `scopedEnv` of the relationship that spawned it, because that value was chosen for that child.
41. Thread key-value data and every other thread fact are not copied or synchronized (`infrastructure:runtime:eb83472c`, `specification:threads:318dc3fd`).

## 9. Parent hooks

42. **Composition sources.** For an active prompt, the child sources are the side A relationships in declaration order, then the side B relationships in declaration order, then the active prompt's agent tools (handoffs) in prompt tool order. Only enabled relationships count, hidden ones included (`specification:agents:ad921477`). The order of `specification:hooks:9633e5d2` decides relationships. Handoffs come after them because `specification:agents:33001fe2` composes them too and gives no order.
43. **Hook order at one position.** Every child's `before_parent` hooks in source order and `parentHooks` order, then the parent's base set (the prompt's `hooks`, else the agent's), then every child's `after_parent` hooks in the same order. A requirement without `stage` is `after_parent`.
44. **At rest** the base set is the agent's `hooks`, and the child sources are the relationships of both sides. Requirements "remain active for the lifetime of the enabled relationship", which an at-rest operation is inside.
45. **Resolution.** A requirement's hook id resolves in the child agent's package namespace, or in the global namespace for an unpacked agent, and runs with the parent's `ThreadState`. A hook that does not resolve, is not a thread hook, or is user-scoped fails closed. The definition check already refuses an unresolved id. At run time, a requirement that fails to load settles the run `failed` with `fatal_error` before the hook position runs, and names the relationship and the hook.
46. **Provenance.** A child hook receives `{ source: { kind: 'child', relationshipName, agentName, package } }`, with `package` the child's `PackageSignature` when it is packed (`specification:hooks:44aec096`). A handoff source uses the agent's unqualified name as `relationshipName`.
47. **Deduplication.** The same hook definition reached twice at one position runs once, at its first place, matching `selectHooks` today.
48. Requirements apply only to direct relationships. A grandchild's `parentHooks` never run on its grandparent.

## 10. Immediate spawning

49. When a thread is created, before `after_thread_created` and before any side takes a turn, Spindle spawns every enabled `immediate` relationship of both sides, in the order of rule 42. Each spawn writes the registry row, the child thread, and copied `scopedEnv` values, with no initial message, so the child waits idle for traffic. All immediate children of one thread share one `spawn_group_id`.
50. In the object form, `nameEnv` resolves to the child's `thread_name` and `descriptionEnv` to the registry `description`. Spindle runs no bootstrap model pass (`specification:subagents:34e53437`, a MAY).
51. Spawning recurses. An immediate child's own immediate relationships spawn when the child is created, in the same transaction.
52. A cycle of immediate relationships would spawn without end, so the definition check refuses it with the new code `subagent_immediate_cycle`. This is a Spindle addition, to record in `DIVERGENCES.md`.

## 11. Failure modes

| What goes wrong | Where | What Spindle does |
|---|---|---|
| The model calls `subagent_create` with an `agent` outside the enum | Tool argument validation | Tool error. Nothing is created. |
| Two sibling calls in one step both create under `maxInstances: 1` | Create transaction | The count and insert share one fenced transaction, so the second fails with the cap error. |
| The model omits `name` or passes an empty one | Tool argument validation | Tool error from `minLength: 1`. Nothing is created. |
| A required child argument is missing | Create | `subagent_arguments_required` error naming the fields. Nothing is created. |
| A `scopedEnv` name does not resolve on the parent | Create | `subagent_env_required` error naming it. Nothing is created. |
| An attachment path is missing in the source thread | Any crossing | The write fails naming the path. Nothing is copied. |
| The parent's flow ends between the tool call and the create's commit | Create transaction | The fence refuses the commit with `FlowEnded`. No child exists. |
| The process dies after the create commits and before the child is claimed | Supervisor | The child holds a pending entry. The next trigger delivers it. |
| The child's run is lost | Recovery | `execution_lost` is a session close, so recovery writes the implicit failure entry, or answers a blocking wait, in its own transaction. |
| A child never closes its session and does not await a human | Blocking wait | Rule 33 returns an error result when its run settles. |
| A child awaits a human that never answers | Blocking wait | The wait holds. Abort or terminate the parent, or answer the child with `spindle send`. |
| A child's hook or tool throws while delivering to the parent | Child settlement | The parent entry is part of the settlement transaction, so a failed transaction rolls both back and the run settles as it would without a parent. |
| A required parent hook fails to load | Hook resolution | The parent's run settles `failed` with `fatal_error` naming the relationship and hook. |
| A secret reaches a result or a status label | Session result, `status_text` | The child's redaction applies before the result leaves the child. `status_text` is redacted with the child's secrets at write time. |
| `setEnv` meets a terminated descendant | Propagation | It is skipped. |

## 12. Decisions the spec leaves open

### For the operator

1. **The blocking wait ends early when a child stops without closing its session** (rule 33). The spec says only that a blocking create awaits the session's close. A literal reading would hold the parent's thread until someone messages an idle child. The alternative is the literal reading, with abort or terminate as the way out.
2. **Terminating a parent terminates its descendants** (thread-ownership M3b decision 3). The spec allows a "parent teardown policy" and defines none. The alternative leaves children running with a parent that rejects their completions.
3. **`spindle run` waits for the tree its message started** (thread-ownership M3b decision 5). The alternative exits when the root settles, as today, which cancels running children in `:memory:` and leaves them `execution_lost` in a file database.
4. **`status` is derived and the label is `statusText`** (rules 1 and 27). The package type has one `status` field, which the spec says lifecycle transitions and `setStatus` both write. One shared field would let a settlement erase a label, or a label hide a failure. The alternative stores one field that the last writer wins.

### Decided by this note

- The registry is a table of its own, not a JSON column on the parent, because `maxInstances` and status need indexed reads under concurrent creates.
- `subagent_create.arguments` is one object schema, validated per relationship at call time.
- Session results that a blocking call waits on go to `subagent_results`, so a wait survives the child settling in another process.
- No bootstrap model pass for immediate spawns, and no scoped-variable bootstrap endpoints before M4.

## 13. To record in `DIVERGENCES.md` during the build

1. `statusText` on registry entries and in the `subagents` tool, and a derived `status` (rule 4 of section 12).
2. The early end of a blocking wait (rule 33).
3. Cascading termination (section 12 item 2).
4. `subagent_immediate_cycle` (rule 52).
5. `subagent_env_required` without a bootstrap request id, until M4.
6. `specification:runtime` section 7.3.1 orders child hooks "in prompt tool order", and Hooks section 1.3 orders them by side and declaration. Spindle follows Hooks section 1.3 for relationships and uses prompt tool order only for handoffs (rule 42).
7. `children` is a snapshot per handle (rule 14).

## 14. Not in M3b

- The scoped-variable bootstrap endpoints, `GET` and `POST /threads/{id}/variables/{request_id}`. They move to M4 with the server: `infrastructure:runtime:875c2e22`, `100eb1d6`, `c36ba9d1`, and `specification:subagents:c300b4f1`, `1c066041`.
- Encryption of `scopedEnv` values at rest: `infrastructure:runtime:021cec7c`, deferred with M2b's two statements.
- The bootstrap model pass for immediate spawns: `specification:subagents:34e53437` becomes `not-implemented` with a reason, as a MAY.
- Archival or eviction of idle children. The spec leaves retention to the runtime, and Spindle keeps every child.

## 15. Ledger mapping

The ledger names 103 statements for M3b, about twice the 50 that `docs/plans/milestones.md` estimated. Each pull request below settles the statements listed for it. A statement listed for a later pull request stays `planned` or `partial` until then. The five bootstrap statements move to M4, one MAY becomes `not-implemented`, and one stays deferred with the M2b encryption statements.

- **M3b-1** (31, 3 of them partial today): `infrastructure:runtime:561548ef`, `infrastructure:runtime:8e8fb06b`, `infrastructure:runtime:a3334b21`, `infrastructure:runtime:b987b6e8`, `infrastructure:runtime:c146d0dd`, `infrastructure:runtime:c8fcd64f`, `infrastructure:runtime:ccbb1047`, `infrastructure:runtime:e32d5b36`, `infrastructure:runtime:e65dd4b8`, `infrastructure:runtime:f4e7b1f2`, `infrastructure:runtime:fc8cb7d6`, `specification:agents:2d27cbb9`, `specification:hooks:118d0ec4`, `specification:hooks:41d77a88`, `specification:subagents:0d1b886d`, `specification:subagents:33e1b504`, `specification:subagents:3890a235`, `specification:subagents:48abb804`, `specification:subagents:6900ef7a`, `specification:subagents:acaa04fa`, `specification:subagents:c2501258`, `specification:subagents:d1a641f8`, `specification:subagents:d4f8fd38`, `specification:subagents:d5c2f061`, `specification:subagents:fe1c0e17`, `specification:threads/messages:4f934f65`, `specification:threads:28e54701`, `specification:threads:9b4acd53`, `specification:threads:e6e64d26`, `specification:threads:ef0531e9`, `specification:threads:fd9152b3`.
- **M3b-2** (17, 2 of them partial today): `infrastructure:runtime:1a18a5ea`, `infrastructure:runtime:2d21d911`, `infrastructure:runtime:7e19608c`, `infrastructure:runtime:86cae814`, `infrastructure:runtime:9a6fefbb`, `infrastructure:runtime:e96197b3`, `infrastructure:runtime:ec175c0b`, `specification:subagents:5898017d`, `specification:subagents:72d479f3`, `specification:subagents:caab9448`, `specification:subagents:ce7cb361`, `specification:subagents:f90a913f`, `specification:threads/execution-state:d0569ee5`, `specification:threads/messages:3170d519`, `specification:threads/messages:5199f30e`, `specification:threads/messages:eef7a3ba`, `specification:threads:6a8e34ca`.
- **M3b-3** (4): `infrastructure:runtime:3a060edd`, `specification:agents:f990f511`, `specification:subagents:2adf940e`, `specification:threads:e674679a`.
- **M3b-4** (27, 2 of them partial today): `infrastructure:runtime:128dcfef`, `infrastructure:runtime:65371315`, `infrastructure:runtime:927e781c`, `infrastructure:runtime:aa3bc01f`, `infrastructure:runtime:ad46a01d`, `infrastructure:runtime:d58efebf`, `infrastructure:runtime:d9092106`, `infrastructure:runtime:d93cf063`, `infrastructure:runtime:df77dcf4`, `infrastructure:runtime:eb83472c`, `infrastructure:runtime:f89eb38a`, `specification:agents:38b9d170`, `specification:subagents:149f2374`, `specification:subagents:332f8028`, `specification:subagents:33a03ae5`, `specification:subagents:99c0788e`, `specification:subagents:bf140dbe`, `specification:subagents:f3d43096`, `specification:threads/messages:fabe486e`, `specification:threads:318dc3fd`, `specification:threads:4e919532`, `specification:threads:9e3d249c`, `specification:threads:d5168724`, `specification:threads:d5d4f874`, `specification:tools:1bd04cf2`, `specification:tools:70b6bb88`, `specification:tools:f50277e6`.
- **M3b-5** (17, 4 of them partial today): `distribution:packaging:e7c13b74`, `infrastructure:runtime:54b1505b`, `infrastructure:runtime:71c24464`, `infrastructure:runtime:a7507250`, `specification:agents:0e84ace1`, `specification:agents:33001fe2`, `specification:agents:3df5dfaf`, `specification:agents:695692ce`, `specification:agents:6b09f66f`, `specification:agents:ad921477`, `specification:agents:b7f504f1`, `specification:agents:fd653f22`, `specification:hooks:44aec096`, `specification:hooks:6fc64bc7`, `specification:hooks:9633e5d2`, `specification:hooks:b7d23996`, `specification:hooks:e1f01e0b`.
- **M4** (5): `infrastructure:runtime:100eb1d6`, `infrastructure:runtime:875c2e22`, `infrastructure:runtime:c36ba9d1`, `specification:subagents:1c066041`, `specification:subagents:c300b4f1`.
- **not-implemented** (1): `specification:subagents:34e53437`.
- **deferred** (1): `infrastructure:runtime:021cec7c`.

The pull requests are M3b-1 spawn and registry (sections 1 to 4), M3b-2 child to parent (section 5), M3b-3 blocking calls and the tree (section 6 and the thread-ownership decisions), M3b-4 files, values, and immediate spawning (sections 7, 8, and 10), and M3b-5 parent hooks (section 9). Each build reads the Subagents page and Runtime sections 7, 8, and 10 for statements that carry no keyword, and adds the ones it finds to `requirements.extra.json`.
