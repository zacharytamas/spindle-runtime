# Milestone history

What each closed milestone cost, and the plan as it stood when each one started. These sections are a record and are not kept current. For where the work stands now and what is left, read `docs/plans/milestones.md`.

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

## What M3b cost

M3b was planned as its design note and plan (#59) and five code pull requests. It took six code pull requests, because the operator split M3b-4 in two on 2026-12-03: #60, #63, #66, #67, #70 and #73. Three refactors landed between them (#68, #69, #71), and so did the rules change #64. #59 merged on 2026-12-01 at 11:46 and #73 on 2026-12-04 at 09:15 (US Eastern), about three days.

- Tests went from 1173 to 1684. Covered statements went from 483 to 594. The design note estimated 103 statements for M3b, against the 50 that the 2026-11-27 list guessed. The ledger now tags 114 statements M3b: 108 covered, 3 partial and 3 not testable.
- Two of the three partial statements, `infrastructure:runtime:fc8cb7d6` and `specification:hooks:118d0ec4`, come from a choice M3b-1 made. Section 6a of the subagents design note narrowed a handle on another thread, so it refuses `invokeTool`, message and file writes, `setEnv` and `runAgent`. On 2026-12-04 the operator scheduled M3b-6 to widen the handle and match the spec. The third, `specification:threads/messages:fabe486e`, goes to the M3b cleanup.
- Every code pull request used both fix rounds that rule 4 allows. #66 took a third round, which the operator authorized, and then a narrowing that the operator chose. The operator also decided the last recheck of #67. #73 used its second round for Copilot's three threads and changed no code.
- GPT-6.2 Astra wrote the tests first for each pull request, and Claude Opus 5.5 built. In #73 the builder stopped on two tests that contradicted existing behavior. The lead fixed both tests, which was right.
- Rule 4 said the notes that did not block went to chat. Chat does not survive a new session, so only the notes that the trail recorded are still known. The follow-up list in `docs/plans/milestones.md` now holds them, and rule 4 says to keep them there.

### The close of M3b, 2026-12-04 to 2026-12-05

After #73, M3b took its cleanup (#76) and three more code pull requests for M3b-6, which the operator scheduled on 2026-12-04 to widen relayed handles to match the spec: #78, #79 and #80. #77 deleted the committed decision logs, and #81 and #82 were refactors. #80 merged on 2026-12-05.

- Tests went from 1684 to 1917. Covered statements went from 594 to 601. M3b now tags 115 statements covered and 3 not testable, with none partial.
- #79 used both fix rounds. Its blocking counts went 10, 9, then 7, each fix applied at the sites a review named. The operator landed it with the seven gaps recorded and owed by M3b-6c.
- M3b-6c's design review found 10 more problems of the same kind. On 2026-12-05 the operator narrowed rule C36: what is stored, logged, or returned is checked in its own transaction, and target code during a call is best effort. Most of the open findings came from a guarantee the spec does not ask for, since it only says secrets should be redacted from tool output and logs.
- #80 took the build audit (12 findings, 6 blocking under the narrowed rule), two fix rounds, a final recheck that found two blockers introduced by round 2, and a third round that the operator authorized. Round 3 reverted one round-2 change instead of reworking it.
- Cause: the declarations a check needs can require an asynchronous configuration read, which cannot run inside a transaction. A memo, retries and a retry budget were built around that, and most new findings in #80 came from them. Follow-up items 9 and 10 owe one design that reads configuration outside every transaction.

## What M4 cost

M4 was planned as its design note and plan (#86) and seven code pull requests, and it took seven: #87 (M4-1), #88 (M4-2), #93 (M4-3a), #95 (M4-5), #96 (M4-3b), #97 (M4-4) and #98 (M4-6), then its cleanup. Five process pull requests landed beside them: #84 and #85 added lint rules before the plan, #89 and #90 shared test fixtures, and #99 configured Cursor Bugbot. #86 merged on 2026-12-05 at 20:52 and #98 on 2026-12-08 at 11:52 (US Eastern), about two and a half days.

- Tests went from 1917 to 2300. The ledger grew from 1011 statements to 1024, and covered statements went from 601 to 655. M4 now tags 56 statements covered and 1 not testable, with none partial or planned.
- GPT-6.2 Astra wrote the tests first and audited each build, and Claude Opus 5.5 built. After the audits, Astra ran a code quality review (a strict maintainability pass and a correctness review) on #87, #88, #93 and #97. Each found findings worth taking, and #97's found three that blocked after two fix rounds of audit.
- Rule 4 held for four pull requests. M4-1 used one fix round, and M4-2, M4-3a and M4-6 used two. The operator authorized more for the other three. M4-3b took four rounds and a final check, M4-5 three rounds and a final check, and M4-4 three, its third after its quality review.
- **Rounds past two fixed findings and added new ones.** On #97, Astra's recheck of round 3 found three regressions that round 3 itself had made, and Bugbot found a fourth. The same happened in M3b-6c. A late round changes code the earlier reviews no longer read, so each late round needs its own recheck before it lands.
- **Two runtimes, one server.** Bun's own HTTP server could not keep request pipelining correct. The operator chose to keep fixing it, and M4-3b moved both runtimes onto `node:http` through Effect's Node layer.
- **The operator narrowed one guarantee and owed the rest to M7.** On 2026-12-07 the operator read Runtime 7.4 and Subagents 3.2 as forbidding a short scoped value that a child's own tool echoes. Three statements went partial for M7, because the eight-code-point redaction floor still lets such a value through.
- **Independent pull requests still meet in the migrations.** M4-4 and M4-6 each added a migration. The migrator skips an id lower than the latest one applied, so #97 had to merge before #98, and #98 was rebased onto it.
- The follow-up list grew to 34 notes during M4. M4's own pull requests closed six of them. The cleanup took three and found one already closed, and the operator approved leaving the rest.

## What M5 cost

M5 was planned as its design note and plan (#103) and thirteen feature pull requests, and it took all thirteen: #104 (M5-1), #105 (M5-2), #106 (M5-3), #108 (M5-4), #107 (M5-5), #112 (M5-6), #111 (M5-7), #117 (M5-8), #118 (M5-10), #119 (M5-9), #120 (M5-12), #121 (M5-13), and #122 (M5-11), plus this closing pull request. One CI flake fix (#109) and four Ultracite v8 lint/format compliance pull requests (#113–#116) landed alongside them. #103 merged on 2026-12-08 and #122 on 2026-12-09.

- Tests went from 2300 (in 180 files) to 2615 (in 237 files) on Node and Bun. The ledger grew from 1024 to 1052 statements (28 curated statements without RFC 2119 keywords added across M5), and covered statements went from 655 to 830. M5 tags 175 statements covered and 4 not testable, with 0 partial and 0 planned.
- Eight SQLite migrations (`0024_server_lease` through `0031_deletion_roots`) landed in strict numeric order across the thirteen pull requests. M5-13 added `0031_deletion_roots` to satisfy Owed B10 (unfinished deletion addressability and ownership enforcement after an ancestor removes the child row).
- GPT-6.2 Astra wrote failing behavioral tests first and audited every build on both Node 22 and Bun 1.4.5, and Claude Opus 5.5 built each slice. Every feature pull request stayed within Rule 4's two fix rounds (plus targeted single-line bot fixes before merge).
- Rule 3 held throughout: at most two feature pull requests were open at once, with migration-bearing PRs serialized on `main` while migration-free PRs (M5-4, M5-8, M5-9, M5-11) ran in parallel.
- The closing pull request promoted `c147b37c` (idle stop sends no stream frame) and `79171656` (silent messages hidden from ordinary stream lists) from partial to covered, moved three client/UI-only partials (`33001fe2`, `1a0354bc`, `7029c151`) to `none`, and folded in two small `hub.ts` follow-ups (buffered provider draft re-projection and defect isolation on subscriber delivery).

## What M6 cost

M6 was planned as its design note and plan (#125) and four feature pull requests, and it took four: #126 (M6-1), #127 (M6-2), #129 (M6-3), and #130 (M6-4), which closes the milestone. #125, #126 and #127 merged on 2026-12-09; M6-3 and M6-4 were built stacked on them, M6-4 on 2026-12-10.

- Tests went from 2615 (in 237 files) to 2803 (in 248 files) on Node and Bun. The ledger grew from 1052 to 1070 statements (18 curated statements without RFC 2119 keywords added across M6, the last Code Execution section 9: the sandbox does not receive `state` implicitly), and covered statements went from 830 to 893. M6 tags 63 statements covered and 7 not testable, with 0 partial and 0 planned.
- The seven not-testable statements are advice to callers and tool authors: wrap untrusted code in a caller deadline, treat the platform cap as the CPU-bound worst case, validate and rate-limit bridged arguments, expose nothing a bridge was not meant to return, set `memoryLimitBytes`, and prefer `state.runCode` over `eval`. Each entry names the runtime test that shows the mechanism the advice relies on.
- No SQLite migration landed. The operator chose the QuickJS-NG WASM engine on 2026-12-09 after a prototype compared Node 22, Node 24 and Bun, and GPT-6.2 Astra's pre-code review of the design note found seven blocking issues, all settled before M6-1's tests.
- GPT-6.2 Astra wrote each slice's tests first, and Claude Opus 5.5 built each slice.
- M6-4 joined runs to the thread lifecycle without touching `assemble.ts` and with two lines in `thread-state.ts`. Deleting a thread now stops its runs and waits until each Worker has left its slot before the purge, a run started after a deletion's mark stops before it starts, and an abort anywhere on a relayed handle's chain stops its runs. `Callback.onEnd` now delivers once when a callback's end and its signal's abort race.

## What M7 cost

M7 was planned as its design note and plan (#137) and four feature pull requests, and it took six: #139 (M7-1), #140 (M7-2), #141 (M7-3a), #143 (M7-3b), #144 (M7-4a), and M7-4b, which closes the milestone. M7-3 split into Agent Skills and short transferred redaction, and M7-4 into runtime streams and the type registry. #137 and #139 merged on 2026-12-10, and #140, #141 and #143 on 2026-12-11. M7-4a and M7-4b were built stacked on 2026-12-11, and M7 closes when both merge.

- The suite grew from 2803 tests in 248 files to 3180 in 275 files. Node passed all 3180. Bun passed 3179 and skipped the Node-only TCP keepalive test. The ledger grew from 1070 to 1099 statements, including 29 curated statements without RFC 2119 keywords. Ten came from the Type Registry page. Covered statements went from 893 to 984. M7 tags 91 statements covered, with 0 partial and 0 planned.
- Three statements M7 planned moved to no milestone: a synchronous provider override that returns `null` or `undefined`, and falsy `providerOptions` at the `defineModel` call. `@standardagents/spec` 0.45.13 decides both, and `DIVERGENCES.md` records them.
- Two SQLite migrations landed, `0032_model_calls` in M7-2 and `0033_skills` in M7-3a.
- Astra wrote each slice's tests first, and Claude Opus 5.5 built each slice.
- Performance was reported and not gated. The built `spindle types` on M7-4b's test project, two packs and ten definitions, took 1052 ms on Node and 347 ms on Bun including process startup, in one standalone run each after fix round 1. Each generation now starts a worker to read the current definitions and their dependencies.
- The follow-up list ends M7 with nine open M7 notes, M7-1 to M7-9. Triage at the close kept all nine and named M7-5 and M7-6 for the next cleanup.

## The list as revised on 2026-11-27

This is the table the operator accepted on 2026-11-27. Its statement counts were estimates. `docs/plans/milestones.md` has the current counts.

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

## Each milestone's scope when it started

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

## The design questions of 2026-11-27

The recommendations as they were proposed. `docs/plans/milestones.md` records what the operator decided.

Each has a recommendation. The operator has decided all six, as the sections below record.

1. **How is a value classified as secret once thread values carry a type?** Recommendation: follow the spec's default, so a value is secret unless its definition says otherwise. The cost is that a short common word declared with no type is redacted everywhere, so the minimum length for redaction has to be decided with it.
2. **Does every request to a model get one final check after all hooks, in every role?** Recommendation: yes, one pass at the end of assembly. It reverses a limit that milestone 1 documents, that a request hook can put a secret into a message of a role other than system.
3. **May a create hook change `parent_id` and `depth` when a nested prompt starts?** Recommendation: no. They are facts the runtime wrote, like `flow_id` and `caller_seq`, and recovery must not depend on a field a hook can change. Deleting a parent call follows the existing cascade.
4. **May a prefilter hook send a request with an incomplete group of tool calls and results?** Recommendation: no. The final check of question 2 refuses it, because providers reject it anyway and the error is then far from its cause.
5. **Where does trusted access end?** Recommendation: tools and hooks in the process are trusted. Anything that crosses an endpoint or a stream is an untrusted client and receives only stored, redacted data. The M4 design note settles the details.
6. **Is there a total budget of time or writes for one operation and everything its hooks start?** Recommendation: a time budget only. A nested hook or tool inherits its parent's deadline, which it does not today. No budget on writes.

