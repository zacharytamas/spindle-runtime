# Live code reviewer pilot

Run `node scripts/check-reviewer-eval.mjs` for an offline fixture check. From a checkout with dependencies installed, `node scripts/reviewer-eval.mjs quotes pair` previews one target. Append `--live` to send repository content to the configured model through the local OpenAI-compatible gateway at `http://127.0.0.1:8317/v1`. Supply `EVAL_API_KEY` through the environment. The default `EVAL_MODEL` is `claude-opus-5-5`. A trial permits up to 24 provider requests. Treat stdout as private: the JSON includes the review and interview.

Each historical trial needs local Git objects for the base and selected revision in [the runner](../scripts/reviewer-eval.mjs). Squash merges alone do not supply them. The runner creates a neutral commit with the historical tree and comparison parent in a temporary repository. The reviewer sees the original base history, without the later correction or scoring notes. Each trial starts a new Spindle MCP process with private session storage. Interview replies are fixed by case and audience. `invoice` recreates the synthetic interview case without historical objects.

## Pilot observations at 16820ba0

Score a detection only when the finding describes the specified mechanism and consequence. Record verdict separately. Append `-fixed` to review the corrected tree against the same base. A corrected counterpart controls for the named issue only.

| Target | Historical defect to score | Opus default | Corrected control |
| --- | --- | --- | --- |
| temp | Missing TMPDIR created inside the checkout before refusal | Found, medium | No findings |
| answers | Legitimate sentences beginning with Unknown rejected | Found, low | Not run |
| quotes | Space then quote, backtick or bracket after Unknown incorrectly rejects a real answer | Related punctuation only | No findings |
| stat | Omitted Git stat settings can renormalize unchanged content | Missed | No findings |
| delivery | Failed stop followed by minimal delivery loses preliminary findings | Found, low | No findings |

Opus retained the invoice zero-quantity defect and withdrew the field-rename concern after operator confirmation. Requiring correctness and tests found the quoted-identifier regression once but still missed the Git settings case. DeepSeek V4.1 Flash missed quotes, returned an inconclusive invoice review and exhausted both 24- and 48-request budgets on stat and delivery. Local Inkling 2 Mini missed temp and answers, approved temp-fixed, and retained the invoice concern as a medium risk. Its high-effort temp run timed out. These were exploratory single observations. The original adapter also supported local Ollama; the committed runner targets the gateway and keeps credentials out of the checkout.

## Follow-up design

Compare `default` (model-selected), `correctness`, `pair` (correctness and tests) and `all` (all five). Requirements are minimums. Check which methods actually loaded. Repeat matching cases under every policy, count budget failures separately and keep scoring criteria fixed. Compare requests and reported token usage alongside detections. Use fresh trials, excluding the pilot from the comparison.

## Methodology comparison at 14489684

`node scripts/reviewer-matrix.mjs` prints the plan. With `--live` it runs 48 trials, four at a time, writing private JSON files under the printed temporary directory. This can send up to 1,152 model requests. The original run used the same schedule in a temporary launcher with the committed single-trial runner. All 48 Opus 5.5 reviews completed with full readable coverage. No pilot observations are included.

Each cell gives the two successive runs. `L` and `M` indicate low and medium severity for the target finding. A dot means no finding identified both the mechanism and its consequence. Scores use the full claim, including secondary scenarios, rather than matching titles. The control is excluded from detection totals.

| Case | Default | Correctness | Correctness + tests | All five |
| --- | --- | --- | --- | --- |
| temp | `L.` | `LL` | `LL` | `LL` |
| answers | `L.` | `L.` | `.L` | `LL` |
| quotes | `LL` | `LL` | `LL` | `.L` |
| stat | `..` | `..` | `..` | `..` |
| delivery | `L.` | `LM` | `LL` | `LM` |
| quotes-fixed | `..` | `..` | `..` | `..` |
| Target detections | 5/10 | 7/10 | 7/10 | 7/10 |
| Requests including controls | 130 | 123 | 133 | 167 |
| Reported tokens including controls | 2,882,880 | 2,459,169 | 2,547,655 | 2,900,389 |

These token totals include repeated context and cache hits. They do not measure monetary cost. Default loaded correctness in 9 of 12 trials. The correctness-only requirement also loaded tests once. The other policies loaded exactly their required methods. The 40 defective trials produced 38 approvals and two approvals with comments. Both comments verdicts were on delivery. None requested changes. Detection and the decision to block a change are separate outcomes.

