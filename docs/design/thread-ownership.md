# Thread ownership

## Execution ownership

**The rule.** A thread has at most one flow. Every write made for an execution names its flow, and the transaction that commits the write checks that the flow still owns the thread. A write from a flow that no longer owns the thread fails with a typed error and changes nothing.

The [Client API](client-api.md#9-changes-to-earlier-notes) adds an exclusive server lease and allows message deletion on terminated threads through its HTTP route.

1. Every mutation that a tool, a hook, or the loop makes carries its flow, and the store checks it at commit. That covers message inserts, updates, and deletes, key-value writes, queue admissions from inside an execution, terminate from inside an execution, and settlement.
2. A holder is one process. The holder row stores the holder's ID and PID. An observer that finds the process gone repairs the thread immediately. An observer that finds the process alive, or cannot tell, reports the thread as running. Automatic recovery never takes over a live process. The server lease governs admission separately. A timer polls for a terminate or abort requested by another process. (Operator decision.)
3. While a live server holds the lease, `recover` refuses even with `--force`, and `status` does not repair. Otherwise, `spindle recover <thread>` settles a thread whose holder's process is gone, just as a status read does, and reports it. With `--force`, it also settles a thread whose holder is alive (or looks alive) as `failed` with reason `execution_lost`, providing an escape for a frozen process or a recycled PID. It prints what it took over, and rule 1 refuses further writes from the old holder.
4. Wall-clock time plays no part in deciding whether an execution is lost. It is used only for `since` and record timestamps.
5. An abort does not free the thread while user code of that flow is still running in this process. The flow keeps its claim, and `run_state` stays `running`, until the last callback settles. New sends and queued work wait in the queue. When cleanup finishes, the supervisor settles the run `idle` with the abort's reason and drains the queue like an ordinary settlement. Three cases end the wait sooner:
   - **Terminate** settles the run immediately as `idle` with `aborted`. Nothing can start on a terminated thread, so no second execution needs to wait; writes from still-running callbacks are refused.
   - **Orderly process exit** settles aborting flows as `idle` with the abort's reason before exiting, because callbacks end with the process (for example, `spindle run` after a second Ctrl-C).
   - **External recovery** (from another process or `recover --force`) already displaced the flow, so rule 1 refuses its writes and nothing needs to wait.

   Before settling a success or failure, or continuing with queued work, the flow waits for every callback it started to return or time out, including nested tools and hooks started by unawaited writes. A nested tool can still write through its live handle during the wait, and an abort follows the rules above.

   A provider request uses cooperative cancellation. Spindle signals abort and stops waiting for the provider. A pending `stream()` or iterator read can still be running when the next send starts. Providers should stop external work on abort. Spindle discards the late reply.

   If the process is killed while waiting, the thread reads `failed` with `execution_lost` and queued work waits for the next trigger. Nothing is persisted to wake it.
6. A handle given to a tool or hook stops working when that tool or hook returns, rejects, times out, or is aborted. Spindle checks the handle immediately before each create or update hook that can change a draft. An expired handle cannot start another such hook. The store checks again at commit and refuses a late write. (Operator decision.)
7. Recovery identifies open calls from facts the runtime wrote, never from fields hooks or user code can change. Two columns on `messages` hold them: `flow_id` (set when the runtime inserts a message for an execution) and `caller_seq` (set on a tool result to name the message holding its call). An open call is an entry in `tool_calls` on a message with the lost flow's `flow_id` that has no result matching that `caller_seq` and call ID. Call IDs compare as bytes on both drivers. Request assembly and delete cascades pair results with calls through `caller_seq` as well.
8. A message holding an open call of a running flow cannot be deleted; the delete fails with a typed error.
9. On a terminated thread, a fresh external state handle can inject a message, but cannot update or delete messages or write values. A handle retained across termination is expired.
10. A tool call is not queued when its arguments hold a known secret. `queueTool` throws without printing the value. Display fields of a queued attachment are redacted at admission. (Operator decision.)

**What is left out, and why.**

- A separate call ledger would duplicate the facts in `flow_id` and `caller_seq` (decision 7).
- A boot ID and PID namespace domain. Spindle's deployment contract is one machine with one database file; a database shared across machines is not supported.
- An event-loop heartbeat counter. Decision 2 replaces it, because an event-loop heartbeat cannot distinguish a frozen process from one busy in synchronous code.
- A persisted wake for work admitted during an abort, and an admission watermark at the step cap. Leftover queued work waits for the next trigger, and run status shows why.
- Removing `ThreadStore.transaction` from the interface. The store's own tests use it.

**The step cap.** An execution that reaches `stepCap` ends even when another stop rule also applies or the queue holds work. When the queue is empty, ordinary stop precedence applies, so a response that ends the turn at the cap settles with its own reason. When the queue holds work that the execution would otherwise run, the thread settles `idle` with reason `max_total_steps` so the operator sees why work stayed queued. A waiting human send counts as the next trigger and starts a new execution with a fresh step cap. Work queued by a hook or tool stays queued until a trigger arrives if no sender is waiting.

**Stop.** The loop checks the stop flag at every boundary, including after awaited hooks, before entering a tool, and before retrying a model call. A call prevented from starting by stop gets one error result stating it did not run, and no hook can change its status or call link.

**An unreadable queue entry** stays in `queue` with its sequence and payload, is marked `failed_delivery`, and is skipped so later entries still deliver.

<a id="queue-holder-cleanup-and-callback-lifetime-m1c-4"></a>

## Queue, holder cleanup, and callback lifetime

### 1. A queue entry that could not be delivered

**Rule.** Only an operator naming the entry removes a `failed_delivery` row. No run reads it again, and nothing about it is written into thread messages. `spindle status <thread>` prints one line per failed entry after the `queued` line (`failed delivery <seq> <kind> queued <time>`, matching the timestamp format of `since`), and prints no extra lines when there are none. `spindle recover <thread> --discard-failed <seq>` removes that one entry, prints `thread <thread>: removed failed delivery <seq> (<kind>). Nothing else changed.`, and exits 0. With `--discard-failed`, `recover` settles no run and may run while the thread runs. It changes nothing and exits 1 if `<seq>` is not a failed delivery of that thread (`spindle: thread <thread> has no failed delivery <seq>`) or if the thread is terminated (`spindle: thread <thread> is terminated, so its queue is kept`, by decision 9). A waiting sender receives `failedDelivery: true` in its `Delivery` rather than only `stillQueued: false`.

**Reason.** The entry represents a request from a person or tool, so only an operator may drop it. Retrying under the same decoder fails identically, and re-inserting at its old sequence would deliver it ahead of entries already taken. Neither command prints the unreadable raw payload because its bytes could carry terminal control codes; the `queue` table retains them for `sqlite3`.

**Left alone.** A well-formed entry for a missing tool still delivers and receives an error result. An SQLite error while reading the head rolls back and leaves the entry pending.

### 2. The holder row of a killed process

**Rule.** A holder row is deleted once its process is observed gone and no running thread names it. The liveness probe checks `ESRCH`, a non-positive PID, or this process's own PID without a local registration. Recovery deletes the row in the transaction settling the dead holder's last claim, whether triggered by a status read, the control poll, or `spindle recover`. Every supervisor's control poll also deletes dead holders with no claim (such as a killed idle `spindle chat`). An orderly exit deletes its own row.

A row whose process probes alive is never deleted, even with no claim and even after `spindle recover --force` settled its thread. A recycled PID keeps its stale row until that unrelated process exits.

**Reason.** Deleting a live holder's row would make its next claim look lost to observers and allow takeover of a live process. A row with no running claim participates in no ownership decision, so keeping a stale row costs only one probe per poll.

**What the operator sees.** The CLI stops reporting `held by process` once the thread settles.

### 3. A nested tool is pending from the call

**Rule.** Calling `state.invokeTool` on a live handle registers as pending for its flow in the same synchronous step and stays pending until its promise settles. That covers lookup, `uses` checks, required variables, and argument validation (which can run async schema user code). The tracked operation is named `tool <name>`, so `onHold` and waiting messages display the same label as an entered tool. A run ending while such a call is unsettled waits for it under decision 5.

A nested call refused before `execute` starts resolves (never rejects) with an error `ToolResult`. A `uses` or schema refusal returns its error result, and a stop or abort reaching the call before `execute` returns `notRun`. Calling on an already-expired handle is not a nested call; it rejects with the handle's error and registers nothing (decision 6).

**Left alone.** Terminate still settles immediately without waiting. Hooks of a nested write register when the hook is entered.

### 4. An abort that arrives while a run waits for its callbacks

**Rule.** Once the step loop returns its outcome (success, stop, cap, or failure) and the run waits for callbacks, an abort no longer overwrites that outcome. The abort fires the signal and the run waits under decision 5, then settles with the original status, reason, and error (so a failed last step still reports `failed`, `step_error` or `fatal_error`, and its error rather than `idle aborted_by_user`). An abort from an orderly exit ends the wait immediately and settles with that same outcome. Terminate still settles `idle aborted`, and loss settles `failed execution_lost`.

Queued work follows the settled outcome, not the abort. After a failure, queued work waits for a waiting sender or the next trigger. After a success, the aborted flow does not continue in place; once callbacks return, the supervisor starts a fresh flow for queued work under decision 5. After an orderly exit, nothing starts. At the step cap with queued work, the run settles `max_total_steps` and leaves queued work for the next trigger. A closing supervisor settles the run and takes no queued work.

**Reason.** Completed work already determined the outcome, and the error is the only record of why the run failed. An abort during callback wait asks to stop waiting, not to rewrite history. This wait runs outside the interruptible loop region in a second post-loop wait.

### Queue tradeoffs

- **Discard and never retry.** A `--retry-failed <seq>` command could rescue an entry readable by a newer Spindle, but no version currently writes such entries.
- **No note in the thread.** Inserting a system message about a failed entry would fabricate a write nobody requested about unreadable bytes.
- **Failures leave the queue after an abort during wait.** Keeping the failure rule in one place is simpler than matching a mid-step Ctrl-C by starting a fresh flow.

<a id="parent-and-child-flows-m3b"></a>

## Parent and child flows

### 1. A child is another thread with its own flow

**Rule.** Each thread still has at most one flow. Because a child is a separate thread, a parent and child can each run a flow concurrently in one process or two. Nothing claims two threads at once. A parent flow never waits for a child's claim, and a child flow never waits for its parent's claim. Child traffic reaches a running parent through the parent's queue, preventing claim deadlocks.

Writes from a parent's tool or hook to a child go through a relayed handle along one of four routes ([subagents section 6a](subagents.md#6a-crossings)):
- an admission (`queueMessage`, `queueTool`, or `runAgent`);
- a data write;
- a message write (running the child's hooks inside the caller's call);
- `invokeTool` (starting a direct run on the child).

Each is an external write to the child, fenced at commit on every authority in the handle's chain ([subagents rules C7, C16, C17, C22, and C23](subagents.md)). Only a direct run claims the child, and a claim never waits, so a running child rejects it with `ThreadBusy` (rule C24). A blocking lifecycle call waits for a child's session, so its transaction refuses any wait on a thread that already waits on the call, directly or through stored waiters of another wait (rule C34), preventing wait cycles. A direct run serves the parent's call: the parent's flow waits for it, and aborting the parent aborts it (rule C29). No other work on the child binds to the parent's flow. Child creation commits fenced on the parent even though most written rows belong to the child.

### 2. Abort

**Rule.** Aborting a parent's run deletes every `subagent_waits` row whose origin is that flow in the settlement transaction. It also aborts a local child run serving an aborted wait, meaning the child's flow equals `session_flow`, the aborted wait binds to that `session_id`, and no other wait binds to the same session. A run doing earlier, unrelated work is never aborted for a wait whose entry is still queued. Children in another process, children with another active waiter on the same session, and non-blocking children keep running (operator decision 9). A later close of a session whose waits were deleted answers no wait and delivers under [subagents rule 38](subagents.md).

**Reason.** A blocking child's session exists to answer a call; once no caller waits, the session has no reader. A non-blocking child is independent work that the parent does not own.

### 3. Terminate

**Rule.** Terminating a thread terminates every descendant whose `terminated_at` is null in the same transaction and settles each running descendant `idle` with `aborted`. Local runs cancel after commit; runs in another process stop at their control poll. A terminated child's registry status derives as `terminated`. A wait on a terminated child ends without an answer ([subagents rule 36](subagents.md)).

**Reason.** A terminated parent rejects every queued message, so a running child could never report back. The spec lists "a parent teardown policy" among instance destruction causes without defining one.

### 4. Recovery

**Rule.** Recovering a lost parent repairs its open calls under decision 7 with one addition: for an open lifecycle call whose wait row holds a committed answer, recovery writes that answer as the call's result rather than the unknown-outcome error. The same transaction deletes every wait row whose origin is the lost flow, answered or not.

Recovering a lost child settles it `failed` with `execution_lost`. When the child's `session_flow` names the lost flow ([subagents rule 1](subagents.md)), recovery closes the session, answers its bound waits, and writes its delivery to the parent in the same transaction. A lost direct run on a parked child closes nothing. A status read or control poll that performs recovery starts no run; the delivery entry has `wake` set, and decision 6 starts the parent.

**Reason.** A committed answer is a fact; replacing it with an unknown-outcome error would discard work the child finished.

### 5. The hold, and a short-lived command

**Rule.** A blocking lifecycle call is a callback under decision 5, pending from the call (section "Queue, holder cleanup, and callback lifetime", rule 3). Parent settlement waits for it like any tool. Non-blocking children are not callbacks of the parent, so the parent settles without waiting for them.

`spindle run` and `spindle send` return once the **subtree of the addressed thread** is quiet (the thread and all non-terminated descendants). The subtree is quiet when no execution is live in this process, no thread in the subtree runs in any process (per database state), and no thread in the subtree holds a start obligation under decision 6. Keeping the process alive while local executions run prevents cancelling a parent turn woke outside the subtree; checking the database waits for children running in other processes; scoping to the addressed subtree keeps `spindle send <child>` from waiting on unrelated siblings (operator decision 3). `spindle run` on a root waits for the whole tree.

A non-terminated descendant whose session is open with `session_due` on a human-backed side awaits a human. A live blocking wait in this process **depends on** every thread in its child's subtree. The command prompts for that answer when the only live work is waits depending on such a descendant (at any depth), and again before returning for each such descendant of a quiet tree. The addressed thread itself is skipped because its human is running the command:
- **Interactive terminal on stdin.** Prints `question: <text>`, the newest visible message of the side opposite the human, redacted with the child's current secrets. The line is left out when that message has no text. Then prints `child <reference> (<relationship>) awaits a human:` and sends the entered line in that human side's perspective (`user` for side B, `assistant` for side A).
- **Non-interactive with `--db <file>`.** Prints `child <reference> (<relationship>) awaits a human. Answer with: spindle send --db <file> <reference> -m '<answer>'` once. Keeps waiting for a second process to answer only when a live blocking wait in this process depends on that child; otherwise returns with exit status 0 (operator decision 3).
- **Non-interactive with `:memory:`.** No other process can answer. If a live wait holds the tree, aborts the tree and exits 1 with `child <reference> awaits a human, and an in-memory thread cannot be answered from another process. Run with --db <file>.`. If the tree is quiet, prints `child <reference> awaits a human. The in-memory thread ends with this command.` and returns normally.

Ctrl-C keeps its three steps from `cli/run.ts` across every live execution of the supervisor. In `spindle chat` the steps act at once even while a slow reader of standard output holds the transcript. What they print waits its turn, and one more Ctrl-C ends the chat without the stuck output. The first asks each execution to stop after its current operation and durably holds the roots of accepting runs and of children observed by live blocking waits ([server rule 23](server.md)). A held tree ignores start obligations across all processes until a human send to that tree clears the hold ([subagents rule C3](subagents.md)). Once nothing runs, the command prints `queued work remains on <n> thread(s). The tree stays held until the next send to it.` and returns. The hold commits before acknowledging the stop, and an unwritable hold is reported as not held. The second Ctrl-C aborts each execution (reaching waited-on children under decision 2). The third exits the process. `spindle chat` handles parked children the same way between its own inputs.

**Reason.** With subagents, returning when the addressed thread settles would abandon running children (losing them in `:memory:` or turning them into `execution_lost` in a file database). Because `:memory:` cannot be answered from another terminal, the command itself must prompt for parked children.

### 6. A durable wake

**Rule.** Every queue entry admitted on a thread's behalf rather than for a human sender sets `wake`: a child's first entry, a parent's message to a child, and a child's delivery or notification to a parent. ([Server rule 22](server.md) widens this to all admissions from outside the target thread's own flow.) A thread holds a **start obligation** when it is not terminated, `start_failed_at` is null, and either it has a pending entry with `wake` set or it is a child whose `initialized_at` is null (so immediate children run `after_thread_created` as Hooks requires).

Taking an entry or marking it `failed_delivery` discharges its obligation in the same transaction, so the obligation exists only while work is pending. A settlement leaving a woken entry pending does not pause for a trigger; the supervisor claims the thread again after commit. The process committing an admission or create claims the target after commit. If that process dies first, the next supervisor opening any thread of the same tree claims, on its first control poll, every thread in that tree holding a start obligation with no live holder. Each claim uses the tree's stored settings, which only an admitted human send replaces ([subagents rules C2 and C3](subagents.md)).

**Reason.** Child traffic has no waiting human sender, so without a durable obligation an idle child would never start and an idle parent would never see completions (including completions arriving just as the parent settles with `session_stop`). Binding the obligation to the queue entry ensures a taken entry never leaves a stale flag holding `spindle run` open, and an `explicit` child's close writes no entry and wakes nothing. Tree-scoped takeover keeps a CLI command from running unrelated threads in the same database.

### 7. Initialization, and a run that fails to start

**Rule.** A child's first run calls `after_thread_created`, sets `initialized_at` in a fenced transaction, and only then takes a pending entry if one exists. The hook, the write, and every entry the run takes share the run's single secret set and `state.context` ([subagents rule C6](subagents.md)). Initialization belongs to the child regardless of what claimed it: the hook and marker write are fenced on the run's own flow with its own `HookTimeout`, even inside a direct run at rest or a relayed direct run. A caller's chain, deadline, and write depth apply only after `initialized_at` commits ([subagents rule C35](subagents.md)), so caller expiry cannot fail initialization and an abort is not a start failure. Any process claiming the child runs initialization, so a child created by one process and started by another initializes once. A crash between the hook and the marker write replays the hook on the next claim (at-least-once semantics for `after_*` hooks).

**A start failure** is any failure of a run claimed for a start obligation before it takes an entry: `after_thread_created` throwing or failing to load, or setup refusing the agent. (A `before_create_message` throw keeps the last good draft per [message-invariants rule 10](message-invariants.md), so delivery hooks cannot reject an entry.) The run sets `start_failed_at`, takes no entry, settles `failed` with `fatal_error`, and queues the parent's start-failure message in the same transaction. While `start_failed_at` is set, the thread holds no start obligation and waits on it end ([subagents rule 36](subagents.md)), preventing restart loops. Under `implicit` mode, the parent hears once ([subagents rule 38](subagents.md)). The next entry admitted to the thread clears `start_failed_at` and tries again.

### Tradeoffs

- **Cascade on terminate** (decision 3), **waiting for the subtree**, and **prompting for parked children on the command's terminal** (decision 5).
- **Abort reaches only waited-on children.** Aborting every running descendant would make a parent's Ctrl-C cancel independent non-blocking children that the spec says the parent does not own.
