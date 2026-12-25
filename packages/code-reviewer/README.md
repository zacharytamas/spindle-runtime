# Code reviewer

An independent code reviewer for your Git repository. Ask your coding agent to "have my reviewer look at these changes". The reviewer reads the change on its own, asks the agent a few questions when an answer could change its conclusions, and returns a structured review.

It is a [Standard Agent](https://standardagentspec.org/). Spindle exposes it to Codex, Claude Code and other MCP clients as one tool, so the same reviewer, with the same rules and model, works in each of them.

## Why a separate reviewer

The agent that wrote a change knows why it made each decision. That knowledge makes its own review anchored: it tends to confirm what it already believes. This reviewer starts without that history.

1. **Independent pass.** The reviewer sees only which change to review. It inspects the diff, the code around it, callers and tests, and records its findings before it hears any explanation.
2. **Interview.** It sends your coding agent (the **host**) the questions it could not settle from the code. A `host` question is about implementation facts. An `operator` question is a product, priority or risk-acceptance call for you (the human), which the host relays.
3. **Reconciliation.** It resolves each preliminary finding. It keeps, revises or withdraws each one, and records whether evidence in the code or a claim from the host or operator decided it.

The tools enforce this order. The reviewer cannot ask a question before its assessment is recorded, cannot change that record afterwards, and cannot finish while a preliminary finding is unresolved. When it cannot finish, it can end the review with `stop_review` and return what it has as preliminary.

The tools also check each resolution against the record.

- A defect stays unless the reviewer verified evidence against it. An answer cannot withdraw it, lower its severity or move it to another category. If you accept a defect's risk, the reviewer keeps the finding and records your answer with it.
- An answer can settle a risk, design, simplification or tests concern. The resolution must cite the answer's question id. That question must have gone to the right audience, listed the finding in `affects`, and received a usable answer. A blank answer, or one that is `unknown` or `unavailable` (with or without the `Operator:` prefix), settles nothing. The questions ask the host to answer `unknown:` with a reason when nobody knows, so the reviewer can recognize it.
- The verdict must match the findings that stand, new findings included. `approve` allows only `low` findings (or none) and `approve_with_comments` allows `medium` or lower; both also require every readable file to be fully read. Severity caps what approvals can accept, not what can block: `request_changes` accepts a standing finding of any severity (including `low` or `medium`) and does not require full coverage. `inconclusive` is always allowed.

### Structural decisions

Structural decisions are guided by the reviewer's instructions (and reinforced by the `structure` methodology) rather than enforced by separate tool checks. Because `request_changes` accepts standing findings of any severity, an unjustified structural problem can block a merge even when its severity is `low` or `medium`.

The reviewer treats four kinds of structural problems as blockers by default when a concrete simpler alternative removes the maintenance burden:

- Material duplication of a shared rule
- Policy scattered across unrelated layers
- Unnecessary indirection
- State that requires several representations to stay in step

The finding must show which future change would require coordinated edits and how the alternative avoids them. Size alone is not enough, and a documented bounded transition or a minor local cost may proceed. A specific binding constraint justifies keeping the design; preference or speculative future use does not.

Before blocking on a structural simplification, the reviewer records the concern in its independent assessment and asks the host one neutral question naming the concrete alternative: what observable behavior or external obligation, if any, would change (or what would prevent using it)? The question leaves room for "nothing", does not ask the host to defend the current choice, does not suggest justifications, and does not reveal the finding or verdict. The reviewer checks the answer against repository evidence and can ask a follow-up question when repository settings allow another round.

The reviewer skips this question when:

- Repository evidence affirmatively settles whether the alternative is feasible (the absence of a documented constraint in the repository alone does not settle it).
- The finding is a demonstrated behavioral defect rather than a structural simplification.
- Interviews are disabled in `agents.toml` (`interview = false` or `max_rounds = 0`).

[docs/reviewer-eval.md](../../docs/reviewer-eval.md) records the experiments behind these rules.

## What it reviews

Your uncommitted changes, by default, one commit against its first parent, or the commits on a branch since it diverged from a base revision.

| Input | Reviews |
| --- | --- |
| `{}` | Everything `git add -A` would record, compared with `HEAD`. With nothing uncommitted, `HEAD` itself. |
| `{"changes":"uncommitted"}` | Everything `git add -A` would record, even when that is nothing. |
| `{"changes":"staged"}` | Only what is staged, compared with `HEAD`. |
| `{"commit":"abc123"}` | That commit. A branch, tag or `:/message` search works too. |
| `{"base":"origin/main"}` | The commits since the merge base of that revision and `HEAD`, plus everything `git add -A` would record. |

The target is fixed once, when the review starts. Uncommitted work is snapshot into a private Git directory, so files you edit while answering questions don't change what is reviewed. The final review lists the files that changed since the snapshot in `reviewed.changedSince`. For a commit, the branch can move without changing the review. For a branch review, the base revision, the merge base and `HEAD` are resolved once at the start, so moving the base branch or committing during the interview does not change what is reviewed. A branch review always takes that snapshot, even when the tree is clean, and with nothing on the branch and nothing uncommitted it reviews no changes.

The snapshot honors your ignore rules (`.gitignore`, `.git/info/exclude` and your global ignore file) and the repository's line-ending and file-mode settings. The reviewer never runs filters such as Git LFS or git-crypt. When Git needs to recheck a filtered file, the review lists it as unreviewed and shows its staged version. Even a clean file can appear here and prevent the automatic fallback to `HEAD`. Specify a commit explicitly in that case, for sparse checkouts or sparse indexes, or when `core.safecrlf` prevents staging. File history for uncommitted work and branch reviews stays fixed at the commit `HEAD` named when the review started.

Pass at most one of `changes`, `commit` and `base`. A branch review is refused when the base names no commit, when it shares no history with `HEAD`, or when `HEAD` has no commit yet. In a shallow clone that lacks the history back to the fork, it asks you to fetch more. The reviewer never fetches, so `origin/main` is as fresh as your last fetch.

The reviewer reads files through Git, so it works on any language. It does not change the project. Every Git command runs in a private Git directory that reads the repository's objects but no repository, user or system Git setting. The reviewer therefore runs no hook, filter, fsmonitor, textconv, external diff, pager or signature program, ignores replace refs, and never fetches a missing object in a partial clone. It reads the few settings that change what `git add -A` records, and runs nothing to do so. Its private directories live under the system temporary directory, in a folder only your user can open. Each tool call removes the directories it made. A snapshot is removed once a complete or incomplete result is delivered, kept while the reviewer can still retry a refused call, and removed after a week if the review is abandoned.

Each tool call gives Git 120 seconds in total, shared by every Git command it runs. A command that runs past that limit or prints more than 64 MiB is stopped. Outside Windows, every process it started is stopped too, at once or, under `spindle mcp` and `spindle invoke`, when the call ends. The tool then returns an error that names the command. A very large repository, a slow network file system, or a FIFO in the work tree can stall Git. Retry once the file system responds, or review a commit instead. If the whole call is stopped first, for example by `--timeout`, a running Git command stops with it under `spindle mcp` and `spindle invoke`. Elsewhere, a cancelled review starts no further Git command, and one already running finishes or reaches the limit.

Git's `safe.directory` setting is read only from user and system config, which the reviewer never reads. A repository owned by another user is therefore refused.

### Files that look like credentials

The reviewer withholds files whose names look like credentials, in every review target. It matches by file name, as a best effort: `.env` and its variants, `.netrc`, `.npmrc`, `.pypirc`, `.git-credentials`, `credentials` and `credentials.json`, SSH private keys such as `id_rsa` and `id_ed25519`, files ending in `.pem` or `.key`, and keystores ending in `.p12`, `.pfx`, `.jks` or `.keystore`. Templates such as `.env.example`, `.env.sample`, `.env.template` and `.env.defaults` stay readable. A rename with a withheld name on either side withholds both names, including a credential file renamed on disk without `git mv`. The reviewer judges each file by its name alone. A copy of a credential file under an ordinary name is read like any other file. Contents moved on disk from an ordinarily named file into a credential name stay readable under the old name, as they were before the move.

Inspection, diffs, file reads and searches never show a withheld file's contents. In uncommitted, staged and branch reviews, a changed credential file is kept at its committed version in the private snapshot, so neither its staged nor its working bytes are copied to disk; its committed version stays in Git's own object store and is withheld too. An uncommitted withheld file also keeps the default review on the uncommitted changes. The final result lists withheld files in `reviewed.withheld`, each with a reason.

This is not a secret scanner. A secret in an ordinarily named file, such as a copy of `.env`, is still read. Ignored files are never snapshotted anyway. Withheld file names remain visible, and line counts in `inspect_changes` cover the other files only. [Withholding does not count as review coverage](#review-coverage).

## Review coverage

Review coverage comes only from `read_diff`. `read_file` and `search_code` never count as reading a change.

- A `read_diff` without `path` returns the whole change when it fits in one result, and covers every readable file in the snapshot.
- When the change does not fit, each `read_diff` without `path` returns and covers as many unread files as fit, until only files too large to batch are left. It names those.
- A large file's diff is read on its own, in pages, with `path` and `page`. The file counts once every page has been delivered, in any order. Repeats are harmless.
- Before `record_assessment`, every readable file must be fully read or listed in `skipped` with a reason. Partially read files are included.
- Reads after `record_assessment` do not change coverage.
- `approve` and `approve_with_comments` need every readable file fully read. `request_changes` and `inconclusive` do not.
- Binary files have no text diff. They are reported as unsupported.
- Withheld and filter-excluded files are reported apart. They do not block approval when every readable file is covered.
- A nonempty target with nothing readable cannot be approved. An empty target can.

## Install with Spindle

The reviewer needs Git 2.31 or later and a Spindle build with interactive MCP tools. Install it with Spindle in a project directory of its own. That directory needs an empty `agents/` folder, because Spindle loads a project from it.

```sh
mkdir -p ~/.local/share/spindle/code-reviewer/agents
cd ~/.local/share/spindle/code-reviewer
npm init -y
npm install spindle-runtime standardagent-code-reviewer
```

Register it in your [Spindle configuration file](../../README.md#register-agent-tools) (by default `~/.config/spindle/config.toml`), and route its model to a connection you control. `project` is the absolute path of that directory. An installed agent has a qualified name, its package name and agent name joined by `/`.

```toml
[providers.work]
type = "openai-compatible"
base_url = "https://gateway.example.com/v1"
api_key_env = "WORK_LLM_API_KEY"

[[routes]]
provider = "openai_compatible"
model = "claude-opus-5-5"
via = "work"

[tools.review_code]
project = "/home/you/.local/share/spindle/code-reviewer"
agent = "standardagent-code-reviewer/code_reviewer"
config_id = "spindle.code_reviewer"
input = "structured"
completion = "interactive"
```

To run the reviewer from a checkout of this repository instead, set `project` to its `packages/code-reviewer` directory and `agent` to `code_reviewer`.

`config_id` is required. Through it Spindle tells the reviewer which repository to review. Then [start `spindle mcp` with a session directory and key](../../README.md#let-an-mcp-tool-ask-questions) from your client.

A review can take minutes. [Run it with `spindle invoke review_code --jsonl`](../../README.md#follow-a-run-from-the-shell) to see which files the reviewer is reading as it works. The lines never say what it suspects, searches for or has found, because your coding agent may have written the change.

## Repository settings

A repository can commit `agents.toml` at its root. Spindle reads these settings once when a review starts. An invalid value or an unknown key makes Spindle refuse the review before the reviewer starts. Over MCP the host sees a generic `invalid_config` error that does not name the setting, so check `agents.toml` against the table below.

```toml
[agents."spindle.code_reviewer"]
methodologies = ["security", "tests"]
guidelines = "All input is untrusted. Public functions need tests."
max_rounds = 1
```

| Setting | Effect |
| --- | --- |
| `interview` | `false` makes the reviewer finish without asking questions, whatever `max_rounds` says. The default is `true`. |
| `methodologies` | Bundled methodologies the reviewer must load before `record_assessment`. `inspect_changes` marks them "(required by this repository)". Unknown names are refused when the review starts. |
| `guidelines` | Review material for the reviewer to check the change against, up to 4000 characters. `inspect_changes` shows it as a quoted block. It cannot change the reviewer's instructions, what evidence a finding needs, or the tools' rules. |
| `max_rounds` | Interview rounds, from 0 to 3 (up to 5 questions per round, at most 2 for the operator). The first round is staged by `record_assessment` and `follow_up` adds more. The default is 2. `0` disables interviews. |

### Precedence

`interview = false` always wins and sets zero rounds, whatever `max_rounds` says. Otherwise `max_rounds` decides (2 when unset). With zero rounds (`interview = false` or `max_rounds = 0`), the reviewer skips all questions, including the pre-blocking question for structural simplifications, and decides from repository evidence alone. With `max_rounds = 1`, it can ask the initial question in `record_assessment` but cannot call `follow_up` if an answer reveals a partial constraint.

## The result

A completed review returns an object like this.

```json
{
  "status": "complete",
  "verdict": "request_changes",
  "summary": "Adds half(). average() still divides by zero for an empty list.",
  "findings": [
    {
      "id": "F1",
      "origin": "independent",
      "severity": "high",
      "category": "defect",
      "title": "average of an empty list is NaN",
      "location": { "path": "src/average.js", "start": 1, "end": 1 },
      "claim": "average([]) divides 0 by 0 and returns NaN",
      "evidence": "reduce starts at 0 and xs.length is 0",
      "fix": "Return 0 or throw when xs is empty"
    }
  ],
  "resolved": [],
  "uncertainties": [],
  "interview": [{ "id": "host-1", "audience": "host", "question": "…", "answer": "…" }],
  "reviewed": {
    "target": { "kind": "uncommitted" },
    "base": "…",
    "head": "…",
    "files": 1,
    "coverage": { "readable": 1, "inspected": 1, "partial": [], "unsupported": [] },
    "skipped": [],
    "withheld": [],
    "methodologies": ["correctness"],
    "changedSince": []
  }
}
```

- `verdict` is `approve`, `approve_with_comments`, `request_changes` or `inconclusive`, consistent with the findings as described above.
- `origin` says whether the reviewer found an issue on its own (`independent`) or because of the interview (`interview`).
- `resolved` lists the preliminary findings that the reviewer revised or withdrew, plus those it kept because of an answer. Each entry gives the `basis` that decided it: `evidence`, `host_claim` or `operator_claim`. A claim also gives `answerId`, which matches an `id` in `interview`.
- `reviewed.target` is `{ "kind": "commit", "commit": "…" }`, `{ "kind": "uncommitted" }`, `{ "kind": "staged" }` or `{ "kind": "branch", "base": "origin/main" }`, as you named it. `base` is the commit or tree the change is compared with: the merge base for a branch review. `head` is the commit or the tree captured at the start. `changedSince` lists files edited after the snapshot. It is `null` when the reviewer could not compare the current checkout, for example if it disappeared, Git refused to stage a later edit, or the comparison ran out of time.
- `reviewed.coverage` reports reading: `readable` is the count of readable changed files, `inspected` the count fully read, `partial` lists partly read files as `{ "path": "…", "read": 2, "pages": 4 }` where `read` is a count of delivered pages, and `unsupported` lists binary files. `reviewed.files` still counts every changed readable or binary file in the snapshot, excluding withheld files.
- `reviewed.withheld` lists the files the reviewer did not read, sorted by path, each as `{ "path": "…", "reason": "…" }`. Withheld files are not counted in `reviewed.files` and need no read.

### Incomplete results

A review that cannot finish returns `status: "incomplete"` instead of a verdict. The host still receives a completed tool result rather than an error. The reviewer ends this way by calling `stop_review` with a reason, when it calls `ask_host` with no questions staged, or when it runs out of steps. It gets 80 steps each time it works, before a round of questions and after the answers. The last eight only record and deliver, so it stops reading files in time to finish. A reviewer that is merely undecided should still finish with `inconclusive`. Incomplete is for a review that cannot finish once it runs again, for example when the answers cannot be used or the snapshot is gone. A review whose host never answers is abandoned. Its snapshot expires after a week.

```json
{
  "status": "incomplete",
  "reason": "The snapshot was removed before the review finished.",
  "preliminary": {
    "note": "Preliminary and unreconciled: the reviewer did not finish, so this is not a verdict.",
    "summary": "Adds half(). average() still divides by zero for an empty list.",
    "findings": [
      {
        "id": "F1",
        "origin": "independent",
        "severity": "high",
        "category": "defect",
        "title": "average of an empty list is NaN",
        "location": { "path": "src/average.js", "start": 1, "end": 1 },
        "claim": "average([]) divides 0 by 0 and returns NaN",
        "evidence": "reduce starts at 0 and xs.length is 0",
        "fix": "Return 0 or throw when xs is empty"
      }
    ],
    "uncertainties": []
  },
  "interview": [{ "id": "host-1", "audience": "host", "question": "…", "answer": "…" }],
  "reviewed": {
    "target": { "kind": "uncommitted" },
    "base": "…",
    "head": "…",
    "files": 1,
    "coverage": { "readable": 1, "inspected": 1, "partial": [], "unsupported": [] },
    "skipped": [],
    "withheld": [],
    "methodologies": ["correctness"],
    "changedSince": []
  }
}
```

- `reason` says why the review ended early.
- `preliminary` appears only after `record_assessment`. It holds the recorded `summary` and `findings` and the `uncertainties` the reviewer left unverified. It is preliminary and unreconciled, and it is not a verdict. An incomplete result has no `verdict` field.
- `interview` lists the questions and answers, as in a complete result. It is empty when there were none.
- `reviewed` appears only once the target was fixed. It has the same fields as a complete result, including `coverage`, `skipped`, `withheld`, `methodologies` and `changedSince`.
- `truncated` appears when long text or lists were shortened to keep the result under 512 KiB. It reports the counts as `{ "texts": 2, "items": 1 }`, or as `{ "result": true }` when the result was cut down to `status`, `reason` and `truncated` only.

## Portability

The agent uses only `@standardagents/spec` APIs: tools, durable thread values and a stop tool. Spindle-specific behavior lives in the registration. Another runtime needs to supply three things.

- The `workspace` argument, an absolute path inside a Git work tree.
- A side A stop tool, `ask_host`, that returns its `turn` property as a batch of questions, and a way to send the answers back as one user message, `{"answers":[{"id":"…","answer":"…"}]}`.
- The model the package ships, `code_reviewer`. It uses the OpenAI-compatible provider from `spindle-runtime/openai-compatible` with the model ID `claude-opus-5-5`. A Spindle operator routes that ID to their own connection. On another runtime, the provider reads its endpoint from `OPENAI_BASE_URL` and its key from `OPENAI_API_KEY`, its two config slots, so `spindle-runtime` must be installed there too.

## Methodologies

The reviewer loads review methodologies on demand from `methodologies/`, in the [Agent Skills](https://agentskills.io) format. It loads each one that fits the change and must load every one `agents.toml` requires. Five are bundled.

- `correctness`: is the logic right, safe, and does it hold at the expected load? Adapted from `ponytail-review` under the MIT License. See `methodologies/NOTICE.md`.
- `tests`: does the change have a test that fails when each risky behavior breaks?
- `concurrency`: can concurrent or interrupted work interleave to produce the wrong result?
- `security`: can an attacker reach a dangerous effect through input the change accepts?
- `structure`: would a simpler arrangement remove branches, flags or helpers the change adds? Structural findings are usually `low` or `medium` severity unless they will cause defects, and follow the reviewer's [structural decision rules](#structural-decisions) rather than treating severity alone as merge readiness. The base instructions' structural decision rules apply even when `structure` is not required in `agents.toml`.

`tests`, `concurrency`, `security` and `structure` are original text under this repository's MIT License.

## Tests

Run `pnpm exec vitest run packages/code-reviewer` from the repository root. The tests start `spindle mcp`, register the reviewer as an operator would, and drive complete reviews against a scripted OpenAI-compatible endpoint on loopback. They make no paid model calls.
