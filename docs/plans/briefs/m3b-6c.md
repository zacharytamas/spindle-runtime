# M3b-6c · One context per relayed call

**Base.** `main` at `37d1300f`, where #79 (M3b-6b) merged, plus the design commits of `docs/m3b-6c-design`.

**Spec.** The spec text is in `~/Development/github.com/standardagents/spec/content/0.2.0`. Read these parts:
- Threads sections 1.2, 2, 3, 9, and 11.3;
- Subagents sections 6 and 7;
- Hooks section 1.1;
- Tools section 2.1;
- Runtime sections 7.1, 10, and 11.

Read them with `ThreadState` in `@standardagents/spec` 0.45.13.

**Rules this work builds.** Section 6a of `docs/design/subagents.md`, as revised on 2026-12-05 after the design review of `e7e03c99`: rule C36 as narrowed, rules C39 to C44, "The call context", and the lines of C9, C14, C23, C24, C26, C32, C37, and C38 that now point to them. It keeps everything the final recheck of `45746682` confirmed: C38's own-commit receipt, T1, T3, T4, T5, and T8, and three regression controls. Those controls are a source abort around the member's own commit, a forced recovery of the caller that clears a wait the target owns, and an abort of the middle of three links.

**Scope.**
- U1 to U7 of `docs/plans/briefs/m3b-6.md`, "After fix round 2", and the Codex thread on #79 that found U1 in a handoff, as the table at the end maps them;
- the ten problems of the design review of `e7e03c99`, as the same table maps them;
- follow-up items 8, 9, and 10 of `docs/plans/milestones.md`.

Nothing else from the follow-up list.

**Who does what.**
- **Failing tests first:** GPT-6.2 Astra, before the build.
- **Build:** Claude Opus 5.5, until the tests pass.
- **Review:** a full behavior audit by GPT-6.2 Astra at the code-ready head, because the work changes lifetimes, and what is stored and returned, across threads. The audit applies the principle of rule C36.

Rule 4 of `docs/plans/milestones.md` decides what blocks. This is one pull request.

## The operator's decision on 2026-12-05: a narrower secret guarantee

Rule C36 promised that no value classified secret on any thread of the crossing reaches target code at any disclosure, including a value classified partway through a call. The operator narrowed it.

**What the spec asks.** Threads section 2.3, on `envType`: "Values marked `secret` should be redacted from tool output and logs; values marked `text` may be displayed." It asks nothing about code that runs in the process.

**Why.**
- Code on one thread can already read the other thread's env in plain text through a relayed handle (rule C18).
- `CLAUDE.md` and rule 4 treat in-process code as trusted. It may have bugs, but it is not an attacker.
- Chasing values classified partway through a call into every entry of target code gave blocking counts of 10, 9, and 7 on #79, and 10 in the design review of this brief.

**The new guarantee.**
1. **Storage, logs, and returns are guaranteed.** A secret is never stored, logged, or returned to a caller unredacted. Each happens in one transaction, a commit or the receipt of rule C43. That transaction reads the full set inside itself. Where it needs an agent's declarations, it reads that agent inside itself too, for example a handoff's commit under its recipient. The refusals of identifiers and data writes stay (rules C17 and C22, `SecretInValue`).
2. **Target code during a call is best effort.** Hooks, schemas, `execute`, `requiredSchema`, and a child's `requiredSchema` receive crossed data as the call's check projected it once, with the set and declarations of the call's gate, and what the call has learned since. Nothing reads the set again for each hook. Nothing is promised about a value classified by someone else after the check.
3. **The principle for reviews.** In-process code seeing a value is not a leak. Storing, logging, or returning it unredacted is.

**What it changes here.** The per-entry disclosures of the first draft go. The checks at commits, the receipt, logs, and errors stay, and a commit and the receipt now read the agents current in their own transaction. Every correctness problem of the review is fixed in full: lost results, expired callers, work past the deadline, termination, snapshots, and the receipt's authority.

## Why one structure

The fix rounds of #79 found 10, then 9, then 7 blocking problems. Each round fixed the sites a review found, and the next review found the same rule missing at the next site. The open problems, with the design review's, are cases of five ideas, which the code applied one site at a time:

| Idea | Problems | Rule |
|---|---|---|
| A value is checked at one point and stored or returned at a later one | The handoff case, review problems 1 to 5 and 9 | C36, C40, and C41 |
| Declarations belong to a call | U2 and U3 | C39 and C41 |
| The deadline covers every wait the runtime owns | U4, review problem 7 | C42 |
| Every outcome passes one fence | U5 and U7, review problem 8 | C43 |
| Target code reads liveness with its data | U6, review problems 6 and 10 | C38 and C44 |

The root they share is that the facts that change during a call lived on `Authority`, which every call through a handle shares. This work gives each call one context, and every check of the call reads it.

## Rules every agent follows