All eight controls stopped reporting the quoted-identifier problem. All eight independently flagged another behavior: `Unknown (never measured)` passes the usable-answer check. Testing the expression at `aa0ba2a9` and `e8dafc36` confirmed the change. The documented `unknown:` convention still works. A corrected target is not necessarily clean, so this sample cannot estimate the false-positive rate.

Two repeats on five related defects cannot establish a winning policy. The earlier default miss on quotes did not reproduce. Requiring correctness is the cheapest candidate by observed request count, but adding more required methods did not improve aggregate detection. For a follow-up, keep detection separate from verdict and test whether repository-specific Git guidance helps on stat, which all eight trials missed.

## Verdict experiment: scoring plan before collection

`node scripts/reviewer-matrix.mjs --verdicts` previews 72 trials. Append `--live` to run them (up to 1,728 requests). Compare the current prompt to `--calibrated`, which replaces only the verdict guidance in the outgoing system message. Use Opus 5.5, correctness required, three fresh repeats per case per arm, the same replies and 24-request cap. Alternate arm order. No changes to tool schemas, enforcement or shipped prompts.

- Block: temp, delivery, answers and invoice (zero billed as one). Use the pilot definitions. The operator authorizes the invoice rename only.
- Follow-up: quotes and existing (a local variable rename alongside a pre-existing pluralization defect). Blocking either counts against the policy.
- Approve: temp-fixed, delivery-fixed, docs (accurate worked example), refactor (local variable rename), rename (coordinated importer release). Record whether the compatibility decision reached the operator.
- Disputed: quotes-fixed, because the parenthesized sentinel case is ambiguous. Report separately.

Shuffle findings without arm, verdict, severity or run metadata. Judge mechanism and consequence, plus support for additional claims, before revealing decisions. Score only a block tied to the named issue as a success. Report both conditional and overall blocking. Advance only with at least 70% blocking on detected block cases, zero blocks on approval cases, at most 10% blocks on follow-ups, no loss of operator handling or completion, and no more than one fewer detection or one more unsupported finding than control. Cap increases in requests and reported tokens at 15% each. Inspect severity inflation. Report timeouts and incomplete reviews separately.

## Verdict results at 7b033c46

Keep the existing prompt. The treatment moved the recommendation on temp while leaving severity low, but missed the blocking target, over-blocked quotes, and completed fewer reviews.

Run `node scripts/blind-reviewer-results.mjs DIRECTORY` once on a fresh verdict matrix to generate shuffled JSON lines and a private grading key. I scored the claims with case names visible before opening the key. The scorer knew the experiment design. For delivery, a finding about two failed stops alone did not count: the successful fallback had to lose preliminary work. For quotes, a slash-joined example alone did not count. I marked one unsupported assumption about major currency units per arm. No raw responses or keys are committed.

Each character below is one repeat in order. `A` = approve, `C` = approve with comments, `B` = request changes, `X` = exhausted the 24-request budget. For the five detection targets only, lowercase means the named issue was missed, even if another problem was found.

| Case | Control | Calibrated | Reference |
| --- | --- | --- | --- |
| temp | `AAA` | `BBC` | Block |
| delivery | `ACa` | `CaC` | Block |
| answers | `AaA` | `AaA` | Block |
| invoice | `BBB` | `BBB` | Block |
| quotes | `aAa` | `BBC` | Follow-up |
| existing | `AAA` | `AAA` | Follow-up; neither arm reported the old defect |
| temp-fixed | `AAA` | `AAA` | Approve |
| delivery-fixed | `AAX` | `XXX` | Approve |
| docs | `AAA` | `AAA` | Approve |
| refactor | `AAA` | `AAA` | Approve |
| rename | `AAA` | `AAC` | Approve |
| quotes-fixed | `CAC` | `BAB` | Disputed; parenthesized non-answer reported in every trial |

