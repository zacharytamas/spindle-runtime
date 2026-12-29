# Code reviewer

An independent code reviewer for your Git repository. Ask your coding agent to "have my reviewer look at these changes". The reviewer reads the change on its own, asks the agent a few questions when an answer could change its conclusions, and returns a structured review.

It is a [Standard Agent](https://standardagentspec.org/). Spindle exposes it to Codex, Claude Code and other MCP clients as one tool, so the same reviewer, with the same rules and model, works in each of them. To start, follow [Set it up](#set-it-up).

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

The reviewer reads files through Git, so it works on any language. It does not change the project. Every Git command that reads the change runs in a private Git directory that reads the repository's objects but no repository, user or system Git setting. The reviewer therefore runs no hook, filter, fsmonitor, textconv, external diff, pager or signature program, ignores replace refs, and never fetches a missing object in a partial clone. For each snapshot, the reviewer reads the few repository, user and system settings that change what `git add -A` records, and passes them to Git explicitly. Reading them runs nothing. Its private directories live under the system temporary directory, in a folder only your user can open. Each tool call removes the directories it made. A snapshot is removed once a complete or incomplete result is delivered, and kept while the reviewer can still retry a refused call. When a later snapshot starts, the reviewer removes abandoned snapshots older than a week.

Each tool call gives Git 120 seconds in total, shared by every Git command it runs. A command that runs past that limit or prints more than 64 MiB is stopped. Outside Windows, every process it started is stopped too, at once or, under `spindle mcp` and `spindle invoke`, when the call ends. The tool then returns an error that names the command. A very large repository, a slow network file system, or a FIFO in the work tree can stall Git. Retry once the file system responds, or review a commit instead. If the whole call is stopped first, for example by `--timeout`, a running Git command stops with it under `spindle mcp` and `spindle invoke`. Elsewhere, a cancelled review starts no further Git command, and one already running finishes or reaches the limit.

Git's `safe.directory` setting is read only from user and system config, which the commands that open the repository never see. A repository owned by another user is therefore refused.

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

## Set it up

You need Git 2.31 or later, Node 22.19.0 or later and an OpenAI-compatible endpoint that serves the reviewer's model. The steps below make no model call until your first review.

1. Install the reviewer and Spindle in a project directory of their own. That directory needs an empty `agents/` folder, because Spindle loads a project from it.

   ```sh
   mkdir -p ~/.local/share/spindle/code-reviewer/agents
   cd ~/.local/share/spindle/code-reviewer
   npm init -y
   npm install spindle-runtime standardagent-code-reviewer
   export PATH="$PWD/node_modules/.bin:$PATH"
   spindle --version
   ```

   The `PATH` change lasts for this shell only. To work from a clone of this repository instead, see [Run from a checkout](#run-from-a-checkout).

2. Register the reviewer and route its model. Create or edit your [operator file](../../README.md#configure-provider-connections) and add this registration. Spindle uses the file at the absolute path that `SPINDLE_CONFIG` names, then `$XDG_CONFIG_HOME/spindle/config.toml` when `XDG_CONFIG_HOME` is absolute, then `~/.config/spindle/config.toml`. Make sure your shell and your coding agent use the same file. Replace the URL, and replace `/home/you` with your home directory.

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

   - The route keeps the model ID, so your endpoint must accept `claude-opus-5-5` over the OpenAI chat completions protocol. The connection `type` must be `openai-compatible`. Spindle rejects an `anthropic` connection for this route.
   - `project` is the absolute path of the directory from step 1. An installed agent has a qualified name, its package name and agent name joined by `/`.
   - `config_id` is required. Through it Spindle tells the reviewer which repository to review and which table to read from an optional [`agents.toml`](#repository-settings) file.

   See [Configure provider connections](../../README.md#configure-provider-connections) and [Register agent tools](../../README.md#register-agent-tools) for every field.

3. Export `WORK_LLM_API_KEY` with your provider key in the shell that starts your coding agent. Keep the key out of configuration files. Then check the registration. None of these commands calls the model.

   ```sh
   spindle tools list
   spindle tools describe review_code --json
   spindle validate ~/.local/share/spindle/code-reviewer --routes
   ```

   `tools list` prints `review_code`. `tools describe` prints an input schema with the optional fields `changes`, `commit` and `base`. `validate --routes` prints one `routed` row for the reviewer's model through the `work` connection. Continue when its `CREDENTIALS` column says `configured`. It says `missing` when `WORK_LLM_API_KEY` is not set in that shell. This check does not contact the endpoint.

4. Create private session storage and an encryption key once. The reviewer asks questions across several calls, so Spindle saves each conversation in this directory and needs the key to open it. Keep the key outside the directory and back it up. This command refuses to overwrite an existing key.

   ```sh
   state="$HOME/.local/state/spindle"
   (umask 077 && mkdir -p "$state/sessions" && set -C && openssl rand -base64 32 > "$state/mcp.key")
   ```

   The server needs exactly one of `SPINDLE_ENCRYPTION_KEY_FILE` and `SPINDLE_ENCRYPTION_KEY`, and the same key on every restart. [Let an MCP tool ask questions](../../README.md#let-an-mcp-tool-ask-questions) describes the storage rules.

5. Connect your coding agent. Each `spindle mcp` process reviews one repository. Set `--workspace` to the repository root, because Spindle reads `agents.toml` only from that directory and never searches parent directories. Use absolute paths. Restart the server after you change the registration, the routes or the workspace.

   For Codex, add this to `~/.codex/config.toml`, or to `.codex/config.toml` in a [trusted project](https://developers.openai.com/codex/mcp). Codex passes only a short list of variables such as `HOME` and `PATH` to an MCP server, so `env_vars` forwards your provider key by name and `env` sets the key file. Codex stops waiting for a tool after 60 seconds by default, which is too short for a review. `tool_timeout_sec` sets that limit a little above Spindle's own 900 seconds.

   ```toml
   [mcp_servers.spindle]
   command = "/home/you/.local/share/spindle/code-reviewer/node_modules/.bin/spindle"
   args = [
     "mcp",
     "--workspace", "/path/to/your/repo",
     "--sessions-dir", "/home/you/.local/state/spindle/sessions",
     "--session-ttl", "86400",
   ]
   env_vars = ["WORK_LLM_API_KEY"]
   tool_timeout_sec = 930

   [mcp_servers.spindle.env]
   SPINDLE_ENCRYPTION_KEY_FILE = "/home/you/.local/state/spindle/mcp.key"
   ```

   For [Claude Code](https://code.claude.com/docs/en/mcp), save this JSON outside the repository as `$HOME/spindle-mcp.json`, so the review does not include it. From the repository, run `claude --mcp-config "$HOME/spindle-mcp.json"`. Claude Code passes its own environment to the server, including `WORK_LLM_API_KEY`.

   ```json
   {
     "mcpServers": {
       "spindle": {
         "command": "/home/you/.local/share/spindle/code-reviewer/node_modules/.bin/spindle",
         "args": [
           "mcp",
           "--workspace", "/path/to/your/repo",
           "--sessions-dir", "/home/you/.local/state/spindle/sessions",
           "--session-ttl", "86400"
         ],
         "env": { "SPINDLE_ENCRYPTION_KEY_FILE": "/home/you/.local/state/spindle/mcp.key" }
       }
     }
   }
   ```

   If you use a separate operator file, add `SPINDLE_CONFIG` with its absolute path to the server's environment. Start your coding agent from the repository and run `/mcp`. Check that the `spindle` server is connected and offers `review_code` and `spindle_answer`, next to any other tools you registered.

6. Ask for your first review. In the repository, make a change and say "Have my reviewer look at these changes." The agent calls `review_code` with `{}`. A review can take minutes, and it may come back with questions first. [Use it from your coding agent](#use-it-from-your-coding-agent) explains what happens next.

### Run from a checkout

To run the reviewer from a clone of this repository, use Node 22.19.0 or later and pnpm 12. These commands replace step 1.

```sh
pnpm install
pnpm build
spindle_root=$PWD
spindle() { node "$spindle_root/packages/runtime/dist/cli/main.js" "$@"; }
spindle --version
```

Then change three things in the later steps.

- In the registration, set `project` to the absolute path of `packages/code-reviewer` and `agent` to `code_reviewer`.
- In step 3, run `spindle validate "$spindle_root/packages/code-reviewer" --routes`.
- In the client configuration, set `command` to `node` and put the absolute path of `packages/runtime/dist/cli/main.js` first in `args`.

To run without a build, replace the `main.js` path with the two arguments `--conditions=spindle-source` and the absolute path of `packages/runtime/src/cli/main.ts`.

## Use it from your coding agent

Your coding agent calls `review_code` with the target and nothing else. You don't need to commit or stage first.

### Choose what to review

| You want to review | Input | You can say |
| --- | --- | --- |
| Your work as it stands, or `HEAD` when nothing is uncommitted | `{}` | "Have my reviewer look at these changes." |
| Uncommitted work only, with no fallback to `HEAD` | `{"changes":"uncommitted"}` | "Have my reviewer review my uncommitted changes." |
| Only what you staged for the next commit | `{"changes":"staged"}` | "Ask my reviewer to review my staged changes." |
| A commit you already made | `{"commit":"HEAD"}`, or a hash, branch or tag | "Ask my reviewer to review the last commit." |
| A whole branch before you open a pull request, plus uncommitted work | `{"base":"origin/main"}` | "Ask my reviewer to review this branch against origin/main." |

The default falls back to `HEAD` only when `HEAD` has a commit, what `git add -A` would record matches `HEAD`, and no file is withheld or needs a Git filter. Pass `{"changes":"uncommitted"}` when you want the uncommitted work even if it is empty. Fetch before a branch review, because the reviewer never fetches and `origin/main` is only as fresh as your last fetch. Pass at most one field. [What it reviews](#what-it-reviews) gives the exact comparison for each target.

### Keep the first pass blind

The reviewer forms its own view before it hears from the agent that wrote the change. The input has no field for a summary or a justification, and Spindle rejects unknown fields. The tool description tells the agent to pass only the target. Don't ask your agent to explain the change to the reviewer. Save context about intent for the reviewer's questions. The reviewer must save its findings with its `record_assessment` tool before it can ask anything, and nothing can change that record afterwards.

### Answer the reviewer's questions

When the reviewer needs something the code cannot tell it, the call returns `status: "needs_input"` with a `continuation` and up to five questions. Your agent calls `spindle_answer` with that `continuation` and one nonblank answer for each question ID. A reply can bring another round, up to the repository's [`max_rounds`](#repository-settings), which defaults to 2. The final reply has `status: "completed"` and the review in `result`.

Each question starts with a bracketed label that names who should answer.

- `[For you, the implementing agent. …]` The agent answers from its own work. When it does not know, it answers `unknown:` followed by the reason.
- `[For the human operator. …]` These are product, priority or risk-acceptance calls, at most two per round. The agent must ask you and relay your words with the prefix `Operator:`. If it cannot reach you, it answers `unavailable`. If you don't know, it answers `Operator: unknown:` followed by the reason. It must never answer for you.

`spindle_answer` refuses a blank answer. An answer of `unknown` or `unavailable` settles nothing. An answer can never withdraw a defect. If you accept a defect's risk, the finding stays and your answer is recorded with it.

Files you edit while you answer do not change what is reviewed, because the target was fixed when the review started. For uncommitted and branch reviews, those edits appear in `reviewed.changedSince`. For a staged review, only changes you stage appear there.

If a `spindle_answer` reply is lost or returns `in_progress`, retry with the same continuation and answers. [Retrying an answer](../../docs/design/workspace-settings.md#retrying-an-answer) explains each retry code. A lost initial `review_code` reply cannot be recovered, and calling `review_code` again starts a new review. Each question expires after the `--session-ttl` interval.

### Watch a review from the shell

Your coding agent does not see progress while an MCP tool runs. [Run it with `spindle invoke review_code --jsonl`](../../README.md#follow-a-run-from-the-shell) to see which files the reviewer is reading as it works. It needs the same `--sessions-dir`, `--session-ttl` and encryption key as `spindle mcp`. The lines never say what it suspects, searches for or has found, because your coding agent may have written the change. To have your agent run the review this way and tell you what the reviewer is reading, install the [`spindle-agents` skill](../../skills/spindle-agents/SKILL.md).

## Repository settings

A repository can commit `agents.toml` at its root. Spindle reads it from the `--workspace` directory once when a review starts. An invalid value or an unknown key makes Spindle refuse the review before the reviewer starts. Over MCP the host sees a generic `invalid_config` error that does not name the setting, so check `agents.toml` against the table below.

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

### Read a result

Spindle returns the review in `result` of a `status: "completed"` reply. Check `result.status` first. A `complete` review has a verdict. An `incomplete` review has none, so read its `reason` and treat any preliminary findings as leads to verify.

| Verdict | Next step |
| --- | --- |
| `approve` | Only low findings stand, or none, and every readable file was read in full. |
| `approve_with_comments` | Only medium or low findings stand, or none, and every readable file was read in full. Read the findings before you merge. |
| `request_changes` | At least one finding calls for a change. It can have any severity. Fix it and start a new review, or record why you accept the risk. |
| `inconclusive` | The reviewer could not decide. It is not an approval. Read `summary` and `uncertainties`. |

In a complete review, findings are sorted from `critical` to `low`. Each has a location, a concrete claim and the evidence for it. Check the claim at that location before you act on it. `uncertainties` lists what the reviewer could not verify, whatever the verdict.

Then check coverage.

- Compare `reviewed.coverage.inspected` with `readable`. An approval requires every readable diff to be read in full before the independent assessment.
- `reviewed.coverage.partial` lists diffs read only in part. Once the reviewer has recorded its assessment, those files also appear in `reviewed.skipped`, which gives a reason for each coverage gap and lists files that a Git filter such as Git LFS would rewrite.
- `reviewed.coverage.unsupported` lists binary changes, and `reviewed.withheld` lists files with credential-like names. The reviewer read neither, and it can still approve when it read every readable file in full. Check them yourself.
- `reviewed.changedSince` lists files that differ in your checkout from what was reviewed. Those edits were not reviewed, so start a new review to cover them. A staged review compares only the staged changes. A commit review always reports an empty list without looking at the checkout. `null` means the reviewer could not compare, for example because the checkout is gone. Treat `null` as unknown, not as unchanged.

For an incomplete review, fix what `reason` names and start a new review. If `truncated` is present, some text or items were cut to fit the result size, not withdrawn. [Incomplete results](#incomplete-results) lists every field.

### Fields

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
- `interview` lists the questions and answers, as in a complete result. `answer` is `null` for a question that got no answer. The list is empty when there were no questions.
- `reviewed` appears only once the target was fixed. It has the same fields as a complete result, including `coverage`, `skipped`, `withheld`, `methodologies` and `changedSince`.
- `truncated` appears when long text or lists were shortened to keep the result under 512 KiB. It reports the counts as `{ "texts": 2, "items": 1 }`, or as `{ "result": true }` when the result was cut down to `status`, `reason` and `truncated` only.

## Troubleshooting

Over MCP, Spindle reports a failure as a short code and message without provider details. Start with the commands in [step 3](#set-it-up), which need no model call.

| Symptom | Fix |
| --- | --- |
| The client shows the server as failed, and running the same command in a terminal prints `Interactive tools need --sessions-dir with an absolute path to a private directory.` | Pass `--sessions-dir` and `--session-ttl` in `args`. `spindle invoke` needs both too. |
| `the encryption key cannot be used: a file database needs SPINDLE_ENCRYPTION_KEY or SPINDLE_ENCRYPTION_KEY_FILE` | Set `SPINDLE_ENCRYPTION_KEY_FILE` in the server's `env`. A variable exported in your shell does not reach a Codex server unless `env_vars` names it. |
| `--sessions-dir must be a private directory owned by this user. Use mode 0700 and avoid symbolic links.` | Run `chmod 700` on the directory, and give its real path rather than a symlink. |
| `tools.review_code: project must be an absolute path` | Write the full path in `project`, without `~`. |
| `routes[0]: providers.work does not speak the openai_compatible protocol` | Set `type = "openai-compatible"` on the connection. |
| A Codex call fails after about 60 seconds | Set `tool_timeout_sec` above Spindle's limit, which is 900 seconds unless you pass `--timeout`. |
| `timeout: The invocation exceeded its deadline.` | Pass a larger `--timeout` in `args`, raise `tool_timeout_sec` above it, and restart the server. |
| `Cannot resolve the registered agent` from `spindle tools describe` | Set `agent` to `standardagent-code-reviewer/code_reviewer` for the npm package, or to `code_reviewer` for a checkout. |
| `failed: The invocation failed.` | Run `spindle validate ~/.local/share/spindle/code-reviewer --routes` and confirm that the `CREDENTIALS` column says `configured`, or `none` for an endpoint without a key. Make sure the key variable reaches the server, and that the endpoint accepts `claude-opus-5-5`. |
| `invalid_config: Cannot load the registered agent or its settings.` | Run `spindle tools describe review_code --json` to confirm that the project loads. Then check `agents.toml` against [Repository settings](#repository-settings). Malformed TOML, an unknown key or an out-of-range value refuses every review. |
| `No workspace was bound to this review. The host must supply the repository path.` | Add `config_id = "spindle.code_reviewer"` to the registration and restart the server. |
| `fatal: not a git repository` | Point `--workspace` at the repository root and restart the server. |
| `Cannot find the merge base`, or `shares no history with HEAD` | Fetch more history in a shallow clone, or name a base on the same history. |
| `A branch review needs a commit at HEAD, and HEAD has no commit yet.` | Omit `base` to review the uncommitted work. |
| `The reviewer cannot snapshot a sparse checkout or sparse index. Review a commit instead.` | Commit the change and pass `commit`. |
| `This review's snapshot is gone` | Start a new review. |
| `git … did not finish within 120 seconds` | Retry once the file system responds, or review a commit instead. A very large repository, a network file system or a FIFO in the work tree can stall Git. |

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