These are the rules of `docs/plans/briefs/m3b-3.md`, "Rules every agent follows", word for word: clean room and no Grok, Effect v4, the platform folder, imports, the trust boundary, hotspots, structure, light checks, no process left behind, and commits. Rules specific to this work:
- **Do not stage** `pnpm-lock.yaml`, `pnpm-workspace.yaml`, or anything under `.claude/`. In a worktree with a local lockfile edit, call the tool directly instead of through `pnpm`.
- **Hotspots.** `execution/thread-state.ts` gets at most one changed line per site, a call into the new module. `execution/assemble.ts` gets no edit.
- **Delete before you add.** Each check that the section "Checks this deletes" names goes in this pull request. A new check at a site that already has one replaces it. The audit reads the diff for a check that the context made redundant and that is still there.
- **Trust boundary.** A getter, a proxy, or a prototype trick in a payload is not a finding. Neither is target code seeing a classified value partway through a call (rule C36). A finding is a value that is stored, logged, or returned unredacted.
- **The definitions decide.** Rule C40 defines where crossed data is stored, logged, or returned, and the list below is the inventory at `37d1300f`. A point that the list misses is still a point, and gets a test.

## Files

**Create** `src/execution/call-context.ts`. It holds:
- `CallContext`, made by a member's gate (rule C39);
- the call's declarations, from the memo keyed by the registry, the identity, and the configuration (rule C41). `classify` moves here from `authority.ts`;
- `check`, the call's check: one transaction, before any authored code, that checks liveness and the facts of the own commit, refuses a classified identifier, and projects the payload (rules C38 and C40);
- the full set of a commit: inside the commit's transaction it reads every thread's identity and adds its declarations, and the dispatched tool's and a handoff recipient's. A miss in the memo ends the transaction with no effect, and the call derives and runs it again (rule C41);
- the deadline span, owned by the producer (rule C42);
- `receive`, the receipt of `invokeTool`, which takes every exit of the member, fulfilled or rejected (rule C43);
- the liveness check for target code's state, after or with each read (rule C44);
- `DeclarationsPending`, moved from `authority.ts` (rule C41).

**Edit**, each for the one reason given:
- `execution/authority.ts`: delete `#names`, `#classified`, `#identified`, `follow`, `current`, `identified`, and `fullSet`. The names each link carries stay on the chain (S7). `originOf` builds the origin of one call from its context.
- `execution/relayed-gate.ts`: only `queueTool`, the one synchronous member that stores crossed data, reads declarations. `told` reads the call.
- `execution/relayed-code.ts`: the `precheck` becomes the call's check, and runs before `atRest` prepares the target's sides (review problem 10). `crossingCall` checks once, before the claim, with the full set. `relayedInvoke` ends in `receive`. The pending label names the member and the target thread, not the tool name (review problem 9).
- `execution/ThreadSupervisor.ts`: the direct call's pending registration carries the same fixed label (review problem 9).
- `execution/relayed-writes.ts`: the origin comes from the call.
- `execution/abort-link.ts`: `targetGuard.enter` keeps its liveness check (S2) and stops reading the set. The guard's link, the notice of T1, and the poll of T2 stay. `untilChainAbort` ends the work at the span's deadline.
- `execution/direct.ts`: the span replaces the bound on setup, and the producer's fiber owns it. Correct the comment that says setup runs no user code (follow-up item 9).
- `execution/tools.ts`: delete the disclosures at the entry of `executeTool`, before validation, and before `execute`.
- `execution/handoff.ts`: the commit of `threads.arguments` classifies with the recipient's declarations, read in its transaction. The call into `validatedArguments` runs as a registered callback (rule C42).
- `execution/subagents.ts`: the create's and the message's transactions read the full set with the call's identities. The child's schema runs as a registered callback (rule C42).
- `execution/crossing-files.ts`: `returnedFiles` decides by reads which items can be copied before it requires a writable receiver (U7). `crossedResult` keeps its redaction (review problem 5).
- `store/RunStore.ts`: `readGate` also returns the identity, agent and handoff entry, of every thread of the crossing. `returnResult` keeps its fence (S1) and its redaction of the text.
- `execution/thread-state.ts`, one line: each operation of the bridge reads liveness from `call-context.ts` after its read, for a relayed handle and for any state whose chain holds a link the store checks. One line per member, if decision D6 passes the origin explicitly.
- `execution/thread-files.ts`: one line per member, as for `thread-state.ts`, and one for each step of a stream.
- `scripts/store-probe.ts`: the benchmarks under "Verify".

`execution/messages.ts` should need no edit. A write's acknowledgement is already the row its own commit stored (rule C38). A test pins it.

**Docs.**
- `packages/conformance/DIVERGENCES.md`: add "A synchronous member of a handle on another thread can throw DeclarationsPending" from section 6a, with the tests named.
- `docs/plans/milestones.md`: remove follow-up items 8, 9, and 10, and mark M3b-6c merged.