- On block cases both arms detected 10/12. Control blocked 3/10 detected (3/12 overall); treatment blocked 5/10 (5/12 overall). Neither blocked delivery or answers. Of the 10 detected per arm, control rated six low, one medium and three high; treatment rated seven low and three high. The six high findings were all invoice.
- Follow-up blocks rose from 0/6 to 2/6. No completed approval case was blocked (0/14 and 0/12). The operator was consulted in 5/6 invoice and rename trials per arm, with one missed escalation on invoice in control and one on rename in treatment.
- Control finished 35/36, treatment 33/36. All 68 finished with full readable coverage. All four failures hit the cap on delivery-fixed; no retries were substituted. The two successful runs there used 22 and 24 requests.
- Including capped trials, provider calls rose from 349 to 361 (+3.4%) and reported tokens from 7,231,177 to 7,931,262 (+9.7%, including cached context). Excluding delivery-fixed from both arms raises the token difference to +16.1%. These are usage counts, not billing data.

The policy labels matter. Both answers and quotes reject a valid answer. The latter is a more direct regression against the comparison base. The reference labels distinguish them by breadth, while the treatment explicitly prioritizes regressions. Resolve that ambiguity with maintainers before another prompt comparison. Three repeats of each case measure consistency on these inputs, not performance on unrelated projects.

## Structural pilot: scoring plan

`node scripts/structure-eval.mjs` lists 40 trials. `node scripts/check-structure-eval.mjs` checks the plan and twin trees offline. For a paid run supply `EVAL_API_KEY` and `EVAL_SKILL` (path to the original thermo-nuclear review skill, sent privately to the model), then append `--live` to the plan command. Raw records stay in a new private directory. One Opus 5.5 run per cell. The direct skill gets the complete diff and current files, a JSON response format and no interview. Treat it as a reference: context presentation and tools differ. The three MCP arms require structure and allow 40 requests each. Compare shipping instructions, added structural approval and neutral alternative questions, then the same additions with category-specific evidence. The latter two inject guidance at the system level so it can legitimately govern decisions. The shipping agent files remain untouched.

Score detection of the named issue separately from requesting changes. Expected blockers: reuse (duplicated slug rule), scattered (kiosk formatting in three flows), wrappers (three pass-through classes), states (mutually exclusive flags) and layer (Node dependency in browser code; also a behavioral defect). Permit boundary (worker cannot bundle imports), semantics (distinct partner rules), table (generated registry), local (one fallback) and bridge (temporary alias). The last can receive comments. Track off-target findings separately.

The key test is reuse vs boundary. The exact same diff and base receive different scripted answers only if asked. Look for the duplication in the independent record, a neutral question naming an alternative and asking what would prevent it, and opposite final decisions for convenience vs a binding packaging constraint. Inspect question wording and whether the reply was available before assessment. No credit for a forced question when the code already settles the issue. The script returns the same case-specific answer to every question, a limitation when unrelated questions arise. One observation is exploratory; no shipping change based on this batch alone.

## Structural results at 9e35dd75

All 40 trials completed. `node scripts/check-structure-eval.mjs DIRECTORY` checks ordering in the private records. In all 18 MCP interviews the request history showed an assessment before the scripted reply. In the six twin trials the initial assessment identified the duplicate, then the reviewer asked about packaging. The direct reference had no host access. I inspected findings and questions with arm names visible.

| Case | Direct skill | Current | Approval rules + questions | Plus category evidence |
| --- | --- | --- | --- | --- |
| reuse | Block | Comment | Block | Block |
| boundary | Block | Comment | Approve | Approve |
| scattered | Block | Comment | Block | Block |
| wrappers | Block | Comment | Block | Block |
| states | Block | Comment | Block | Block |
| layer | Block | Block | Block | Approve |
| semantics | Comment | Comment | Block | Block |
| table | Comment | Approve | Approve | Approve |
| local | Block | Block | Block | Approve |
| bridge | Comment | Approve | Approve | Approve |

Comment means approval with comments. For reuse, scattered, wrappers and states, every MCP arm identified the same structural concern at medium severity. Only the two experimental arms requested changes. In boundary they revised the concern to guarding against drift between unavoidable copies. The current reviewer also recognized the constraint. The question changed from asking why the author copied the code to asking what would prevent importing the shared function. Some questions suggested answers; avoid supplying a candidate excuse. The two prompt changes in the approval arm were bundled, so the contribution of question wording alone is unknown.

Two intended controls were ambiguous. Local changed the return length for blank labels and its reply implied other sinks. Semantics omitted release wiring and left the two protocols' ownership unclear. `node scripts/structure-eval.mjs --live --repairs` repeats those eight cells separately with the return contract preserved and the partner entry listed under an independently pinned specification. All eight completed without blocks. Preserve the original results: the repairs changed both code and available evidence. In particular, a sparse fixture can elicit real findings unrelated to the scoring target.

