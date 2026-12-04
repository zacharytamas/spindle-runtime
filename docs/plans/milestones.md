# Milestones after milestone 1

Revised on 2026-11-27, after milestone 1 was built and reviewed. This replaces the table that was Appendix E of `m1-core-loop.md`.

The operator accepted the list and the rules on 2026-11-27, and decided the six design questions on 2026-11-27 and 2026-12-02. The section "Decisions the operator owes" lists what is still open.

## What milestone 1 cost

The plan named seven pull requests. Building it took twenty-three.

| Kind | Count | Pull requests |
|---|---|---|
| Planned features | 7 | M1-1 to M1-7 |
| Structure, after the code quality review | 9 | M1-8 to M1-16 |
| A feature the operator added | 1 | M1-17, the tool time limit |
| Fixes from review threads and audits | 3 | M1-18, M1-19, M1-20 |
| Plan and trail | 3 | #1, #9, and this revision |

- The runtime is 8,803 lines of source. Tests and conformance scenarios are 20,579 lines, and 594 tests pass on Node and on Bun.
- The ledger assigns 440 requirement statements to milestone 1. 357 are covered, 58 are partial, 12 are still planned, and 13 are not testable.
- `DIVERGENCES.md` has 21 entries.
- Fewer than a third of the pull requests were planned ones. The rest came from three causes, and each has a rule below.

**Cause 1: the features were not built to a structure bar.** Seven reviews found that no feature pull request met it, and nine pull requests rewrote about 3,240 lines for a net of 56 fewer. That work bought a state machine for an execution, hooks owned by their operations, and a chat with one consumer of events. It would have cost far less inside the feature pull requests.

**Cause 2: cross-cutting rules were settled inside fix rounds.** The redaction rule changed three times and the ownership rule twice before a design note fixed each.

**Cause 3: a tall stack multiplies review.** Each merge at the bottom rebased everything above it, and the review bots read every pull request again. Two merges on 2026-11-27 produced thirteen new threads. Seven of them were true, and none of those would be met in ordinary use.

## What M1c cost

