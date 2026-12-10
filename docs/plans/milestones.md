# Milestones

Spindle runs Standard Agents projects outside Standard Agents Hosting, on Node and on Bun, and keeps every thread durable in SQLite. Version 1 is M1 through M4, and it closed with M4 on 2026-12-08: Spindle runs as a long-lived server. M5 to M7, and the Users page, come after version 1.

This file says where the work stands, what is left, and who owes it. `docs/plans/history.md` records what each closed milestone cost and how it was first planned.

## How to read the ledger

`packages/conformance/ledger.json` decides what is done. A statement is done only when its entry is `covered` and names a passing test.

An entry's `milestone` names the milestone that owes what is left of it:

- For a `covered` entry, it is the milestone that covered it.
- For a `partial` or `planned` entry, it is the milestone that owes the rest.
- `later` waits on the Users page, which is still a Draft.
- `none` means that no milestone owes the entry. The section "Owed by no milestone" gives the reason for each.

The `partial` and `deferred` entries follow this rule since 2026-12-04. Before then, 29 of them kept the tag of the milestone that started them, while their reasons named the milestone that owed the rest.

## Where the work stands

M5 closed on 2026-12-09. The ledger has 1052 statements: 830 covered, 24 partial, 108 planned, 58 deferred, and 32 not testable. Over M5's thirteen feature pull requests covered statements went from 655 to 830: the Thread Client API over HTTP and WebSocket (server lease, owners and scoped keys, agents listing, thread creation/update/listing/read/delete, message reads/delete/send, file reads, stop, ticketed streams, durable capture, live drafts and chunks, online redaction, synchronous `emit`, and tool lifecycle events). M5 moved three partial statements to `none` because Spindle ships no composition UI (`specification:agents:33001fe2`) or Client API client (`specification:threads/execution-state:1a0354bc`, `7029c151`). `docs/plans/history.md` records what M5 cost. 2615 tests in 237 files run on Node and on Bun, and all pass.

| Milestone | State | Covered | Still owed |
|---|---|---|---|
| M1, the core loop | Closed by M1c on 2026-11-27 | 367 | none |
| M1c, close milestone 1 | Closed on 2026-11-27 | 12 | none |
| M2a, sides and turns | Closed on 2026-11-29 | 31 | none |
| M2b, tools between sides and thread values | Closed on 2026-11-29 | 36 | none |
| M3a, the thread filesystem | Closed on 2026-12-01 | 40 | none |
| M3b, subagents | Closed on 2026-12-05 | 113 | none |
| M4, a server | Closed on 2026-12-08, ending version 1 | 56 | none |
| M5, the client API | Closed on 2026-12-09 | 175 | none |
| M6, code execution | | 0 | 52 planned |
| M7, models and the rest | | 0 | 9 partial, 56 planned |
| Later, users | Waits on the Users page | 0 | 2 partial, 58 deferred |
| No milestone | See "Owed by no milestone" | 0 | 13 partial |

Not-testable entries are left out of the last column.

## Is the work still on course?

This section checks the work against the list the operator accepted on 2026-11-27, which `docs/plans/history.md` keeps.

- **The order held.** M1c, M2a, M2b, M3a, M3b, M4 and M5 closed in the accepted order. No milestone was dropped, reordered or added after 2026-11-27.
- **Scope grew from reading the spec, not from new goals.** The ledger had 777 statements at M1-1, 984 when M3a closed, 1011 when M3b closed, 1024 when M4 closed, and 1052 now. Each milestone reads its pages for statements that carry no keyword and adds them. M3b was guessed at 50 statements and took 118.
- **Work moved between milestones only in these cases:**
  - Direct execution, which is `invokeTool` from a hook, and `invokeTool` and `runAgent` on a handle at rest, moved from M1c to M2a. The operator decided it on 2026-11-27, and M2a built it.
  - Provider hardening moved from M7 to M1c. The operator decided it on 2026-11-27, and M1c built it.
  - The 15 attachment-copying statements moved from M3a to M3b. The operator decided it on 2026-11-29, and M3b built them.
  - The 5 scoped-variable bootstrap statements moved from M3b to M4, because they are endpoints (subagents design note, sections 17 and 18).
  - Telling the user a child's required hooks before a relationship is enabled (`specification:agents:33001fe2`) moved from M3b to M5, because Spindle has no composition UI.
  - 19 partial entries from M1, M1c and M2b need a later feature to finish. 7 go to M4, 5 to M5, 5 to M7 and 2 to Users. Their reasons always named those milestones. Only the tags changed on 2026-12-04.