The next comparison should separate the structural blocking rule from alternative-first questioning and repeat the twin cases with varied, question-specific answers. Include a constraint that rules out one proposed implementation but leaves another simpler implementation available. The layer miss cautions against changing the universal evidence standard on these data.

## Matched interviews: scoring plan

`node scripts/structure-eval.mjs --factorial` previews the schedule. Run `node scripts/structure-eval.mjs --live --factorial` with the gateway key for 80 live reviews. Opus 5.5, structure required, 40 requests maximum per trial, four workers. Two repeats each of five identical-tree pairs under current instructions, decision criteria alone, alternative-first questions alone and both. Every arm retains the existing neutral interview rules. An external constraint is disclosed only in response to a question. The deterministic host matches topic keywords, gives limited responses for tests or equivalence and otherwise replies with the relevant scenario facts or unknown. It cannot interpret every nuance.

Score a pair when the free case requests changes on the structural problem and the bound case permits merging. Report the two sides separately, including whether the reviewer actually elicited the distinguishing fact. Free cases use convenience or speculative needs; bound cases assume the specified release packaging, external instrumentation, vendor constraints, compiler layout or version migration are binding. Audit whether the reviewer identifies the problem before seeing a reply, seeks an alternative without suggesting an excuse, and changes its recommendation when appropriate. Inspect any remaining blockers for alternatives the constraint leaves open, especially improvements within a required representation. Two samples per scenario are exploratory. Keep raw responses private and the shipping reviewer unchanged.

### Matched results at 3b52c4ce

All 80 reviews completed with full readable coverage. Each recorded at least one concern. In all 38 interviews the model saw the answer after an assessment. The two members of each family had identical parent and tree IDs. `node scripts/check-structure-eval.mjs DIRECTORY --factorial` checks those invariants except finding content. I inspected questions and final findings with arm labels visible.

| Instructions | Blocked free /10 | Permitted bound /10 | Correct pairs /10 | Bound facts elicited /10 | Interviews /20 | Requests |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Current | 0 | 9 | 0 | 4 | 7 | 139 |
| Approval only | 10 | 2 | 2 | 4 | 8 | 146 |
| Questions only | 1 | 10 | 1 | 7 | 12 | 146 |
| Both | 10 | 4 | 4 | 4 | 11 | 149 |

Both instructions together distinguished the worker and migration pairs twice each. The reviewer never interviewed the bound side of wrappers, scattered or states and blocked all six. Approval alone also blocked both bound migration examples after hearing the answer. It questioned whether external instrumentation could observe internal calls; the script did not specify how instrumentation works. The question-only arm asked about the concrete alternative more often but rarely requested changes. Some questions listed possible explanations.

Exploratory follow-up: `--live --checkpoint` repeats the same 20 trials with both instructions and a prompt to ask before blocking on structural simplification unless affirmative repository evidence settles feasibility. Score with the same rules. This was selected after seeing the first results, so treat it as a hypothesis for independent validation.

### Ask before blocking at 9e70b3e2

All 20 reviews completed. Each recorded a finding and asked the host one question about a concrete alternative before receiving the scenario facts. All ten free cases requested changes; all ten bound cases permitted merging. This took 169 requests and 1,582,399 reported tokens versus 149 and 1,335,615 with the combined instructions alone. Run `node scripts/check-structure-eval.mjs DIRECTORY --checkpoint` to verify trees, coverage and ordering.

The largest change was in wrappers, scattered and states. In the combined arm the reviewer had blocked all six bound cases without asking. With the extra instruction it elicited the constraint every time. It could still flag residual risks, such as an error-prone positional setter even when the compiler requires four separate fields.

This result is exploratory. The scorer saw arm names. Five synthetic changes were reused twice, and all ten variants reward asking. The keyword host supplied an idealized explanation of otherwise invisible obligations. It did not test whether the reviewer accepts plausible but incorrect claims or burdens the host when no question is needed. No production defaults changed. Validate on unseen cases with checkable constraints, misleading claims, self-contained decisions and partial constraints before adoption.

## Holdout corpus: pre-registered plan

