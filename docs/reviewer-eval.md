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