There is no ledger change.

## Shared state you may change

- `Authority` loses every mutable field. `CallContext` is new.
- The `WriteOrigin` of a relayed write is built for one call. Its `fullSet` starts from that call's declarations and reads the current identities in the commit's transaction.
- `ToolContext.disclose`, which goes.
- `DirectCrossing`.
- The result of `RunStore.readGate`.
- The text of a relayed call's pending label.

Nothing else changes. There is no migration, no new table, no new column, and no change to a local rule. Two timings change, on purpose:
- A relayed message write ends at its deadline instead of at its next fence (rule C42).
- Each operation of target code under a crossing's chain reads liveness from the store before it returns a value (rule C44).

## Checks this deletes

| Check | Where | Why it goes |
|---|---|---|
| `follow`, and the shared `#classified`, `#identified`, and `#names` it rewrote | `authority.ts` | Each call fixes its own declarations at its gate, and each commit reads the current identities (C41). This was the root of U2 |
| `current`, checked by every synchronous member | `authority.ts`, `relayed-gate.ts` | Only `queueTool`'s admission stores crossed data, so only it reads declarations (C41) |
| The read of the set in `targetGuard.enter`, whose result is discarded | `abort-link.ts` | Target code is best effort (C36). Its liveness check stays (S2) |
| The disclosure at the entry of `executeTool`, and the ones before validation and before `execute` | `tools.ts` | Target code is best effort. The call's check before the claim covers it once, and the commits check what they store (C40) |
| `disclosure()` and its boolean `disclose` | `relayed-code.ts` | Replaced by the call's check |
| The bound on setup and its `PreparationTimedOut` catch | `direct.ts` | The span bounds the whole call (C42) |
| The separate full-set read in `relayedInvoke` | `relayed-code.ts` | The receipt redacts last, with the caller's chain, in one transaction (C43) |

These checks stay:
- the in-memory chain check at the call (C14);
- the `precheck` before the hooks, which becomes the call's check: it refuses before any authored code, whether or not there are hooks, and projects the draft or patch once (C38 and C40, review problem 10);
- the explicit check of an update's id, inside the call's check (C36);
- the check of the arguments before a claim, which now reads the full set (C40);
- every check at commit in the stores, which now also read the current identities (C41);
- `told` (R5), the error side of what the caller is told;
- the guard's link, and the notice and the poll of T1 and T2, which make a waiting member settle sooner;
- `returnResult`'s fence on the producer's flow and the chain (S1), and the redaction of the result in the run, in `crossedResult` and `returnResult` (review problem 5);
- the sanitizing of a copy's display fields, media type, and metadata in the copy's transaction;
- `preparing` in `executeTool` and `invokeTool`, because local calls with an inherited deadline use it. Inside a crossing's span it is redundant and harmless.

## Invariants (each needs a test)

1. **A call's declarations are its own.** No other call can replace them, and no call falls back to an identity it did not read (C41, U2).
2. **Stored, logged, and returned is checked where it happens.** Every commit of crossed data and the receipt read the full set inside their own transaction, with the current identity of every thread of the crossing and the declarations of every definition the call dispatched. A value classified on any thread of the crossing before that transaction is not stored or returned. Operator output carries no crossed data that a transaction did not project (C36, C40, C41, U3, the handoff case, review problems 1 to 3 and 9).
3. **Target code is checked once, before any authored code.** A refusal that the own commit would make on stored facts comes before any hook and before the target's sides are prepared, whether or not the target has hooks (C38, C40, review problem 10).
4. **A write's acknowledgement is what its commit stored** (C38, review problem 4).
5. **The deadline bounds the call as one span, from invocation.** The producer observes it. An expiry with no user callback outstanding ends the call at once and releases a direct run's claim, whatever read is suspended. A callback holds the claim until it settles or its own limit ends it. An atomic step already entered finishes. Only an initialization that runs pauses the span. A Zod default factory holds nothing after it returns (C42, U4, review problem 7).
6. **One receipt for every outcome.** Every outcome of a relayed `invokeTool`, fulfilled or rejected, reaches the caller only through the receipt. The receipt checks the caller's chain alone, keeps a fulfilled result fulfilled and a rejection rejected, and rejects with `HandleExpired` when a link has ended (C43, U5, review problem 8).
7. **Publication then receipt.** The publication redacts with its full set, and the receipt redacts again with its own. A committed publication stands, and nothing copies its files twice (C43, review problem 5).
8. **A writable receiver only for a copy.** A publication that copies nothing keeps the tool's status and its drop note, whatever the receiver's state (C43, U7).
9. **Target code's data comes from a live moment.** Each awaited operation of target code whose chain has a link the store checks returns data only from a moment at which the call was live, in one process and across processes. The four reads only of B3 below are the exception (C44, U6, review problem 6).
10. **Among synchronous members, `DeclarationsPending` applies to `queueTool` alone.** It refuses until an awaited call has derived the declarations its admission needs, and admits nothing. The other synchronous members work while declarations are pending. An awaited member raises it only after its transaction misses the memo on all three retries, under sustained identity churn, and that refusal is final. A relayed `invokeTool` whose publication or fulfilled receipt misses every time rejects with it after its tool ran once, and its run settles `idle`. That refusal's message says the tool already ran and that calling again runs it again, so it never invites a retry (final recheck blocker 1, C41).
11. **What was confirmed stays.** C38's own-commit receipt, T1, T3, T4, T5, T8, and the three regression controls hold. Every test in `test/execution/relayed-*.test.ts` passes unchanged, unless this brief names it. This brief names one: `relayed-direct.test.ts` > "C36: a newly classified argument is refused at ${boundary}" (both boundaries). It asserts that a classification made after the gate keeps a value from target code, which the narrowed C36 makes best effort. The build may delete it, or keep it if it still passes. It must not add a check only to keep it passing.