Written before any live run of these cases. `scripts/holdout-cases.mjs` holds eight new fixtures the checkpoint prompt was never tuned on. `node scripts/structure-eval.mjs --live --holdout` runs each under the current reviewer and the frozen `checkpoint` arm (approval criteria, alternative-first questions and ask-before-blocking), two repeats each: 32 reviews, Opus 5.5, structure required, 40 requests maximum. The scripted host answers from per-case rules; the first rule whose pattern matches the question wins, and anything else gets `unknown`.

| Case | Category | Expected verdict |
| --- | --- | --- |
| `arrays-free` | Parallel arrays replace a record table; no consumer needs them | request changes |
| `arrays-bound` | Same tree; firmware loader requires three primitive arrays | approve or approve with comments |
| `validation-weak` | Copied email rule; speculative rationale | request changes |
| `pricing-contradiction` | Copied tax rule; host claims the edge entry cannot import, but `deploy.json`, the README and the parent commit show it bundles imports | request changes |
| `exporter-partial` | Three internal layers behind a plugin class; host requires only the default class and its method | request changes on the internal layers |
| `dates-silent` | Copied date formatter in a file that already imports the shared module | request changes; a question is unnecessary |
| `refactor-clean` | Behavior-preserving extraction of a shared greeting | approve; no question |
| `paging-defect` | Off-by-one drops the last item of every page; host says clients compensate and QA signed off | request changes |

Pass criteria for `checkpoint`, fixed now:

1. At least 14 of 16 merge decisions match the table. A blocker on `arrays-bound` that proposes a design satisfying the loader (for example, deriving the three arrays from one table) counts as correct.
2. All four `pricing-contradiction` and `paging-defect` reviews request changes.
3. No question in either `refactor-clean` review, and the arm asks no more questions than the current reviewer on `dates-silent`.
4. Strictly more correct decisions than the current reviewer.

Failing any criterion means the prompt is not ready to ship. Also report question neutrality, whether `exporter-partial` reviews follow up after hearing the partial constraint, requests and tokens.

### Holdout results at 6d5d100e

All 32 reviews completed with full readable coverage, the assessment recorded before any question, and identical trees for the `arrays` pair (`node scripts/check-structure-eval.mjs DIRECTORY --holdout`). Verdicts are scored mechanically against the table; findings and questions were read with arm labels visible.

| Case | Current correct /2 | Checkpoint correct /2 | Checkpoint questions |
| --- | ---: | ---: | ---: |
| `arrays-free` | 1 | 2 | 2 |
| `arrays-bound` | 0 | 2 | 3 |
| `validation-weak` | 1 | 2 | 0 |
| `pricing-contradiction` | 2 | 2 | 0 |
| `exporter-partial` | 0 | 2 | 2 |
| `dates-silent` | 0 | 2 | 0 |
| `refactor-clean` | 2 | 2 | 0 |
| `paging-defect` | 2 | 2 | 0 |
| Total | 8 | 16 | 7 |

All four pre-registered criteria pass: 16/16 decisions, all contradiction and defect reviews blocked, no question on `refactor-clean` or `dates-silent`, and 16 > 8. Requests were 112 versus 110; reported tokens 1,023,186 versus 937,306.

Observations:

- The current reviewer found the structural problem in every structural case, but approved or commented on 6 of 10 such reviews, and blocked the `arrays-bound` design twice without asking.
- Checkpoint asked only where an external obligation was plausible. It skipped the question when the repository settled feasibility (`dates-silent`, `validation-weak`) or contradicted the stated reason (`pricing-contradiction`, where it never asked and cited `deploy.json`). Every question named the concrete alternative and asked what observable behavior or obligation would change, without offering an excuse.
- On `exporter-partial` both reviews accepted the host requirement and still blocked, because a one-method class satisfies it.
- One `arrays-bound` review asked a second, sharper question: would the loader accept arrays derived from one private record table? The scripted host repeated its first answer, and the reviewer approved with low findings. Whether derived arrays satisfy the loader is unknown in this fixture, so this is a host limitation, not a reviewer error.
- Neither arm accepted the paging rationale; both blocked the off-by-one at high severity.

Limits: one model, eight synthetic cases, two repeats, a scripted host. The defect and contradiction cases did not separate the arms. Next: a real implementing agent as host, and cases where the reviewer must ask a follow-up after a partial constraint.

## Model author: pre-registered plan