M1c was planned as four pull requests and took seven: five of code (#26 to #30), its plan (#25), and its closing entry. All were built and merged on 2026-11-27.

- Tests went from 596 to 685. Covered statements went from 357 to 368, and planned statements of milestone 1 from 12 to none.
- The fifth code pull request came from the first. A sweep that could change no source found eleven statements that needed code. Five were fixed, one was dropped as a wrong reading, four moved to M2a, and one was settled as a reading of ambiguous text.
- Tests written before the build, by a different model than the builder, held. No builder changed an expectation it was given, and three times a builder left a test red and reported it, which was right each time.
- The bots and two reading reviews raised 21 findings. Eighteen were true, two were false, and one was declined. Eight of the true ones were in the two changes that manage a lifetime, and the reading reviews found five of those before any bot did.
- Two pull requests each added migration `0005`. Independent pull requests still meet in the ledger, the migrations, and `thread-state.ts`.

## What M2a cost

M2a was planned as three pull requests and took five: its design note and plan (#34), three of code (#36 to #38), and the closing entry this file now records, which it shares with M2b. #34 merged on 2026-11-27. The code was opened from 2026-11-27 20:31 to 2026-11-28 00:23 and merged on 2026-11-28 between 11:22 and 14:11 (US Eastern). Two pull requests landed beside it without belonging to it: #39 turned two repeated bot findings into lint rules, and #41 strengthened test assertions.

- Tests went from 685 to 794, as #38 reported. Covered statements went from 368 to 402. All 31 M2a statements are covered: the 20 the design note names, two M1 partials it closes, eight curated from the pages it read, and the prose sentence `specification:threads/execution-state:0b7bee20`, which stands in for the ninth. That ninth found-while-reading statement, `forceTurn('b')`, sits in a fenced example that the curation script cannot quote.
- After each build, #36 took two fix rounds with 15 commits, #37 took three rounds with 10, and #38 took two rounds with 4. Bots and the operator raised 23 review threads, and all were resolved.
- Two rules from M1 were broken again. Cause 2 came back: where a turn starts, and when a waiting sender reclaims the thread, were settled in #36's fix rounds by three commits to the design note. Rule 3 broke too: five pull requests were open on 2026-11-28 at 10:15 (#9 and #36 to #39), and #38 was force-pushed ten times as the branches below it changed.
- The tests came first in each pull request and held. #37 and #38 record the reason for every test the builder changed. No reading review or behavior audit is recorded for any of the three.

## What M2b cost

M2b was planned as four pull requests and took six: the revised secrets note and plan (#33), four of code (#40, #42, #43, #45), and the closing entry it shares with M2a. The first failing tests were committed on 2026-11-28 at 11:35 and #45 merged on 2026-11-29 at 02:27 (US Eastern), about fifteen hours for the code.

- Tests went from 794 to 983 on `main` at `630d374`. Covered statements went from 402 to 443. Of the 24 statements the plan names, 21 are covered, `specification:threads:4e919532` is partial for M3b, and two are deferred until at-rest encryption has a key boundary. All 11 M1 partials the plan upgrades are covered. The 5 it advances stay partial: one waits on the Users page, two on M3b, and two on M5.
- #40 took five fix commits after its reading review. #42 took one round, after review found that a request observer could change the messages the provider received. #43 took four rounds, and its independent verifier found the defects behind the last two.
- #45 took seven fix rounds. Three of them fixed secret leaks that only independent verification found, each a value printed or sent in plain text after a handoff. All three had one cause: a second classifier, written by hand to learn secrets across the registry, that drifted from what a real run classifies. The fix was to delete it and route discovery through the same runtime preparation that an execution uses. The other rounds fixed handoff boundaries that reading reviews and the milestone review found, and one CLI regression that #45 had introduced.
- Rule 3 broke again: four pull requests were open from 2026-11-28 at 20:11 (US Eastern), when #45 opened above #42 and #43.
- The milestone review found two older defects that this close-out fixes, each with a failing test first: agents that `runAgent` queues in one flow shared their secret names, and handler delivery reloaded a message by its id instead of its sequence.

## What M3a cost

M3a was planned as three code pull requests and took five pull requests: the design note and plan (#52), three of code (#53, #55, #56), and the closing entry with the milestone cleanup. #52 opened on 2026-11-29 at 11:36, and #56 was first ready to land on 2026-11-30 at 23:55 (US Eastern), about a day and a half. The closing pull request is stacked on #56, which had not merged when this entry was written.

- Tests went from 997 to 1173. Covered statements went from 443 to 483, and partial from 37 to 36. All 8 statements that design note section 11 settles are out of `planned`. The 15 attachment-copying statements are `planned` for M3b, each with a reason that names the child thread. `specification:threads/messages:fabe486e` went from `covered` back to `partial` for M3b, after review found that a plain reference is stored without a check that its file exists.
- #53 took three verifier rounds, whose findings shrank each time. The operator then adopted the rest of rule 4. Its live-lane transcripts and verdict were not kept in the repo.
- #55 took two fix rounds and went to the operator under rule 4. Its first review and its recheck were not kept. A later audit on Claude Opus 5.5 confirmed each fix by reverting it, and was not cross-family, because Claude Code could not reach GPT-6.2 Astra then.
- #56 had an interrogate pass before its tests. It moved the tool-image lift out of the provider and into assembly, before the final check. GPT-6.2 Astra's audit then found six blocking defects. Two fix rounds and a root fix followed, and the last two commits, both to `--dump-requests` output, went to the operator without an independent recheck. Copilot then found three more changes from `main` on 2026-12-01, one of them a secret leak through a data URL's fragment, and the root fixed each with a failing test first.
- Cause 2 came back in a small form. The `--dump-requests` redaction of a data URL was fixed case by case four times: a leading space, a fragment, a fragment holding the comma, and a tab inside the scheme. The last fix applies the URL parser's whole preprocessing step, which is the definition the first fix should have used.
- Rule 3 held. At most two pull requests were open at once.
- The milestone cleanup took one review note and two long functions. The refusal note now names the files the store tried, by their final names (M3a-2 audit note 7). `toProviderMessages` and `completeCall` are under 60 lines. `makeRunStore`, `makeMessageStore` and `ThreadSupervisor.layer` grew by 29, 7 and 2 lines in M3a. Each is a container of methods, not one function, and none was split. `render` (71 lines) and `requestOrder` (62) in `assemble.ts` were over 60 before M3a and did not grow.

## Rules for the next milestones

1. **The structure bar is part of the build brief.** A brief names the modules a feature may touch, the state it may share, and the size a function may reach. Fallow and the Effect checker now enforce part of this in CI.
2. **A design note comes before the milestone that needs it.** Sides and turns before M2. Typed thread values and secrets before M2. The trust boundary of a server before M4. Keep design notes focused on data model and invariants, and cap pre-code review at one adversarial pass; let failing tests and the first build surface structural tensions.
3. **Stacks stay short.** At most three open pull requests. A pull request lands when it is green and read, and the next one starts from `main`.
4. **Review depth follows risk, and only some findings block.** A behavior audit for a feature. A thirty-minute reading review for code that reads a network or manages a lifetime. The builder's comparison of base against head for a pure refactor. The operator adopted the rest of this rule on 2026-11-30, after the M3a-1 pull request took three verifier rounds whose findings shrank each time, and tightened it on 2026-12-02.
   - A finding blocks a merge only when a user on a normal path gets wrong data, loses data, or sees a secret leak, when a ledger claim is false, when a verified failure breaks durability, thread isolation, or security however rarely it happens, or when a required safety check is shown to pass on bad data.
   - Hostile in-process JavaScript (throwing getters, proxies, prototype tricks) and non-secret debug-output corners (`--dump-requests`, `--trace`) do not block a merge. In-process definitions, tools, hooks, and handlers are trusted code that may have bugs, not adversarial attackers.
   - Every other finding is a note, such as a glob dialect corner, a test beyond the plan's checks, or style. The lead lists the notes in chat, and one cleanup pull request at the milestone's close takes the ones worth doing.
   - One full independent review runs per pull request, at its code-ready head. After a fix round a recheck confirms only the fixed findings and reruns the gates, and it opens nothing else.
   - Batch automated bot comments (Codex, Copilot) into Fix Round 1 or Fix Round 2. A pull request that still fails after two fix rounds goes to the operator instead of another round; do not chase sequential bot comments after Round 2 unless a finding is a normal-path secret leak or data loss.
5. **Scenarios are written before the build**, from the spec text, by a different model than the one that builds.
6. **Performance is reported and not gated.** One guard stays: the cost of a step must not grow with the length of the thread.
7. **Local checks stay light.** One test file while iterating and the full check once at the end. The full check takes about 31 seconds.
8. **Keep plan artifacts light.** Keep `docs/design/*.md`, `packages/conformance/ledger.json`, `packages/conformance/DIVERGENCES.md`, and milestone cost summaries in this file. Keep owner briefs to about one page (files, invariants, ledger ids). Do not maintain unchecked box lists or commit raw review dumps and terminal transcripts (`docs/plans/media/`, `docs/plans/trail/reviews/`); put verdicts and live-lane summaries in the pull request description.

## The revised list

The statement counts come from the ledger. Each is a floor. Only the Runtime, Hooks, Messages and Agents pages have been read for requirements that carry no keyword, so the counts for the other pages will grow when their milestone reads them.

| Order | Milestone | Scope | Statements | Main risk |
|---|---|---|---|---|
| 1 | M1c, close milestone 1 | What milestone 1 still owes. No new spec page. | 22 of M1's | Scope creep from the follow-up list |
| 2 | M2a, sides and turns | Handler sides, two prompt sides, session turns, `forceTurn` | about 30 | The step loop and the drain assume one prompt side |
| 3 | M2b, tools between sides and thread values | Prompt tools, handoff tools, session tools, thread environment values with types | about 30 | How a typed value is classified as secret |
| 4 | M3a, the thread filesystem | Files and attachments that are new files, stored in SQLite (copying moved to M3b on 2026-11-29) | about 50 | Large binary writes holding SQLite's write lock |
| 5 | M3b, subagents | Child threads, parent hooks, the subagent registry | about 50 | One execution per thread becomes a tree of them |
| 6 | M4, a server | A long-lived process on `NodeHttpServer` and `BunHttpServer`, scheduled effects, `decide()`, thread endpoints | 33 | The ownership rule was written for short-lived commands |
| 7 | M5, the client API | The Thread Client API over HTTP and WebSocket | 149 | The largest page, and the first untrusted callers |
| 8 | M6, code execution | `runCode` in a sandbox, after a prototype picks the engine | 52 | No engine is chosen. This is the largest unknown |
| 9 | M7, models and the rest | Model fallbacks and pricing, provider tools, type registry generation, agent skills, runtime streams | 52 | Low |
| | Later | Users, when the page leaves Draft | 58 | The page is a Draft |

Version 1 is M1 through M4, as before.

### What changed from the old list

- **M1c is new.** Milestone 1 cannot close by its own rule, because 12 of its statements are still planned.
- **M2 and M3 are each split in two.** Each half has one structural change to the runtime, and the rule on short stacks needs a place to land between them.
- **The client API moves ahead of code execution.** It depends only on the server, and it is what lets an application use Spindle. Code execution depends on a choice nobody has made.
- **Provider hardening moves from M7 into M1c.** Anyone who points Spindle at a real endpoint meets those gaps now.

## Each milestone

### M1c, close milestone 1

- **Ledger, planned.** Seven planned statements that milestone 1 owes, all on the Threads page, which need one sweep of every `ThreadState` method. The other five planned statements belong to M2, M4 and M7 and move there.
- **Ledger, partial.** 23 of milestone 1's 58 partial statements name no later milestone in their reason. Eight of them wait on a later feature that the reason describes without a milestone number, and M1c gives each its milestone. That leaves fifteen.
  - Ten that M1c closes with code or a test: `distribution:packaging:3b8a316c`, `infrastructure:runtime:3b19a524`, `infrastructure:runtime:6e443a4c`, `infrastructure:runtime:dc7d7df0`, `specification:threads/messages:778b4467`, `specification:threads/execution-state:04d1538b`, `specification:threads/execution-state:da3295e2`, `specification:threads:39260b1a`, `specification:threads:a1ac0a36`, `specification:threads:9090af10`.
  - Five that Spindle cannot close, because they wait on the spec package or no test can show them. M1c records each as a divergence or as not testable: `specification:effects:b7593fb4`, `specification:hooks:f3dc7790`, `specification:hooks:ebcb97e7`, `specification:hooks:5cf7c4b6`, `specification:agents:13907439`.
  - The eight that move: `specification:models:57723af5`, `infrastructure:runtime:cca93b6d`, `specification:threads/messages:e551bf33`, `specification:providers:6eb61992`, `specification:threads:ac0df6bc`, `specification:threads/execution-state:ff3ed10f`, `specification:threads/execution-state:d0569ee5`, `specification:threads:b7c8285e`.
  - The ledger still uses the old milestone numbers, where M5 was code execution and M6 the client API. M1c renumbers them.
- **`spindle validate`.** The shape checks it does not make yet. A definition file that throws from a timer, calls `process.exit`, or never finishes loading. An agent whose `stopTool` names a package that does not exist.
- **The OpenAI-compatible provider.** Multi-line event data, an HTTP-date `Retry-After`, status 408, zero usage when the endpoint sends none, the dropped `extra_content`, and the fields it does not forward.
- **The queue and the holder table.** Nothing reads or removes an entry marked `failed_delivery`, and nothing removes the holder row of a killed process.
- **Tests owed.** Fifteen behaviors of the M1-6 fix round have no test.
- **Limits from the last review rounds**, where the fix is small: count a nested tool from the moment `invokeTool` is called, and keep a failed step's error when an abort arrives during the wait.

Not in M1c: the Ctrl-C limit of `spindle chat` under a blocked pipe, and the long line at a terminal. `chat` is a debug tool.

### M2a, sides and turns

- **Scope.** A handler side. Two prompt sides. Session turns and `maxSessionTurns`. `forceTurn`. Direct execution outside a calling tool: `invokeTool` from a hook, and `invokeTool` and `runAgent` on a handle at rest. The operator moved this here from M1c on 2026-11-27.
- **What it changes.** The step loop runs a prompt side against a human side. A side becomes a value the loop is given. The drain stores a queued tool as the prompt side's call, which a handler side cannot use.
- **Before it starts.** A design note on sides and turns (`docs/design/sides-and-turns.md`) and its build plan (`docs/plans/m2a-sides-and-turns.md`). They settle how an execution starts from a handle at rest, its claim, its run status, queued work, and a second caller. Root-thread `state.stopSession()` lands in M2a, because the Handlers page needs it, and M2b no longer owes it.

### M2b, tools between sides and thread values

- **Scope.** Prompt tools, handoff tools and session tools. Thread environment values with a type, and `setEnv`. Thread arguments in prompt interpolation, validated first.
- **What it changes.** Request assembly gains inputs that a user wrote. `envType` returns `secret` for every source today.
- **Before it starts.** The design note on secrets is revised for typed values, and design questions 1 to 4 and 6 below are decided.

M2b is closed. Its cost is recorded in "What M2b cost" above.

### M3a, the thread filesystem

- **Scope.** The Filesystem page, Runtime sections 7 and 8 for files, and a tool result that carries a new file.
- **What it changes.** An attachment's path is stored as given today, and a new file is refused with a message that names this milestone.
- **Open.** Where the files live, and whether a file write joins the SQLite transaction that stores its message.
- **Before it starts.** `docs/design/thread-files.md` answers both open questions. Files live in the thread's SQLite database, so a file write joins its message's transaction. `docs/plans/m3a-thread-files.md` is the build plan. The operator moved the 15 attachment-copying statements to M3b on 2026-11-29, because no child thread exists before it.

M3a is closed. #56 and its closing pull request (#57) merged on 2026-12-01. Its cost is recorded in "What M3a cost" above.

### M3b, subagents

- **Scope.** The Subagents page, parent hooks, and `setStatus` into the parent's registry.
- **What it changes.** Recovery, abort and the hold all reason about one flow per thread. A parent that waits on a child needs each of them to reason about a tree.
- **Before it starts.** `docs/design/thread-ownership.md` gains a section on parent and child flows.
- **Gained from M3a.** The 15 attachment-copying statements, listed in section 11 of `docs/design/thread-files.md`.
- **M3b-4 split.** On 2026-12-03 (US Eastern), after GPT-6.2 Astra's pre-test pass on the M3b-4 brief found issues in two separable areas, the operator split it into M3b-4a, files across threads (#67), and M3b-4b, scoped values, `setEnv` propagation, and immediate children (#70).
- **Progress.** M3b-1 to M3b-4b have merged (#60, #63, #66, #67, #70). M3b-5, parent hooks, remains.

### M4, a server

- **Scope.** The Effects, Decisions and Endpoints pages, and an HTTP server.
- **What it changes.** A live process is never taken over today, and `spindle recover --force` is the way out. That was decided for commands that exit. A server that runs for weeks needs the decision looked at again, as the operator noted on 2026-11-26.
- **Before it starts.** A design note on the trust boundary, which answers design question 5.

### M5, the client API

- **Scope.** The Client API page, 126 statements, and the 23 statements on other pages that wait for it.
- **Open.** The old list said "tested with the official client". The license of that client has to be checked against the clean-room rule before any brief names it.

### M6, code execution

- **Scope.** The Code Execution page and Runtime section 14.
- **First step.** A prototype that compares engines on isolation, start time, and what Node and Bun both support. No build before it reports.

### M7, models and the rest

- **Scope.** Model fallbacks and pricing, provider tools and `getTools`, the type registry, agent skills, and runtime streams. 22 of its 52 statements are MAY.

## Design questions that waited for this revision

Each has a recommendation. The operator has decided all six, as the sections below record.

1. **How is a value classified as secret once thread values carry a type?** Recommendation: follow the spec's default, so a value is secret unless its definition says otherwise. The cost is that a short common word declared with no type is redacted everywhere, so the minimum length for redaction has to be decided with it.
2. **Does every request to a model get one final check after all hooks, in every role?** Recommendation: yes, one pass at the end of assembly. It reverses a limit that milestone 1 documents, that a request hook can put a secret into a message of a role other than system.
3. **May a create hook change `parent_id` and `depth` when a nested prompt starts?** Recommendation: no. They are facts the runtime wrote, like `flow_id` and `caller_seq`, and recovery must not depend on a field a hook can change. Deleting a parent call follows the existing cascade.
4. **May a prefilter hook send a request with an incomplete group of tool calls and results?** Recommendation: no. The final check of question 2 refuses it, because providers reject it anyway and the error is then far from its cause.
5. **Where does trusted access end?** Recommendation: tools and hooks in the process are trusted. Anything that crosses an endpoint or a stream is an untrusted client and receives only stored, redacted data. The M4 design note settles the details.
6. **Is there a total budget of time or writes for one operation and everything its hooks start?** Recommendation: a time budget only. A nested hook or tool inherits its parent's deadline, which it does not today. No budget on writes.

## Decided by the operator on 2026-11-27

- M1c exists. Provider hardening moves into it from M7.
- M2 and M3 are each split in two.
- The client API comes before code execution.
- At most three pull requests are open at a time.

### Design questions 1 to 4 and 6, decided on 2026-11-27

- Question 1. A typed thread value is secret unless its definition says otherwise, which is the spec default. `docs/design/secrets.md` sets the minimum redaction length that goes with it.
- Questions 2 and 4. Every request to a model gets one final check after all hooks, in every role. It runs once at the end of assembly. It redacts secrets in every role, removing the milestone 1 limit where a request hook could put a secret into a message of a role other than system. It refuses a request in which a prefilter hook left an incomplete group of tool calls and results.
- Question 3. A create hook may not change `parent_id` or `depth` when a nested prompt starts. They are runtime-owned facts like `flow_id` and `caller_seq`.
- Question 6. One operation and everything its hooks start share a time budget only. A nested hook or tool inherits its parent's deadline. Writes have no budget.

### M3a scope, decided on 2026-11-29

- The 15 attachment-copying statements move from M3a to M3b. Only images become image content, `getFileThumbnail` returns `null`, one transaction stores at most 256 MiB of new file bytes, and an image on an assistant-perspective message stays a description. `docs/design/thread-files.md` section 7 records each.

### Trust boundary and process rules, decided on 2026-12-02

- **Question 5 (trust boundary).** In-process definitions, tools, hooks, and handlers are trusted code that may have bugs. Defend against accidental failures (crashes, timeouts, wrong shapes, expired handles, normal-path secret redaction) and do not add hostile-JS armor. External boundaries (HTTP/WS endpoints and streams in M4–M5, sandboxed `runCode` in M6) are untrusted and adversarial. `docs/design/user-code-at-the-edge.md` records the rule; the M4 design note settles HTTP/WS auth and stream redaction details.
- **Process tightening.** Design notes take at most one adversarial pass before tests; automated bot comments batch into Fix Round 1 or 2 with no sequential bot-fix loop after Round 2; hostile in-process JS and non-secret debug-output corners do not block merges; plan artifacts stay light (Rule 8).

## Decisions the operator owes

- HTTP/WS endpoint auth and stream redaction details in the M4 design note (building on Question 5 above).
- Whether the official client may be used to test M5, once its license is checked against the clean-room rule.
