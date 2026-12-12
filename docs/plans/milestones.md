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

M7 closed on 2026-12-12 when #144 and #145 merged to `main`. All numbered milestones in the accepted plan are complete. The ledger has 1099 statements: 984 covered, 18 partial, 0 planned, 58 deferred, and 39 not testable. Over M7's six feature pull requests covered statements went from 893 to 984: clean-room `openrouter` and `anthropic` providers with catalogs, model fallbacks, capabilities, provider tools, durable model-call logs and an admin cost API, Agent Skills, hybrid short transferred `scopedEnv` redaction, optional pluggable runtime streams, and build-time type registry generation with `spindle types`. M7 tags 91 statements covered and none planned or partial. Three statements it planned moved to no milestone because they wait on `@standardagents/spec`. M7 added two SQLite migrations, `0032_model_calls` and `0033_skills`. `docs/plans/history.md` records what M7 cost. At M7 close, across 275 files, Node passed 3180 tests. Bun passed 3179 and skipped the Node-only TCP keepalive test.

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
| M6, code execution | Closed on 2026-12-10 | 63 | none |
| M7, models and the rest | Closed on 2026-12-12 | 91 | none |
| Later, users | Waits on the Users page | 0 | 2 partial, 58 deferred |
| No milestone | See "Owed by no milestone" | 0 | 16 partial |

Not-testable entries are left out of the last column.

## Is the work still on course?

This section checks the work against the list the operator accepted on 2026-11-27, which `docs/plans/history.md` keeps.

- **The order held.** M1c, M2a, M2b, M3a, M3b, M4, M5 and M6 closed in the accepted order, and M7 closed last. No milestone was dropped, reordered or added after 2026-11-27.
- **Scope grew from reading the spec, not from new goals.** The ledger had 777 statements at M1-1, 984 when M3a closed, 1011 when M3b closed, 1024 when M4 closed, 1052 when M5 closed, 1070 when M6 closed, and 1099 now. Each milestone reads its pages for statements that carry no keyword and adds them. M3b was guessed at 50 statements and took 118.
- **Work moved between milestones only in these cases:**
  - Direct execution, which is `invokeTool` from a hook, and `invokeTool` and `runAgent` on a handle at rest, moved from M1c to M2a. The operator decided it on 2026-11-27, and M2a built it.
  - Provider hardening moved from M7 to M1c. The operator decided it on 2026-11-27, and M1c built it.
  - The 15 attachment-copying statements moved from M3a to M3b. The operator decided it on 2026-11-29, and M3b built them.
  - The 5 scoped-variable bootstrap statements moved from M3b to M4, because they are endpoints (subagents design note, sections 17 and 18).
  - Telling the user a child's required hooks before a relationship is enabled (`specification:agents:33001fe2`) moved from M3b to M5, because Spindle has no composition UI.
  - Three M7 statements moved to no milestone during M7: `infrastructure:providers:02a0961f` and `specification:providers:1932c6dc` (a synchronous override that returns `null` or `undefined`) and `specification:models:294a7410` (falsy `providerOptions` at `defineModel` call time). Each waits on `@standardagents/spec`, and `DIVERGENCES.md` records them under "Nullish override results and falsy providerOptions".
  - 19 partial entries from M1, M1c and M2b need a later feature to finish. 7 go to M4, 5 to M5, 5 to M7 and 2 to Users. Their reasons always named those milestones. Only the tags changed on 2026-12-04.
- **Two things Spindle did less of than the spec, on purpose, had no milestone.** These were the items that could drift without anyone noticing. On 2026-12-04 the operator gave both a milestone. M3b-6 widens relayed handles, and M4 adds encryption at rest. The operator's rule is to match the spec as closely as possible. "Owed by no milestone" now lists only what the spec or its package keeps Spindle from doing.

## What is left

### Stabilization

