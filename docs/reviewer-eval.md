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