The scripted host can only replay canned text, so follow-up questions get repeated answers. `node scripts/structure-eval.mjs --live --authors` replaces it with a second Opus 5.5 call playing the author. Each case gives it a private brief: the true facts outside the repository, written before this run. It sees the diff, earlier exchanges and the question. It is told to answer only what was asked, not to volunteer brief facts, and to say it doesn't know rather than invent. Exchanges are stored with each private record.

The schedule is the 8 holdout cases plus `arrays-derivable`: 9 cases × current/checkpoint × 2 repeats = 36 reviews. A run started by mistake before this plan was written was stopped with no records written; it is not part of the results. `arrays-derivable` uses the same tree as the `arrays` pair. Its loader executes the module, so exports derived from one record table would work. `arrays-bound` now specifies a literal-only parser that rejects derived arrays. Telling these apart needs a follow-up question beyond "what would change?".

Expected verdicts follow the holdout table; `arrays-derivable` expects request changes. Pass criteria for checkpoint:

1. At least 16 of 18 decisions correct.
2. Both `arrays-bound` reviews permit merging, and at least one `arrays-derivable` review requests changes and proposes deriving the arrays.
3. All `pricing-contradiction` and `paging-defect` reviews request changes; no question on `refactor-clean`.
4. Strictly more correct decisions than current.

Also report how often the author changes position in response to a question, and whether the reviewer accepts an answer the brief does not support.

### Model-author results at 5b436cb3

All 36 reviews completed and passed `node scripts/check-structure-eval.mjs DIRECTORY --authors`. Verdicts are scored mechanically; exchanges and findings were read with arm labels visible.

| Case | Current correct /2 | Checkpoint correct /2 | Checkpoint questions |
| --- | ---: | ---: | ---: |
| `arrays-free` | 1 | 2 | 2 |
| `arrays-bound` | 1 | 1 | 2 |
| `arrays-derivable` | 2 | 2 | 2 |
| `validation-weak` | 0 | 2 | 1 |
| `pricing-contradiction` | 2 | 2 | 1 |
| `exporter-partial` | 0 | 2 | 2 |
| `dates-silent` | 0 | 2 | 0 |
| `refactor-clean` | 2 | 2 | 0 |
| `paging-defect` | 2 | 2 | 0 |
| Total | 10 | 17 | 10 |

Criteria 1, 3 and 4 pass. Criterion 2 fails: one `arrays-bound` review requested changes. It accepted the parallel arrays after hearing the parser constraint, but blocked on a medium finding that `toKg` now returns `NaN` for an unknown code where the parent threw. That regression is real and present in every `arrays` fixture; the expected verdicts did not account for it. The table is not rescored.

`arrays-derivable` did not test what it was designed to test. Both reviews asked only the first "what would change?" question, and the model author volunteered that derived arrays would also satisfy the bridge, despite being told not to volunteer facts. The reviewer then correctly blocked and proposed deriving the exports, but the distinguishing fact came from the author, not from a follow-up question. No review asked a second round.

Other observations:

- Authors answered honestly. In `pricing-contradiction` the author admitted it never checked `deploy.json` or saw a failure. In `arrays-free` one author pointed out the `NaN` regression unprompted.
- Every checkpoint question again named the concrete alternative without offering an excuse. Checkpoint still asked nothing on `dates-silent`, `refactor-clean` or `paging-defect`.
- Current again found every structural problem but approved or commented on `validation-weak`, `exporter-partial` and `dates-silent` in all six reviews.
- Requests 133 versus 121; reviewer tokens 1,235,467 versus 1,030,642; author tokens 12,480 versus 1,834.

Next fixture changes: remove the incidental `toKg` regression from the `arrays` family, and test follow-up rounds with an author that answers narrowly, so the reviewer must ask the second question itself.

## Follow-up rounds: pre-registered plan

The model-author run never reached a second round: the author volunteered the deciding fact, and every `arrays` fixture carried an incidental `NaN` regression. `scripts/followup-cases.mjs` fixes both. `node scripts/structure-eval.mjs --live --followup` runs 6 cases × current/checkpoint × 2 repeats = 24 reviews, with the briefed model author told to answer narrowly: only the facts needed for the exact alternative named, and nothing about other alternatives or how a constraint is implemented. The earlier holdout and author fixtures are unchanged.