## Tests (Astra, written first)

Each new test fails on `main` for the right reason. A test that already passes on `main` is a control: say so in its title and keep it. A refusal pairs with a success on the same fixture. Put the tests in `test/execution/relayed-call-context.test.ts` (the U items, the review's problems, and the declarations) and `test/execution/relayed-guarantees.test.ts` (one per point where crossed data is stored, logged, or returned).

Your probes in `/Users/zachary/Development/worktrees/spindle-runtime/t3-346c3fe6-cd3c49e8ec1d6a43/packages/runtime/test/execution/pr79-round2.test.ts` are the starting point, and your report beside them, `docs/plans/trail/reviews/pr-79-45746682.md`, gives each scenario. When the build renames or replaces a store method that a probe wraps, the builder moves the wrap to the new method and keeps the scenario, and says so in the pull request.

No test asserts what target code received partway through a call. Under rule C36 that is best effort. Each test asserts what is stored, logged, or returned, a promise's outcome, a claim, or a settlement.

**The final recheck.**
- **U1 is dropped.** It concerned only what the first hook received. Its storage half is a control: a separate state classifies an update's id while the first hook runs, and the update's commit refuses it with `SecretInValue` and leaves the row unchanged.
- **The handoff case (Codex), for storage.** A relayed `invokeTool` names an agent tool on the child. Hold the handoff's read of its target's sides or of the configuration. While it is held, a separate state of the source classifies a value in the arguments. The call rejects with `SecretInArguments`, `threads.arguments` and `agent_id` are unchanged, and the run settles `idle` with `direct_tool`. Do not assert what the target's `requiredSchema` received. Two more cases on the same fixture:
  - the value is a `text` row of the target under a name that only the recipient agent declares secret. The commit refuses it (review problem 2);
  - the recipient's `requiredSchema` transforms the arguments and drops the classified field. The commit still refuses, because it stores the original arguments (review problem 3).

  The first case may already pass on `main`. Then it is a control, and the recipient case is the one that fails. Name the existing test of the handoff's commit of `threads.arguments`.
- **U2.** The overlapping-calls probe. Assert the newer call's refusal at its commit, not the content of a set. Run it on two handles and on one handle.
- **U3.** The retained-handle and fresh-handle probe after a handoff on the source, as written. Add two cases (review problem 1):
  - the source hands off after the call's gate and before its commit. The commit refuses a value that only the source's new agent declares;
  - the source's agent is the same under two handoff entries that declare different names. The commit classifies with the entry it reads.
- **U4.** Hold a read of the runtime past the caller's deadline in three places: before the claim, while the call derives declarations; in setup after initialization; and between setup and the tool's entry. In each, before the read is released, the target is `idle` and a retry runs to `done`. After the release, the held work enters no tool and writes nothing, and `calls` is 2. The probe as written wraps the first `fullSet` call, which this build deletes. Move the wrap to the new read.
- **U5 and review problem 8.** Cross an expired and a live caller with each outcome: a success, a tool error result, invalid input, a refusal outside `uses`, a fatal setup error, a timeout, a producer abort, a termination, and another process's takeover of the producer. An expired caller always gets `HandleExpired`. A live caller gets the outcome a local call gets: a fulfilled result stays fulfilled, and a rejection stays a rejection. Each producer settles as rule C31's table says. A success whose producer flow settlement cleared still resolves. The U5 probe, a setup timeout after the caller expired, is one cell.
- **U6 and review problem 6.** Both probes, the second store and the second process, as written. Add:
  - a hook passes a successful operation, a peer terminates the target, and a new handle inserts a message. The hook's next `getMessages` rejects with `HandleExpired` and does not return the message;
  - a file stream's next chunk after the target's termination rejects with `HandleExpired`;
  - a direct run's tool whose next `getValue` after another process took over the caller's flow rejects with `HandleExpired`.
- **U7.** The occupied-destination probe, as written: after the receiver's termination, the call returns the same success and drop note, and no copy exists. Also read the receiver's directory and copies between the publication and the receipt. Nothing was created.

**The deadline (review problem 7).**
- An already initialized target: a held wait before the claim counts against the deadline.
- An initialization that runs past the deadline completes, `initialized_at` is set, the call then rejects with `HandleExpired`, and the claim is released.
- An asynchronous tool that never settles: the claim is released when the tool's own limit ends it.
- An abort while the tool is still within its limit settles as ownership decision 5 says. Name the existing test if one covers it.
- A message write whose own commit has begun when the deadline passes resolves with the stored row.
- A held read before the first hook of a message write, past the caller's deadline, rejects with `HandleExpired` at the deadline without waiting for the read. With the own commit done and an `after_*` hook running past the deadline, the call resolves with the stored row.
- A Zod default factory in setup busy-waits past the caller's deadline. After it returns, no more user code runs, the claim is released, and a retry runs. Use a clock that advances during synchronous code. `TestClock` cannot.

**The receipt and the publication (review problem 5).**
- A value classified at the publication, then rotated away from its only row before the receipt, stays redacted in the result.
- A caller that expires after a publication committed: the copy exists once, and nothing copies it again.

**Message writes.**
- **Refused before setup code (review problem 10).** An update whose target is already terminated, or whose id is already classified: no hook enters, and a sibling tool's Zod default factory never runs. The same with a target that has no message hooks.
- **The acknowledgement (review problem 4).** An `after_*` hook changes its argument and classifies a value of the stored row. The insert and the update each resolve with the row their own commit stored. This is likely a control.

**Declarations.**
- **`DeclarationsPending`.** Under pending declarations, `queueTool` throws and admits nothing, and `emit`, `runCode`, the three name lists, and `agentId` work. After one awaited member on the same handle, `queueTool` admits. This inverts five assertions of the T5 probe in the review checkout, which is not checked in. `relayed-carryover.test.ts` keeps its `queueTool` assertion.
- **A memo cannot stand in for another identity.** Two handles on one target, whose agents are derived in opposite order with one derivation held, each refuse at commit a value that only their own identified agent declares. Two registries in one process with an agent of the same name each classify with their own.
- **A tool's own declaration (review problem 2).** A function tool invoked by name declares a secret variable that neither side lists. After the tool starts, a separate state writes a `text` row under that name. The tool returns the value in its text. The receipt redacts it.

**One test per guaranteed point.** Each holds a read of the runtime before the point, and a separate state classifies a value of the payload on a thread of the crossing while it is held. The point refuses or redacts, and nothing unchecked is stored, logged, or returned.
- The own commit of a message insert, with a field a `before_*` hook added (S5) and an id a hook chose (T4). Name the existing tests.
- A handoff's commit of `threads.arguments`: the Codex case above.
- `subagent_create` through a child handle: `creation_arguments`, the first entry, and the title hold the value redacted. Include a value that only the schema's output holds, a default equal to a classified value. Include a create with no schema, and a create-as-continuation, whose message is redacted.
- `subagent_message`'s admission.
- The receipt: the U5 matrix, the publication cases, and the T8 tests.
- The error a member rejects with: name the existing R5 test.
- **Logs (review problem 9).** A caller's flow finishes while a relayed `invokeTool` is pending whose tool name a thread of the crossing classifies. `onHold` and `onWaiting` receive the fixed label, with the target thread and no tool name.
- The own commit of each data write and admission: name M3b-6a's existing tests.

**Bring in the regression controls.** The forced-recovery control and the middle-link control live in `pr79-review.test.ts` in the review checkout. Check them in, unless a test on `main` already covers the same scenario. Then name that test in the pull request.

## Decisions (two-way doors)

| # | Choice | Why | Undo cost | What would change it |
|---|---|---|---|---|
| D1 | One context per call. `Authority` keeps only facts no call changes (C39) | U2 came from a shared mutable classification, and the next shared fact would repeat it | Medium. Shared state could come back, but every check would need its site again | A benchmark shows the gate's per-call read of every thread's identity costs more than the thread-length guard tolerates |
| D2 | The call's check uses the identities its gate read. A commit and the receipt read the identities again in their own transaction, and add the dispatched tool's and a handoff recipient's declarations (C41) | Target code is best effort, but a handoff in the middle of a call must not let a commit or a return miss a name (review problems 1 and 2). A derivation that can wait stays outside the transaction, which retries on a miss | Low. A commit could go back to the gate's declarations alone | A benchmark shows the retry on a memo miss repeats under handoffs |
| D3 | `DeclarationsPending` survives, narrowed to `queueTool`, the one synchronous member that stores crossed data (C41) | `queueTool` cannot wait, and falling back to an old agent stores a secret. The five other members read no declarations, so refusing them is a divergence with no purpose | Low. Widening the refusal again is one line | The lead reads T5 as covering every synchronous member |
| D4 | The deadline bounds the call as one span from invocation. The producer observes it, an atomic step finishes, and only an initialization that runs pauses it (C42) | Bounding each wait was the pattern U4 came from. A timeout the caller wraps around its wait leaves the producer running (review problem 7) | Low | A wait inside the span must outlive the deadline. Then it moves out of the span, as initialization did |
| D5 | One receipt, on the caller's side, for every outcome of `invokeTool`, fulfilled or rejected. It checks only the caller's chain. The publication stays in the run, with the producer's fence and its own redaction (C43) | U5 was a path of the run that skipped the run's fence. The producing flow is gone at the receipt (review problem 8). Dropping the publication's redaction would return a value rotated away before the receipt (review problem 5) | Low | None expected |
| D6 | The origin of a call is passed explicitly from the gate, not read from a reference scoped to the fiber | Explicit data is type-checked, and nothing can fall back to a handle-wide value | Low | The edit exceeds one line per member in `thread-state.ts`. Then use a scoped reference whose absence is a defect, never a fallback |
| D7 | Target code is checked once, by the call's check, before any authored code (C36, C40) | The operator's decision of 2026-12-05. The spec asks only for redaction from tool output and logs, code can already read another thread's env (C18), and target code is trusted | Medium. Checking each entry again is the first draft of this brief | The operator widens the guarantee again |
| D8 | Each operation of target code under a crossing's chain reads liveness from the store, with its read or after it (C44) | Memory cannot learn what another process committed, and a check before the read can be passed by a termination between them (review problem 6). Liveness never returns, so a check after the read is enough | Low. Falling back to the poll is one line | The benchmark below shows the read dominates a hook's operations |
| D9 | A write's acknowledgement is the row its own commit stored (C38) | Every field the write set was checked in that transaction, and the rest is the target's data, which a read returns too. It needs no divergence from `Promise<Message>` (review problem 4) | Low | A reading of the spec or the package that requires the acknowledgement to be projected again |
| D10 | A relayed call's pending label carries no crossed name (C40) | `onHold` and `onWaiting` are operator output, and the printing set cannot know every thread's classification (review problem 9) | Low | An operator needs the tool name in a hold notice. Then project it in a transaction |

## Verify

- **Unit.** Run the two new files and `test/execution/relayed-*.test.ts` on Node and on Bun.
- **Full.** Run `pnpm check`, `bun --bun run check`, and `pnpm fallow` once, before the push.
- **Probe.** Run `node packages/runtime/scripts/crossings.ts` at the head, and put the counts in the pull request.
- **Perf.** Only the thread-length guard gates. Report the step medians at seeds 0 and 5000 against trunk. Report, on Node and on Bun, the three benchmarks that M3b-6 owed and this work adds:
  - a relayed `writeFile` of 16 MiB with 50 secrets in the set (decision D12 of M3b-6);
  - a relayed `setValue` through a chain of three links with 50 classified rows on each thread;
  - a target hook that calls `getValue` 100 times under a chain of three links (decision D8).

  Each cost grows with the chain, the set, or the payload, not with the thread's length. Add them to `scripts/store-probe.ts`.

## The M3b close items it takes

From the follow-up list in `docs/plans/milestones.md`:
- **Item 8.** `DeclarationsPending` is in section 6a (rule C41), and the build adds its entry to `DIVERGENCES.md`.
- **Item 9.** The comment in `execution/direct.ts` says that a Zod default factory runs in setup, inside the span (rule C42).
- **Item 10.** The 16 MiB `writeFile` and three-link `setValue` benchmarks run under "Verify".

Remove the three items from the list when the pull request merges.

## Open questions for the lead

1. **The cost of liveness across processes (D8).** The context does not cache a fact another process can change. It is sound across processes only because it reads the store at each gate, check, commit, and receipt, and at each operation of target code. That last read is new. It adds one indexed read of each thread of the chain to every state operation of a hook or a tool that a crossing runs. The other choice is the 250 ms poll, which lets a hook read its target's data for up to one poll after another process terminated it. That read is the target's own data shown to the target's own code. **Recommendation:** pay the read, and report it with the third benchmark.
2. **Synchronous members under contention.** A property, or a synchronous member, cannot wait. While another transaction in the process holds the connection, it checks only memory (rule C14). So `terminated`, `agentId`, and `arguments` on target code's state can show stale values after a remote termination, until that code's next awaited operation. No crossed data can be stored, logged, or returned that way, because each of those is a transaction. **Recommendation:** accept and keep it documented in rule C44. Closing it needs a synchronous read that never waits, which SQLite under one connection cannot give.
3. **Prompt tools through a crossing.** A direct invocation has no stored caller, so a prompt tool cannot run through a crossing today (`DIVERGENCES.md`, "Prompt tools"). When the follow-up gives it a caller, its stored request becomes a point of rule C40 inside `assemble.ts`, and the hotspot rule would need one line there. **Recommendation:** nothing now. Record it on the follow-up that adds the caller.

## Answered by the lead on 2026-12-05

1. **Liveness across processes (D8): pay the read.** Correctness across processes comes before cost, and the rule for perf gates guards only against cost that grows with a thread's length. One indexed read per chain thread grows with the chain, not with the thread. The third benchmark reports it. It is reversible: a poll can replace the read later.
2. **Synchronous members under contention: accepted, documented in C44.** No crossed data can be stored, logged, or returned that way, because each of those is a transaction.
3. **Prompt tools through a crossing: nothing now.** The follow-up that gives a direct invocation a stored caller owns the point in `assemble.ts`.

## Risks

- **The inventory can miss a point.** The definition of rule C40 is the authority. Crossed data is stored by many commits and returned by several members, and the runtime's own output has several sinks. The audit should search for every place that crossed data reaches storage, a log, an operator callback, or the caller, rather than read only the sites listed here. It should not report what target code sees (rule C36).
- **Best effort is a choice, not a gap.** A reviewer may report target code seeing a value classified after the call's check. Point to the principle of rule C36. It is a finding only if the value is then stored, logged, or returned through a transaction that did not check it.
- **The memo is new shared state.** It is keyed by the registry, the identity, and the configuration, so a stale entry can serve only what it was derived from. A key that misses an input, such as the handoff entry, would reintroduce U2 in a new form. A definition changed in place is not seen, which is the known limit of section 6a. Test the memo as listed.
- **A commit can retry.** A commit that misses the memo ends with no effect, derives, and runs again. Each retry reads the identities again, so a run of handoffs can repeat it. Only that transaction runs again, at most three times, and the deadline can end the retries sooner. Under sustained identity churn the fourth miss rejects with `DeclarationsPending`, from an awaited member too. The second benchmark should show one retry at most.
- **The span changes when message writes fail.** They now reject at the deadline instead of at the next fence. A caller that awaited past its own deadline sees the rejection sooner. Existing tests that assert the old timing may need their assertion moved, and the pull request should name each one.

## Known limits

The build audit of `076d020e` and its recheck of `30bc7152` reported these, and the lead judged them non-blocking under the decision of 2026-12-05. Apart from B5's embedder provider, nothing is stored, logged, or returned unredacted, and writes stay fenced.

- **B2. The receipt does not read the caller's durable flow.** The result is redacted at the receipt, and a displaced caller's writes are fenced. A takeover by another process between publication and receipt is the known limit of rule C43.
- **B3. Some target reads lack a durable ownership check.** The first read of `children`, retained execution history, a producer's reads when its caller was at rest, and the async child or parent lookup are reads only, and writes stay fenced. Rule C44 names them.
- **B4. The error screen and a nested lifecycle admission lose the gate's declarations.** Each sink still reads the current identities in its own transaction, so it screens with the current full set.
- **B5. The declaration memo misses a live configuration provider that an embedder supplies.** Closed by M4-1, which replaced the memo with a startup snapshot and definition facts. The memo is keyed by the provider, not by its values. When a provider that an embedder supplies changes a value in place, the memo keeps the declarations derived from the first value, and the guard of every later commit checks with them. A value known only through the new setting then passes the guard of a key-value write, which can store it. Effect's default provider snapshots the environment on its first read, so this is not a normal path. The follow-up list in `docs/plans/milestones.md` owes a memo keyed on a provider snapshot.
- **B9. Three single reads finish before the deadline is checked.** The target's recovery read and the registry lookup that selects its settings come before a direct run's claim. At the deadline the caller is told `HandleExpired`, but the run's registration holds the caller's flow until the read returns, so another direct call on that flow gets `ThreadBusy` meanwhile. An awaited member's own read after its gate, such as `getValue`, leaves its promise pending until the read returns. Each blocks only while another transaction holds the connection, and none loses data. Rule C42 names the waits the deadline does end.
- **B11. Hooks follow the agent current when they are prepared, not the gate's agent.** That matches the spec, where hooks belong to the thread's agent. Rules C32 and C41 say so.

The audit's B7 is not a limit. The runtime's warning about a hook goes through `Effect.logWarning` and holds only fixed text, such as `threw an error` for a hook that throws, with the hook's id and position. It carries no crossed data.

- **A create reads configuration inside its write transaction.** Closed by M4-1: a transaction reads the configuration snapshot alone, and the create's parent reads its agent's precomputed facts. A fresh create resolves its `scopedEnv` transfers' provider fallback (recheck finding 5), classifies its new child, and spawns the child's immediate tree inside the transaction. When a configuration provider serves one of those reads asynchronously, the read waits while the transaction holds the connection, and other threads' store work waits with it. No data is lost. It existed on `main` before this milestone. Fix round 2 moved the transfers' fallback out of the transaction, but read it before every create, even when the parent's row supplies the value, so a valid create could expire with no child (final recheck blocker 2). Fix round 3 reverted that change, on the operator's decision of 2026-12-05. The follow-up list in `docs/plans/milestones.md` owes one design that reads configuration outside every transaction.

## The design review of `e7e03c99`, and U1 to U7

GPT-6.2 Astra's review of the first draft of this brief found ten problems. Each is kept, kept in part, or dropped under the operator's decision above. A part is dropped when it concerned only target code seeing a value partway through a call.

| # | Problem | Kept or dropped | Rule, and how |
|---|---|---|---|
| 1 | A handoff after the gate changes which agent's names classify the call | Kept for storage and returns. Dropped for what hooks and the tool see | C41. A commit and the receipt read the identity, agent and handoff entry, of every thread in their own transaction and add its declarations. A miss in the memo retries outside the transaction. C32: a message write runs the hooks of the agent current when it prepares them, after its check, and a direct run's claim fixes its tool and hooks, which its setup reads under that claim (C15 and C24) |
| 2 | A tool called by name, or a handoff's recipient, declares names the gate never read | Kept for storage and returns. Dropped for the recipient's schema | C41. A commit and the receipt add the declarations of the dispatched tool and of a handoff's recipient. A handoff's commit classifies with its recipient |
| 3 | A schema's transform, a hook's draft, or a handoff's commit uses a value other than the one checked | Kept in part: each commit checks the value it stores. Dropped: transformed arguments, each hook's draft, and the order against `checkArguments` | C40. A handoff's commit checks the original arguments it stores. A create checks the schema's output and the rows it derives. A message commit checks the final draft and a hook's id (S5, T4) |
| 4 | A message write returns the stored row after its observers | Kept | C38. The acknowledgement is the row the own commit stored, decided in that transaction. Every field the write set was checked there, and the rest is the target's own data. No divergence is needed |
| 5 | Moving all redaction to the receipt returns a value rotated away after the publication | Kept for returns. The copy's sanitizing stays in its transaction | C43. The publication keeps its redaction, and the receipt redacts again. A value classified at either moment is redacted |
| 6 | A liveness check before a read lets data from after a termination through | Kept | C44. Each operation of target code reads liveness with its read or after it, including each step of a stream and retained execution state. Liveness never returns, so a later check is enough |
| 7 | The span has conflicting start and end conditions | Kept | C42. The span starts at invocation. Only an initialization that runs pauses it. The producer observes the deadline. A callback holds the claim until it settles or its own limit ends it. An atomic step finishes. The caller gets `HandleExpired`, decided from memory |
| 8 | The receipt has no authority of its own and misses rejections | Kept | C43. The publication carries the producer's fence. The receipt checks only the caller's chain and takes every exit, fulfilled or rejected, keeping which it is |
| 9 | Operator callbacks receive a crossed tool name before the receipt | Kept as logs for `onHold`, `onWaiting`, observers, and loggers. Dropped for `toolTimeout`, which gets the registry's name, definition data, in the host's trusted code | C40. The runtime's output carries crossed data only as a transaction projected it. The pending label names the member and the target thread |
| 10 | Checking at the first hook removes the refusal before setup code | Kept | C38 and C40. The call's check refuses on stored facts before any authored code, including the at-rest preparation that runs a Zod default factory, and with no hooks too. The commit's guard stays |
| U1 | The first hook receives what an earlier read allowed | Dropped. It concerned only what a hook saw | C36. The own commit still redacts every stored field and refuses a classified id (C38, C40) |
| Codex | A handoff hands its arguments to the recipient's schema after waits | Kept for storage. Dropped for the schema | C40 and C41. The handoff's commit checks the arguments it stores, with its recipient's declarations, in its own transaction |
| U2 | An older call's lookup replaces a newer call's declarations | Kept | C39 and C41. Declarations belong to the call, and a commit reads the current identities again |
| U3 | Only the target's agent contributes declarations | Kept | C41. Every thread of the crossing contributes, at the gate and in each commit and receipt |
| U4 | A read of the runtime holds the claim past the deadline | Kept | C42. One span from invocation, observed by the producer, releases a claim with no callback outstanding |
| U5 | A setup timeout returns to an expired caller | Kept | C43. Every outcome passes the receipt, which checks the caller's chain |
| U6 | A resumed hook reads state after its target's termination | Kept | C44. Liveness is read with or after each operation's data |
| U7 | A file that cannot be copied still requires a writable receiver | Kept | C43. The publication decides by reads before it requires a writable receiver |