The [M7 cleanup](https://github.com/zacharytamas/spindle-runtime/pull/147) addresses buffered redaction, normalized transfer values, stream shutdown and type registry selection. The follow-up list below tracks remaining behavior differences.

**Conformance audit, 2026-12-12.** At `e45050e2`, all 984 covered statements matched the pinned text. Their 2,146 ledger links led to 960 passing tests on both Node and Bun. Instrumentation observed the same assertion sites per test on both engines. A separate Node run replayed selected synchronous matchers with changed or missing results. At least one matcher rejected a substitution in 916 tests. The other 44 include asynchronous and throwing assertions outside that probe. These checks establish which tests ran and whether selected assertions detect a changed result. A shared test can still miss part of a statement. The audit sampled those relationships manually and left the ledger unchanged.

**Release rehearsal, 2026-12-12.** Installed local tarballs in fresh projects on Node 22.22.3 and Bun 1.4.5. Both passed validation, type generation and checking, local skill management, and the [upgrade and recovery rehearsal](../operations.md). Upgrading from `2aecc99e` in both engine directions preserved thread history and added model-call and skill storage. Ordinary recovery settled an interrupted run as `execution_lost`. A new send succeeded, and the old build could continue from the backup.

**Package declarations.** The rehearsal at `e45050e2` found TS7016 when importing `generateTypes` and `openaiCompatible` from the tarball. The build now emits declarations from source. A strict consumer test unpacks a fresh tarball, checks valid and invalid calls and runs a JavaScript import. Internal modules export types referenced by inferred signatures so the compiler can name them. Only the package entry point is public.

**QuickJS cleanup.** On Bun 1.4.5 host stack exhaustion interrupted WebAssembly before QuickJS could unwind. Disposing the interrupted runtime then triggered a `JS_FreeRuntime` assertion. The Worker now replaces the engine on host range errors and still disposes normally on guest range errors. A subprocess regression checks the diagnostic and a second call on the same Worker.

**Hold public release.** Choose a release version before publishing. The current package reports `0.0.0`.

### Later, users

- **Scope.** The Users page (57 statements, deferred) and three statements on the Threads page. They wait until the page leaves Draft.
- **Partial statements to finish (2):**
  - A non-null `userId`: `specification:threads:ac0df6bc`.
  - User-account environment values: `specification:threads:341727f4`.

## Owed by no milestone

25 ledger entries are tagged `none`. 8 are sentences from an example prompt and need nothing. The other 17 are below.

- **Waiting on `@standardagents/spec` (9).** Each one closes when the package changes, and `DIVERGENCES.md` records each one.
  - The registry cannot tell whether `defineEffect` or `defineHook` made a definition: `specification:effects:b7593fb4`, `specification:hooks:f3dc7790` and `specification:hooks:ebcb97e7`.
  - The `name` of a message that `prefilter_llm_history` returns: `specification:hooks:5cf7c4b6`.
  - Images on a message seen from the assistant side: `infrastructure:runtime:a3bd2fbf` and `specification:prompts:49f402d9`.
  - A synchronous provider override that returns `null` or `undefined` falls through to `next()`: `infrastructure:providers:02a0961f` and `specification:providers:1932c6dc`.
  - Falsy invalid `providerOptions` are refused at registry load, not at the `defineModel` call: `specification:models:294a7410`.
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

These are notes that rule 4 does not let block a merge. The cleanup pull request at a milestone's close takes the ones worth doing. M4's cleanup took M4 items 15, 17 and 18, and found M3b item 6 already closed. M7's cleanup took M7-5, M7-6 and M7-7 and narrowed M7-9. On 2026-12-08 the operator approved leaving the rest open. On 2026-12-10, after M6 closed, triage removed the 11 already-closed entries and pruned 11 resolved, duplicate, unreachable, or out-of-trust-boundary notes (`M3b-1`, `M3b-2`, `M3b-5`, `M3b-8`; `M4-1`, `M4-4`, `M4-6`, `M4-9`, `M4-13`, `M4-21`, `M4-24`), keeping the active items below keyed by their original milestone IDs.

Until 2026-12-04 these notes went to chat, so the notes from M3b-1 to M3b-4b that the trail did not record are lost. The items below come from the M3b decision log, which #77 deleted and git history keeps, and the reviews of #73.

### M3b

- **M3b-3.** In `spindle chat`, a human on side A, or a question that another process revised, can get a prompt that does not show the question. The fix is to classify with the child's own definitions, check the content at admission, and pick the question by role (#66, operator option A).

### M4

- **M4-2.** The converted C41 receipt and singleton tests in `relayed-audit-fixes.test.ts` prove one call or admission, but their data do not tell the recipients' policies apart. A recipient-specific marker would test what their titles claim (#87, audit).
- **M4-3.** `marked` in `store/database.ts` wraps only `withTransaction`. A top-level `sql.safe.withTransaction` would open an unmarked transaction, and an `afterCommit` callback still sees the mark. No store uses either route (#87, recheck 1).
- **M4-5.** The four rule-30 witnesses run on `asOpened`, which keeps a SQL client visible, so they passed against the transaction-detection defect. Only `config-snapshot-cli.test.ts` runs on the real `openDatabase` (#87, recheck 1).
- **M4-14.** The probes and their tests open a database in 21 places, each pairing a filename for the key with one for the connection. A probe also opens SQLite before it reads the key, so a refused probe leaves an empty file, and on Bun its error output loses the message. One store fixture in `scripts/store-fixtures.ts` would fix all three (#88, quality review, finding 3).
- **M4-19.** A tree's sealed classifications only grow. A value no source classifies any more stays redacted for that tree, which over-redacts, and the root's envelope grows with every distinct value its admissions carried (M4-3b, build).
- **M4-20.** A claim adds its tree's classifications to the set its run redacts with. When that set is the supervisor's default printing set, the values join it for the process's life. `serve` passes no default set, and a command's set ends with the command, but an embedder's long-lived supervisor with a default set would grow it, against server rule 24 (M4-3b, build).
- **M4-23.** A refused bootstrap create's input, written and then removed in its own transaction, can stay in a free page of the database file until SQLite reuses the page or the file is vacuumed. The values are never in a live row (M4-6, fix round 2).

### M5

- **M5-1.** In `server/hub.ts`, synchronous `state.emit` flushes from the event queue before the hub fiber drains `temp.frames`, so a row committed just before a synchronous `emit` can still arrive after that event. Ordering them requires sequence watermarks on captured rows (#122, fix round 1 / Bugbot).

### M6

- **Compiler configuration.** The witness for `e48717f9` exercises syntax and import rewriting. Add a negative control with a host-only `paths` or `baseUrl` alias to check resolution independently.

### M7

Triage at M7's close, 2026-12-11: M7-4b closed none of these notes and all nine stay open. Its fix round 1 narrowed M7-9. None is a normal-path secret leak or data loss. M7-5 and M7-6 can leave a short transferred value visible, but only for a transfer learned mid-stream or a value with a control character or lone surrogate, so a cleanup pull request should take them first. M7-1 to M7-4 over-redact or need a marker string nothing emits. M7-7 and M7-8 need a host that never settles or concurrent configured hosts. M7-9 can only misreport inclusion for unusual tsconfigs. The M7 cleanup, 2026-12-12, closed M7-5, whose fix round 1 also kept a split marker's rest out of longer values, kept whole-value eligibility until the first non-whitespace character leaves and scanned a bounded end of released text again when short rules change. It closed M7-6. It closed M7-7 by bounding shutdown at one monotonic five-second deadline, after which a pending open's deadline no longer keeps the process alive, while a deletion still waits for a host write or close in flight and for a pending open until the host answers or its deadline passes. It narrowed M7-9.

- **M7-1.** A transferred value that is also another transferred variable's name, such as `LABEL=ID` with `ID=1`: a layer-C mask of `ID` stops the layer-B anchor, so `ID=1` becomes `[redacted]=1` in batch and online redaction alike (M7-3b audit, finding 5).
- **M7-2.** A transferred pair is a marker string inside the secret set. An ordinary secret that equals a valid marker string is not redacted and is resealed as a pair. No renderer emits a marker, so nothing reaches it today. Separate `values` and `transfers`, as rule 19 of `docs/design/models-and-the-rest.md` describes, would remove the collision (M7-3b audit, finding 6).
- **M7-3.** Layer C needs the sanitized spelling to be at least two code points, so a two-code-point transferred value whose sanitized spelling is one code point (`x` plus DEL) stays visible in prose. `DIVERGENCES.md` states this floor beside the operator's one-character limit (M7-3b audit, finding 8).
- **M7-4.** A connection that registers partway through a message starts its replay redactor with no earlier text, so a word split at that point (`foc|us`) can over-redact the `us` half on that connection. The stored record is unaffected (M7-3b, fix round 1).
- **M7-8.** A deletion or termination committed by another process does not tear down that thread's open runtime streams, which `runCode` handles with a polled recheck. The server's exclusive lease rules this out in supported serving, so it matters only before concurrent configured hosts are supported (M7-4a audit).
- **M7-9.** The tsconfig inclusion check that `spindle types` runs agrees with tsc on every case of M7-4b's real-tsc matrix, but it does not resolve everything tsc resolves. A bare `extends` is found by file name and by a package's `tsconfig` field, not through its `exports`, and project `references` are not followed. Spindle learns whether names fold case by looking up the config's path in swapped case, where tsc looks up its own install path, so a project and a tsc on disks that differ in case sensitivity can disagree (M7-4b build, narrowed in fix round 1 and the M7 cleanup).
- **M7-10.** Align overlapping long values in batch and streaming redaction. When long values overlap, the stream can mask the first match while batch masks the longer one, leaving different parts visible. The M7 cleanup’s second fix round resolved marker collisions by keeping inserted markers out of all subsequent matches.
- **M7-11.** A rotation can need more released text than the stream keeps. A newly learned name longer than the retained context can lose its assignment anchor, and a short value with whitespace spanning a release can lose its original spacing (M7 cleanup, fix round 1).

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
7. **Local checks stay light.** One test file while iterating and the full check once at the end.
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

### M7 design decisions, decided by the operator on 2026-12-10

- **Built-in clean-room providers.** Enhance `openaiCompatible` and ship clean-room `openrouter` and `anthropic` providers in `#runtime`, implemented exclusively from the spec text and `@standardagents/spec` without installing or reading any proprietary provider packages.
- **Short transferred `scopedEnv` redaction.** Use hybrid exact whole-string/leaf (`1–7` code points), `NAME`-anchored structured (`1–7` code points), and Unicode token-boundary (`2–7` code points) redaction to close `infrastructure:runtime:021cec7c`, `specification:subagents:149f2374`, and `specification:subagents:bf140dbe` without shredding ordinary prose.
- **Optional pluggable `RuntimeStreams`.** Expose `RuntimeStreamHost` via `ThreadSupervisor` `LayerOptions` and leave `ThreadState.runtimeStreams` omitted (`undefined`) by default when unconfigured. `docs/design/models-and-the-rest.md` section 7 records all three decisions and their two-way-door details.
