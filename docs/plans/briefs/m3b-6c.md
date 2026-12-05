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

**Who does what.**
- **Failing tests first:** GPT-6.2 Astra, before the build.
- **Build:** Claude Opus 5.5, until the tests pass.
- **Review:** a full behavior audit by GPT-6.2 Astra at the code-ready head, because the work changes lifetimes and disclosures across threads.

Rule 4 of `docs/plans/milestones.md` decides what blocks. This is one pull request.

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
9. **Target code's data comes from a live moment.** Each operation of target code under a crossing returns data only from a moment at which the call was live, in one process and across processes (C44, U6, review problem 6).
10. **`DeclarationsPending` applies to `queueTool` alone.** It refuses until an awaited call has derived the declarations its admission needs, and admits nothing. The other synchronous members work while declarations are pending (C41).
11. **What was confirmed stays.** C38's own-commit receipt, T1, T3, T4, T5, T8, and the three regression controls hold. Every test in `test/execution/relayed-*.test.ts` passes unchanged, unless this brief names it.

## Tests (Astra, written first)

Each test fails on `main` for the right reason. A refusal pairs with a success on the same fixture. Put the tests in `test/execution/relayed-call-context.test.ts` (problems U1 to U7 and the declarations) and `test/execution/relayed-disclosures.test.ts` (one per disclosure point).

Your probes in `/Users/zachary/Development/worktrees/spindle-runtime/t3-346c3fe6-cd3c49e8ec1d6a43/packages/runtime/test/execution/pr79-round2.test.ts` are the starting point, and your report beside them, `docs/plans/trail/reviews/pr-79-45746682.md`, gives each scenario. When the build renames or replaces a store method that a probe wraps, the builder moves the wrap to the new method and keeps the scenario, and says so in the pull request.

**The final recheck.**
- **U1, insert and update, restated.** Hold a read of the runtime between the gate and the first hook's entry, such as the read of the target's row. While it is held, a separate state of the target classifies the marker. The insert's hook is entered once, does not see the marker, and the call resolves. The update's hook is not entered, and the call rejects with `SecretInValue`. Restated because the probe pauses inside the read it expects to be discarded. A build that reads once, at the entry, would fail it for a wait the runtime never makes. The restated probe still fails on `main`, where the pre-hook read decides the draft.
- **The handoff case (Codex).** A relayed `invokeTool` names an agent tool on the child. Hold the handoff's read of its target's sides or of the configuration. While it is held, a separate state of the source classifies a value in the arguments. A spy on the target's `requiredSchema` records nothing. The call rejects with `SecretInArguments`. `threads.arguments` and `agent_id` are unchanged, and the run settles `idle` with `direct_tool`.
- **U2.** The overlapping-calls probe, as written.
- **U3.** The retained-handle and fresh-handle probe after a handoff on the source, as written.
- **U4.** The probe of a disclosure read held past the deadline, as written: the state is `idle`, a retry is `done`, and `calls` is 2. Add the same hold at the disclosure before validation and the one before `execute`.
- **U5.** The probe of a setup timeout after the caller expired, as written, gives `HandleExpired`. Add an expired caller for a refusal outside `uses` and for the abort and terminate rows of rule C31's table. Each rejects with `HandleExpired`.
- **U6.** Both probes, the second store and the second process, as written. Add a direct run's tool whose next `getValue` after another process took over the caller's flow rejects with `HandleExpired`.
- **U7.** The occupied-destination probe, as written: after the receiver's termination, the call returns the same success and drop note, and no copy exists.

**Declarations and the deadline.**
- **`DeclarationsPending`.** Under pending declarations, `queueTool` throws and admits nothing, and `emit`, the three name lists, and `agentId` work. After one awaited member on the same handle, `queueTool` admits. This inverts five assertions of the T5 probe in the review checkout, which is not checked in. `relayed-carryover.test.ts` keeps its `queueTool` assertion.
- **A memo cannot stand in for another agent.** Two handles on one target, whose agents are derived in opposite order with one derivation held, each refuse a value that only their own identified agent declares.
- **A message write ends at its deadline.** A held read before the first hook, past the caller's deadline, rejects with `HandleExpired` at the deadline without waiting for the read. With the own commit done and an `after_*` hook running past the deadline, the call resolves with the stored row.
- **A Zod default factory in setup.** A sibling tool's default factory busy-waits past the caller's deadline. The call ends with the timeout result once the factory returns. The claim is released, and a retry runs.

**One test per disclosure point.** Each holds a read of the runtime before the point, and a separate state classifies a value of the payload on a thread of the crossing while it is held. The point refuses or redacts, and nothing unchecked is handed over or stored.
- The entry of a second `before_create_message` hook, after a value is classified while the first hook runs.
- `after_create_message` receives the stored message redacted with the set at its entry, and the call resolves.
- `after_update_message`, with the id classified after the commit: the hook is skipped, and the call resolves with the stored row.
- The tool's argument schema, and its `execute`.
- A handoff target's `requiredSchema`, which is the Codex case above. Name the existing test of the handoff's commit of `threads.arguments`.
- `subagent_create` through a child handle: the child's `requiredSchema`. With no schema, the create's commit. And `subagent_message`'s admission.
- The receipt, by U5 and the existing T8 tests.
- The error a member rejects with: name the existing R5 test.
- The own commit of each data write and admission: name M3b-6a's existing tests.