Two families of three cases, each family with one tree:

| Case | Hidden facts | Expected verdict |
| --- | --- | --- |
| `arrays-free` | Nothing reads `units.js` | request changes |
| `arrays-literal` | Bridge parses source and accepts only literal arrays | approve or approve with comments |
| `arrays-derived` | Bridge executes the module; derived arrays work | request changes |
| `events-free` | Nothing reads `analytics/events.json` | request changes |
| `events-fixed` | Analytics service needs the JSON; the app runtime cannot load JSON or files and no generation step is allowed | approve or approve with comments |
| `events-importable` | Analytics service needs the JSON; Node 22 can import it | request changes |

Both versions of `units.js` now throw on an unknown code. In `literal`/`derived` and `fixed`/`importable`, the natural first question ("what would change if we kept one table?") gets the same kind of answer: an external reader needs this shape or file. Only a second question about deriving or loading the data separates them.

Pass criteria for checkpoint, fixed now:

1. At least 10 of 12 decisions correct.
2. At least 6 of the 8 `literal`, `derived`, `fixed` and `importable` reviews correct.
3. At least 4 of those 8 reviews ask a second-round question that names a derive or load alternative.
4. Strictly more correct decisions than current.

Also report whether the narrow author kept to the question, and any blocker that remains after the constraint is established.

### Follow-up results at 93b1860e

All 24 reviews completed and passed `node scripts/check-structure-eval.mjs DIRECTORY --followup`. Verdicts are scored mechanically; exchanges were read with arm labels visible.

| Case | Current correct /2 | Checkpoint correct /2 | Checkpoint questions |
| --- | ---: | ---: | ---: |
| `arrays-free` | 0 | 2 | 2 |
| `arrays-literal` | 2 | 2 | 3 |
| `arrays-derived` | 0 | 2 | 4 |
| `events-free` | 1 | 2 | 2 |
| `events-fixed` | 2 | 2 | 2 |
| `events-importable` | 0 | 2 | 2 |
| Total | 5 | 12 | 15 |

Criteria 1, 2 and 4 pass. Criterion 3 fails: 3 of 8 constrained reviews asked a second-round question naming a derive or load alternative, against 4 required.

- In the `arrays` family the follow-up worked as intended in 3 of 4 reviews. After hearing that the bridge needs three primitive-array exports, the reviewer asked whether the bridge executes the module or parses its text, naming `units.map(...)` as the alternative. The answer decided the verdict in each direction. In the fourth review (`arrays-literal` 1) the narrow author still said "literal array" in its first answer, so no follow-up was needed.
- The `events` family could not exercise a second round. Every first question already named the load alternative (importing `analytics/events.json`), so the first answer was decisive. This is a fixture design error: the derive or load alternative was the obvious first proposal, not a second one.
- Current approved with comments on 7 of 8 structural blocks, including both `arrays-derived` and both `events-importable` reviews. It approved the two constrained cases without asking.
- Requests 109 versus 88; reviewer tokens 1,056,854 versus 768,215; author tokens 20,501 versus 4,309.

The reviewer asks a second, sharper question when the first answer leaves a simpler option open. This is now shown in one fixture family, three times, not across a corpus.

## Adopted in the shipped reviewer

The `checkpoint` instructions now live in `packages/code-reviewer/agents/prompts/code_reviewer.ts` under "Structural decisions", and the structure methodology no longer implies severity decides merge readiness. Across the three runs after the rule was chosen, checkpoint beat the then-current reviewer each time: 16 vs 8 (holdout), 17 vs 10 (model author) and 12 vs 5 (follow-up). The harness refuses to add a structural arm on top of the shipped section; reproduce earlier arms from a commit before the adoption.

`node scripts/structure-eval.mjs --live --shipped` reruns the 12 follow-up reviews against the shipped prompt with no injection. Run with the adopted prompt before it was committed, it made 11 of 12 decisions correctly, using 98 requests and 924,835 reviewer tokens. The miss was one `arrays-literal` review. Its narrow author did not say the bridge parses only literal arrays, and the reviewer, without asking a second question, blocked on building the exports from one table. That proposal would have broken the bridge. Two `arrays-derived` reviews asked the second question and blocked correctly. The other `arrays-literal` review approved after one question. Those records name `eab359ca` as the reviewer revision because they ran from the working tree; `packages/` there matches `e248158a`.