- **Two things Spindle did less of than the spec, on purpose, had no milestone.** These were the items that could drift without anyone noticing. On 2026-12-04 the operator gave both a milestone. M3b-6 widens relayed handles, and M4 adds encryption at rest. The operator's rule is to match the spec as closely as possible. "Owed by no milestone" now lists only what the spec or its package keeps Spindle from doing.

## What is left

### M6, code execution

- **Scope.** The Code Execution page and Runtime section 14. 52 statements are planned.
- **First step.** The engine comparison prototype reported across Node 22.22.3, Node 24.10.0, and Bun 1.4.5, and the operator approved QuickJS-NG WASM on 2026-12-09. GPT-6.2 Astra's single pre-code adversarial review of `115dded7` found seven blocking issues (`B1`–`B7`) and four notes (`N1`–`N4`), all settled in `docs/design/code-execution.md` and `docs/plans/m6-code-execution.md`; ready for M6-1 tests once the docs PR lands.

### M7, models and the rest

- **Scope.** Model fallbacks and pricing, provider tools and `getTools`, the type registry, agent skills, and runtime streams. 55 statements are planned.
- **Partial statements to finish (5):**
  - Model capabilities beyond `reasoningLevels` and `supportsImages`: `specification:models:57723af5`.
  - `providerOptions` through `defineModel`: `specification:models:294a7410`.
  - Durable provider log records: `specification:providers:6eb61992`.
  - `inspectRequest` and model catalogs: `infrastructure:providers:e356062e`.
  - A reasoning token budget: `specification:prompts:132940db`.

### Later, users

- **Scope.** The Users page (57 statements, deferred) and three statements on the Threads page. They wait until the page leaves Draft.
- **Partial statements to finish (2):**
  - A non-null `userId`: `specification:threads:ac0df6bc`.
  - User-account environment values: `specification:threads:341727f4`.

## Owed by no milestone

22 ledger entries are tagged `none`. 8 are sentences from an example prompt and need nothing. The other 14 are below.

- **Waiting on `@standardagents/spec` (6).** Each one closes when the package changes, and `DIVERGENCES.md` records each one.
  - The registry cannot tell whether `defineEffect` or `defineHook` made a definition: `specification:effects:b7593fb4`, `specification:hooks:f3dc7790` and `specification:hooks:ebcb97e7`.
  - The `name` of a message that `prefilter_llm_history` returns: `specification:hooks:5cf7c4b6`.
  - Images on a message seen from the assistant side: `infrastructure:runtime:a3bd2fbf` and `specification:prompts:49f402d9`.
- **A decision provider's duties (2).** Spindle ships no decision provider (decision 5 of `docs/design/server.md`), so the provider's halves of `specification:threads/decisions:c9e5fbf1` and `specification:threads/decisions:7957b9cc` stay partial. `DIVERGENCES.md` records both under "A decision provider's duties".
- **A composition UI's duty (1).** Spindle ships no composition UI, so the disclosure clause of `specification:agents:33001fe2` stays partial while composing activates parent hooks automatically. `DIVERGENCES.md` records it under "Parent hooks have no composition UI".
- **A Client API client's duties (2).** Spindle ships no Client API client, so the client-side clauses of `specification:threads/execution-state:1a0354bc` and `7029c151` (treating unknown idle/failure codes as opaque) stay partial while the runtime sends stored codes unmapped and `spindle status` prints them raw.
- **No declaration to check at definition time (1).** Handlers section 2 asks for an effect schedule that names a handler to be rejected at definition time, and no definition declares an effect schedule. `scheduleEffect` refuses such a name when it is called, so `specification:handlers:54c3a9d8` stays partial. `DIVERGENCES.md` records it under "An effect schedule is checked at the call".
- **The application's duty (1).** Effects section 3 asks handlers to be idempotent (`specification:effects:b0cdd3c5`). Only the application controls its external service, so the entry is not testable. The runtime's half, replaying a lost run, is shown by the crash test that its reason cites.
- **Where the spec contradicts itself (1).** Hooks section 1.3 and Runtime section 7.3.1 order parent hooks differently. Spindle follows Hooks section 1.3: `infrastructure:runtime:71c24464`.