**Bring in the regression controls.** The forced-recovery control and the middle-link control live in `pr79-review.test.ts` in the review checkout. Check them in, unless a test on `main` already covers the same scenario. Then name that test in the pull request.

## Decisions (two-way doors)

| # | Choice | Why | Undo cost | What would change it |
|---|---|---|---|---|
| D1 | One context per call. `Authority` keeps only facts no call changes (C39) | U2 came from a shared mutable classification, and the next shared fact would repeat it | Medium. Shared state could come back, but every check would need its site again | A benchmark shows the gate's per-call read of every thread's agent costs more than the thread-length guard tolerates |
| D2 | A call's declarations are fixed at its gate, and values at each disclosure (C41) | The call runs the identified agent's hooks and tool (C32), and a derivation that can wait does not belong inside a disclosure's transaction | Low. Widening at each disclosure only adds names | A probe shows a source secret crossing because a thread of the crossing handed off in the middle of a call |
| D3 | `DeclarationsPending` survives, narrowed to synchronous members that disclose crossed data, which today is only `queueTool` (C41) | `queueTool` cannot wait, and falling back to an old agent leaks. The five other members read no declarations, so refusing them is a divergence with no purpose | Low. Widening the refusal again is one line | The lead reads T5 as covering every synchronous member |
| D4 | The deadline bounds the call as one span, and message writes are included (C42) | Bounding each wait was the pattern U4 came from. A span covers waits not written yet | Low | A wait inside the span must outlive the deadline. Then it moves out of the span, as initialization did |
| D5 | One receipt, on the caller's side, for every result of `invokeTool`. Publication of files stays in the run (C43) | U5 was a path of the run that skipped the run's fence. The caller's side has one exit | Low | None expected |
| D6 | The origin of a call is passed explicitly from the gate, not read from a reference scoped to the fiber | Explicit data is type-checked, and nothing can fall back to a handle-wide value | Low | The edit exceeds one line per member in `thread-state.ts`. Then use a scoped reference whose absence is a defect, never a fallback |
| D7 | Every hook's entry discloses, not only the first (C40) | One site in `invoke` covers every hook, and the guard already reads the store there, so it costs no new read | Low | A project's second hook needs a value the first hook added that a thread of the crossing classifies. Redaction at commit would hide it anyway (S5) |
| D8 | Target code under a crossing's chain reads liveness from the store before each operation (C44) | Memory cannot learn what another process committed | Low. Falling back to the poll is one line | The benchmark below shows the read dominates a hook's operations |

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

1. **The cost of liveness across processes (D8).** The context does not cache a fact another process can change. It is sound across processes only because it reads the store at each gate, disclosure, commit, and receipt, and at each operation of target code. That last read is new. It adds one indexed read of each thread of the chain to every state operation of a hook or a tool that a crossing runs. The other choice is the 250 ms poll, which lets a hook read its target's data for up to one poll after another process terminated it. That read is the target's own data shown to the target's own code. **Recommendation:** pay the read, and report it with the third benchmark.
2. **Synchronous members under contention.** A property, or a synchronous member, cannot wait. While another transaction in the process holds the connection, it checks only memory (rule C14). So `terminated`, `agentId`, and `arguments` on target code's state can show stale values after a remote termination, until that code's next awaited operation. No crossed data can leak that way, because a disclosure is a transaction. **Recommendation:** accept and keep it documented in rule C44. Closing it needs a synchronous read that never waits, which SQLite under one connection cannot give.
3. **Prompt tools through a crossing.** A direct invocation has no stored caller, so a prompt tool cannot run through a crossing today (`DIVERGENCES.md`, "Prompt tools"). When the follow-up gives it a caller, the prompt's first request becomes a disclosure point inside `assemble.ts`, and the hotspot rule would need one line there. **Recommendation:** nothing now. Record it on the follow-up that adds the caller.

## Answered by the lead on 2026-12-05

1. **Liveness across processes (D8): pay the read.** Correctness across processes comes before cost, and the rule for perf gates guards only against cost that grows with a thread's length. One indexed read per chain thread grows with the chain, not with the thread. The third benchmark reports it. It is reversible: a poll can replace the read later.
2. **Synchronous members under contention: accepted, documented in C44.** No crossed data can leak, because every disclosure is a transaction.
3. **Prompt tools through a crossing: nothing now.** The follow-up that gives a direct invocation a stored caller owns the disclosure point in `assemble.ts`.

## Risks

- **The inventory can miss a point.** The definition of rule C40 is the authority, but the code has no single entry for user code: hooks, tool schemas, a handoff's schema, and a lifecycle call's schema each enter differently. A point that the list misses keeps U1's shape. The audit should search for every place that crossed data reaches user code, storage, or the caller, rather than read only the sites listed here.
- **Declarations fixed at the gate keep one check-then-use.** D2 is deliberate, but it is the same shape as U1, applied to agents instead of values. If the lead wants none, take D2's other choice.
- **The memo is new shared state.** It is keyed by every input of the derivation, so a stale entry can serve only its own agent. A key that misses an input, such as the handoff entry's env, would reintroduce U2 in a new form. Test it as listed.
- **The span changes when message writes fail.** They now reject at the deadline instead of at the next fence. A caller that awaited past its own deadline sees the rejection sooner. Existing tests that assert the old timing may need their assertion moved, and the pull request should name each one.