Two things are outside the ledger, and no milestone owes them either. Neither one is required:

- Archiving or evicting idle children (subagents design note, section 17).
- The bootstrap model pass for immediate children. It is a MAY, and `specification:subagents:34e53437` records it as not implemented.

## Decisions the operator owes

- **Takeover scope.** Today a command's quiet wait counts work that takeover started outside the subtree it addressed. Takeover could be narrowed to that subtree instead. This was left for the operator on a Codex thread in PR #60.

## Follow-up list

These are notes that rule 4 does not let block a merge. The cleanup pull request at a milestone's close takes the ones worth doing. M4's cleanup took M4 items 15, 17 and 18, and found M3b item 6 already closed. On 2026-12-08 the operator approved leaving the rest open. Each open item is one of four kinds: only buggy in-process code or an unreachable path reaches it; M7 or a later design owns it; it is test or tooling polish; or it is rare and harmless. They carry into M5's cleanup, unless the operator takes one sooner.

Until 2026-12-04 these notes went to chat, so the notes from M3b-1 to M3b-4b that the trail did not record are lost. The items below come from the M3b decision log, which #77 deleted and git history keeps, and the reviews of #73.

### M3b

1. A composition refusal during a nested prompt's timeout cleanup fails the outer run, when it should become the nested prompt's tool error (`execution/prompt-tool.ts`, in `storeResponse`).
2. A refused nested prompt leaves its inner tool call with no stored result. The call never reaches a model request (#73, Copilot thread).
3. In `spindle chat`, a human on side A, or a question that another process revised, can get a prompt that does not show the question. The fix is to classify with the child's own definitions, check the content at admission, and pick the question by role (#66, operator option A).
4. Redaction for a repair after a lost process: option A from #66 is still a possible follow-up, and `DIVERGENCES.md` records the gap.
5. Four cases that need a registry that skipped validation. Some also need a concurrent writer:
   - the two races of #73 findings 7 and 17;
   - a root's birth hooks reread flags after commit;
   - declared package entries are indexed by manifest name instead of `__meta.packageId` (#73, Copilot thread).
6. ~~A child's implicit result entry skips D1's existence check.~~ Closed before M4's cleanup found it. Since M3b-4a (#67), a close's implicit entry references only the copies that `closeFiles` in `execution/crossing-files.ts` makes in the parent's tree in the settlement's transaction. A refused copy copies nothing, and the close's text names every attachment, so every reference names a file that exists.
7. R5's error screen in `relayed-gate.ts` also checks the fixed `HandleExpired` text inside the store gate. If the target classifies that exact text, a relayed `setValue` that expires during remote recovery reports `SecretInValue` instead. The write is still refused (#78, recheck of fix round 2).
8. The M3b-6 brief's 16 MiB relayed `writeFile` and three-link `setValue` benchmarks were never run. The thread-length guard passed (#79).
9. ~~A memo keyed on a provider snapshot.~~ Closed by M4-1. The memo is gone. Configuration is read once at startup into a snapshot, and each identity's declarations are facts computed then, so a provider that changes a value in place is seen at the next start (design note `server.md`, rules 27 to 29).
10. ~~Read configuration outside every transaction.~~ Closed by M4-1. A transaction reads configuration from the snapshot alone, synchronously, and a create's parent reads its agent's facts, so no transaction reads the provider or runs package code. The retry of B6 and `DeclarationsPending` are deleted (rules 28 to 30).

### M4

1. A definition getter that throws once at startup and then recovers leaves its secret contribution out until the next start, and validation reports nothing (#87, audit).
2. The converted C41 receipt and singleton tests in `relayed-audit-fixes.test.ts` prove one call or admission, but their data do not tell the recipients' policies apart. A recipient-specific marker would test what their titles claim (#87, audit).
3. `marked` in `store/database.ts` wraps only `withTransaction`. A top-level `sql.safe.withTransaction` would open an unmarked transaction, and an `afterCommit` callback still sees the mark. No store uses either route (#87, recheck 1).
4. A handle made inside a store transaction reads `instanceEnv` live after the commit, but its `env` fails with "the transaction has already ended", because it captured the transaction's client. No shipped caller makes a handle there (#87, recheck 1).
5. The four rule-30 witnesses run on `asOpened`, which keeps a SQL client visible, so they passed against the transaction-detection defect. Only `config-snapshot-cli.test.ts` runs on the real `openDatabase` (#87, recheck 1).
6. A scoped value under eight code points, echoed by the child's own tool, lands whole in its stored tool result and next provider request, under the redaction floor in `DIVERGENCES.md`. The operator read Runtime 7.4 and Subagents 3.2 as forbidding that, so `infrastructure:runtime:021cec7c`, `specification:subagents:149f2374` and `specification:subagents:bf140dbe` are partial, and M7 owes redaction that closes the gap without shredding text (#88, audit; decided 2026-12-07).
7. ~~Both SQLite drivers set WAL mode~~ Closed by M4-3a, which opens with `disableWAL` and sets WAL after the checks (#93, fix round 1). Both SQLite drivers set WAL mode while acquiring the connection, before the key check, so a `delete`-mode backup opened with the wrong key comes back in `wal` mode. Rule 33 forbids migrations and environment statements, and this pragma is neither (#88, audit).
8. A pre-M4 CLI that initializes a new file between M4's record-table check and its creation of `spindle_migrations` leaves the file failing M4's migration 0001 on every later keyed open. Serializing the record check with the migrator's bootstrap would make the race retryable (#88, audit).
9. A bulk insert that writes a child before its parent gives the child its own id as `root_id`, because 0018's trigger finds no parent yet. Every runtime insert is parent-first (#93, audit).
10. ~~A send's printing set lives on its root only while the tree has live work in this process.~~ Closed by M4-3b. Every admission adds its secret set to its tree's classifications, sealed on the root with the database key in the admission's transaction (migration `0020_classified`, `store/classified.ts`). Each claim and each direct run adds them to its run's set before the run starts, so a peer's claim, and a direct run after the tree's live work ended, redact what the sending command classified. Fix round 1 seals the set each admission's transaction redacted with, adds the tree's classifications before each queued entry reaches a run that is already running, and seals the envelope under its own purpose.
11. ~~A send stores the supervisor's defaults merged with its own options.~~ Closed by M4-3b. `ThreadSupervisor.layer` takes `persistDefaultSettings`, which `serve` sets false, so a send there stores its own durable options and `serve`'s flags stay the claimant's defaults.
12. Startup searches a prompt's handoff list again for each entry it just found, through a synthetic thread and `handoffEntryEnv`, so a prompt with n object-form handoffs costs about n²/2 entry checks (#87, quality review, finding 5).
13. A handoff entry that points at a nested prompt tool prepares that tool once per owner of the listing prompt, which runs its schema defaults again. The nested turn names the owner's side, so this may be intended (#87, quality review).
14. The probes and their tests open a database in 21 places, each pairing a filename for the key with one for the connection. A probe also opens SQLite before it reads the key, so a refused probe leaves an empty file, and on Bun its error output loses the message. One store fixture in `scripts/store-fixtures.ts` would fix all three (#88, quality review, finding 3).
15. ~~Secret classification sorts by name in a temporary B-tree it never uses.~~ Closed by M4's cleanup. `ORDER BY name` sorted by the column's decoding expression, which the select list also names `name`, so the primary key could not give the order. Naming the table's column lets the key give it to every caller, with no sort.
16. ~~A refused send that passes a fresh provider object leaves it in the supervisor's provider maps.~~ Closed by M4-3b. A local provider joins the token maps only once its send's admission commits.
17. ~~`RunStore.ts` is over 1,000 lines.~~ Closed by M4's cleanup. The tree queries and claims moved to `store/trees.ts`, and `RunStore.ts` went from 1,060 lines to 839. `ThreadSupervisor.layer` and chat's `converse` are still long.
18. ~~A decision result nested deeply enough overflows the stack.~~ Closed by M4's cleanup. `plainJson` copies at most 64 levels, and a deeper result is not plain JSON data, so it fails as `DecisionFailed`.
19. A tree's sealed classifications only grow. A value no source classifies any more stays redacted for that tree, which over-redacts, and the root's envelope grows with every distinct value its admissions carried (M4-3b, build).
20. A claim adds its tree's classifications to the set its run redacts with. When that set is the supervisor's default printing set, the values join it for the process's life. `serve` passes no default set, and a command's set ends with the command, but an embedder's long-lived supervisor with a default set would grow it, against server rule 24 (M4-3b, build).
21. Removing `Effect.interruptible` from `requestApp` fails no test on either runtime, so the disconnect tests do not witness it on its own. They do fail when the token never expires or the signal never aborts (M4-3b, build).
22. A request's scope aborts `req.signal` whenever it closes, after a response that completed normally too, not only on a disconnect, the deadline or shutdown (M4-3b, build).
23. A refused bootstrap create's input, written and then removed in its own transaction, can stay in a free page of the database file until SQLite reuses the page or the file is vacuumed. The values are never in a live row (M4-6, fix round 2).
24. A settlement with no run behind it, an orphan's or a forced recovery's, cannot read the names a definition declares secret, because the store has no registry. Its give-up warning is redacted with the thread's rows and the tree's classifications only. It needs a definition that names an effect after a secret (M4-4, fix round 2).
25. **Closed.** The endpoint fixtures under `fixtures/endpoints/agents/api/` now write their `aborted` marker synchronously (`markSync("aborted")`, ignoring `ENOENT` after teardown) instead of `void mark("aborted")`.
26. A `serve` that refuses because a live command holds runs has already moved the migration record and applied migration 0024, because both happen when the database opens. The refusal writes no run, holder, or lease row (#105, audit).

### M5

1. In `server/hub.ts`, synchronous `state.emit` flushes from the event queue before the hub fiber drains `temp.frames`, so a row committed just before a synchronous `emit` can still arrive after that event. Ordering them requires sequence watermarks on captured rows (#122, fix round 1 / Bugbot).
2. In `server/hub.ts`, live chunks, failed drafts, and queued events deliver without taking the hub lock, so a live frame emitted while a new connection is inside `register` before it joins `threads` is not buffered for that opening connection (#122, Bugbot).
3. In `server/stream.ts`, a lingering deletion close can fall through into the 30 s heartbeat timer if the peer stalls on the close handshake for longer than a heartbeat interval, or race with `opening()` setting `slot.fenced` before `slot.close` runs (#120, Bugbot).
4. In `test/execution/deletion-mark.test.ts`, the `expireOnCommit` transformer in the post-commit deadline regression test never observes `COMMIT` directly; Astra's independent `sql.afterCommit` probe and 500-request stress run verified the behavior (#121, recheck 1).
5. In `test/server/deletion-lifecycle.test.ts`, the end-to-end live lane asserts the client-send draft and stored record; adding a provider `message_chunk` assertion now that M5-11 has landed would widen live-lane coverage (#121, build).

## Rules for the next milestones

1. **The structure bar is part of the build brief.** A brief names the modules a feature may touch, the state it may share, and the size a function may reach. Fallow and the Effect checker now enforce part of this in CI.
2. **A design note comes before the milestone that needs it.** Sides and turns before M2. Typed thread values and secrets before M2. The trust boundary of a server before M4. Keep design notes focused on data model and invariants, and cap pre-code review at one adversarial pass; let failing tests and the first build surface structural tensions.
3. **Stacks stay short.** At most three open pull requests. A pull request lands when it is green and read, and the next one starts from `main`.
4. **Review depth follows risk, and only some findings block.** A behavior audit for a feature. A thirty-minute reading review for code that reads a network or manages a lifetime. The builder's comparison of base against head for a pure refactor. The operator adopted the rest of this rule on 2026-11-30, after the M3a-1 pull request took three verifier rounds whose findings shrank each time, and tightened it on 2026-12-02.
   - A finding blocks a merge only when a user on a normal path gets wrong data, loses data, or sees a secret leak, when a ledger claim is false, when a verified failure breaks durability, thread isolation, or security however rarely it happens, or when a required safety check is shown to pass on bad data.
   - Hostile in-process JavaScript (throwing getters, proxies, prototype tricks) and non-secret debug-output corners (`--dump-requests`, `--trace`) do not block a merge. In-process definitions, tools, hooks, and handlers are trusted code that may have bugs, not adversarial attackers.
   - Every other finding is a note, such as a glob dialect corner, a test beyond the plan's checks, or style. The lead adds each note to the follow-up list in this file, and one cleanup pull request at the milestone's close takes the ones worth doing.
   - One full independent review runs per pull request, at its code-ready head. After a fix round a recheck confirms only the fixed findings and reruns the gates, and it opens nothing else.
   - Batch automated bot comments (Codex, Copilot) into Fix Round 1 or Fix Round 2. A pull request that still fails after two fix rounds goes to the operator instead of another round; do not chase sequential bot comments after Round 2 unless a finding is a normal-path secret leak or data loss.
5. **Scenarios are written before the build**, from the spec text, by a different model than the one that builds.
6. **Performance is reported and not gated.** One guard stays: the cost of a step must not grow with the length of the thread.
7. **Local checks stay light.** One test file while iterating and the full check once at the end. The full check takes about 31 seconds.
8. **Keep plan artifacts light.** Keep `docs/design/*.md`, `packages/conformance/ledger.json`, `packages/conformance/DIVERGENCES.md`, the status and follow-up list in this file, and milestone cost summaries in `docs/plans/history.md`. Keep owner briefs to about one page (files, invariants, ledger ids). Do not maintain unchecked box lists or commit raw review dumps and terminal transcripts (`docs/plans/media/`, `docs/plans/trail/reviews/`); put verdicts and live-lane summaries in the pull request description.
   - Keep a `show-me-your-work` decision log local, and leave it out of git. Write a two-way-door decision, with its undo cost and what would change it, in the brief's decisions section and the pull request's `## Why`. Add a follow-up to the follow-up list in this file when you find it. Agents wrote the committed logs of M1 to M3b 153 times and looked something up in them about 10 times, so #77 deleted them. `.gitignore` names `*.tsv`, `docs/plans/trail/reviews/`, and `docs/plans/media/`, and `pnpm check` fails when a file that `.gitignore` names is tracked.

## Decisions on record

### Decided by the operator on 2026-11-27

- M1c exists. Provider hardening moves into it from M7.
- M2 and M3 are each split in two.
- The client API comes before code execution.
- At most three pull requests are open at a time.

### Design questions 1 to 4 and 6, decided on 2026-11-27

`docs/plans/history.md` keeps the questions and the recommendations as they were proposed.

- Question 1. A typed thread value is secret unless its definition says otherwise, which is the spec default. `docs/design/secrets.md` sets the minimum redaction length that goes with it.
- Questions 2 and 4. Every request to a model gets one final check after all hooks, in every role. It runs once at the end of assembly. It redacts secrets in every role, removing the milestone 1 limit where a request hook could put a secret into a message of a role other than system. It refuses a request in which a prefilter hook left an incomplete group of tool calls and results.
- Question 3. A create hook may not change `parent_id` or `depth` when a nested prompt starts. They are runtime-owned facts like `flow_id` and `caller_seq`.
- Question 6. One operation and everything its hooks start share a time budget only. A nested hook or tool inherits its parent's deadline. Writes have no budget.

### M3a scope, decided on 2026-11-29

- The 15 attachment-copying statements move from M3a to M3b. Only images become image content, `getFileThumbnail` returns `null`, one transaction stores at most 256 MiB of new file bytes, and an image on an assistant-perspective message stays a description. `docs/design/thread-files.md` section 7 records each.

### M3b-4 split, decided on 2026-12-03

- M3b-4 splits into M3b-4a, files across threads (#67), and M3b-4b, scoped values, `setEnv` propagation and immediate children (#70), after GPT-6.2 Astra's pre-test pass on the M3b-4 brief found issues in two separable areas.

### Ledger milestones and follow-up notes, set by the lead on 2026-12-04 for the operator to confirm

- A `partial` or `deferred` entry's `milestone` names the milestone that owes the rest, or `none`. 29 entries were retagged to match.
- The notes that rule 4 does not let block go to the follow-up list in this file, not to chat.

### Matching the spec, decided on 2026-12-04

- Spindle matches the spec as closely as it can. A narrowing made to cut risk gets a milestone that removes it, and it is recorded as a permanent divergence only when the spec or `@standardagents/spec` forces it.
- M3b-6 widens relayed handles to match the spec, before M4.
- M4 adds encryption at rest for thread environment values, with the key source that its design note settles.

### The M4 server, decided on 2026-12-05

`docs/design/server.md` section 15 records each with its rules.

- **Authentication.** Hashed API keys stored in the database, managed with `spindle key add` and `spindle key revoke`. Revoking a key also invalidates its unused WebSocket tickets and closes its open streams. That last part is the lead's call and can be reversed.
- **Thread access.** In M4 every key is an administrative key for one trust domain and reaches every thread. Scoped keys come with M5's owner model.
- **What leaves the server.** A package endpoint's `Response` is the package's own trusted output and passes through unchanged. The runtime redacts everything it writes itself: Client API reads, stream frames, and runtime errors. Packages get a redacted export helper.
- **The encryption key** comes from `SPINDLE_ENCRYPTION_KEY` or `SPINDLE_ENCRYPTION_KEY_FILE`, decoded strictly to 32 bytes. Back it up apart from the database. Cooperating writers share one key.
- **Decisions.** No decision provider ships with M4. A scripted conformance fixture tests the dispatcher, and the duties that belong only to a provider are not claimed as covered.

### Trust boundary and process rules, decided on 2026-12-02

- **Question 5 (trust boundary).** In-process definitions, tools, hooks, and handlers are trusted code that may have bugs. Defend against accidental failures (crashes, timeouts, wrong shapes, expired handles, normal-path secret redaction) and do not add hostile-JS armor. External boundaries (HTTP/WS endpoints and streams in M4–M5, sandboxed `runCode` in M6) are untrusted and adversarial. `docs/design/user-code-at-the-edge.md` records the rule; the M4 design note settles HTTP/WS auth and stream redaction details.
- **Process tightening.** Design notes take at most one adversarial pass before tests; automated bot comments batch into Fix Round 1 or 2 with no sequential bot-fix loop after Round 2; hostile in-process JS and non-secret debug-output corners do not block merges; plan artifacts stay light (Rule 8).

### M6 code execution engine, decided by the operator on 2026-12-09

- **QuickJS-NG WASM** (`quickjs-emscripten-core@0.32.0` + `@jitl/quickjs-ng-wasmfile-release-sync@0.32.0`) inside a pooled Worker with `amaro@1.3.0` TypeScript erasure, chosen over `psychoscript`, `node:vm`, `isolated-vm`, and `ses`. Only QuickJS-NG satisfies fresh isolate creation, byte-level `memoryLimitBytes`, multi-file ES modules, `import.meta.url`, TLA, full structured clone + proxies, and `libregexp` interruption identically across Node 22, Node 24, and Bun 1.4.5. `docs/design/code-execution.md` section 8 records this decision and its two-way-door details.
