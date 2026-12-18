# Code reviewer

An independent code reviewer for your Git repository. Ask your coding agent to "have my reviewer look at these changes". The reviewer reads the change on its own, asks the agent a few questions when an answer could change its conclusions, and returns a structured review.

It is a [Standard Agent](https://standardagentspec.com). Spindle exposes it to Codex, Claude Code and other MCP clients as one tool, so the same reviewer, with the same rules and model, works in each of them.

## Why a separate reviewer

The agent that wrote a change knows why it made each decision. That knowledge makes its own review anchored: it tends to confirm what it already believes. This reviewer starts without that history.

1. **Independent pass.** The reviewer sees only which change to review. It inspects the diff, the code around it, callers and tests, and records its findings before it hears any explanation.
2. **Interview.** It sends the host agent the questions it could not settle from the code. A question for the host is about the implementation. A question for the operator is a product or priority call, which the host relays to you.
3. **Reconciliation.** It resolves each preliminary finding. It keeps, revises or withdraws each one, and records whether evidence in the code or a claim from the host or operator decided it.

The tools enforce this order. The reviewer cannot ask a question before its assessment is recorded, cannot change that record afterwards, and cannot finish while a preliminary finding is unresolved.

## What it reviews

Pass one of these targets. Each call reviews a fixed snapshot of the content. If files change while you answer questions, the review still covers the snapshot and lists the paths that changed since.

| Input | Reviews |
| --- | --- |
| `{}` or `{"target":"worktree"}` | Uncommitted and untracked changes against `HEAD` |
| `{"target":"staged"}` | The index against `HEAD` |
| `{"target":"branch","base":"origin/main"}` | Everything since the merge base with `base`, including uncommitted work. `base` defaults to `origin/HEAD`. |
| `{"target":"commit","commit":"abc123"}` | One commit against its first parent |

The reviewer reads files through Git, so it works on any language. It does not change the project. It never writes to the working tree, the index or its shared files, refs or the repository's object store, including the modification times of objects already there. It runs no hook, filter, signature check or submodule diff the repository configures, ignores replace refs, and never fetches a missing object in a partial clone. Snapshot objects go to a private store under the system temporary directory, in a folder only your user can open.

Some content cannot be reviewed faithfully from a snapshot. The reviewer lists it in `reviewed.notReviewed` and says so in the review.

- **Submodules with uncommitted edits.** The superproject records only the submodule's commit.
- **Files that pass through a Git filter**, such as Git LFS. With the filters off, the working bytes are not what Git stores.

## Install with Spindle

The reviewer needs Git 2.31 or later and a Spindle build with interactive MCP tools. Register it in your [operator file](../../README.md#register-agent-tools), and route its model to a connection you control.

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
project = "/path/to/spindle-runtime/packages/code-reviewer"
agent = "code_reviewer"
config_id = "spindle.code_reviewer"
input = "structured"
completion = "interactive"
```

`config_id` is required. Through it Spindle tells the reviewer which repository to review. Then [start `spindle mcp` with a session directory and key](../../README.md#let-an-mcp-tool-ask-questions) from your client.

## Repository settings

A repository can commit `agents.toml` at its root.

```toml
[agents."spindle.code_reviewer"]
interview = false
```

| Setting | Effect |
| --- | --- |
| `interview` | `false` makes the reviewer finish without asking questions. The default is `true`. |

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
  "reviewed": { "target": { "target": "worktree" }, "base": "…", "head": "…", "files": 1, "skipped": [], "methodologies": ["correctness"] }
}
```

- `verdict` is `approve`, `approve_with_comments`, `request_changes` or `inconclusive`. The reviewer cannot approve while a `critical` or `high` finding stands.
- `origin` says whether the reviewer found an issue on its own (`independent`) or because of the interview (`interview`).
- `resolved` lists preliminary findings that the reviewer revised or withdrew, with the `basis` that decided it: `evidence`, `host_claim` or `operator_claim`.
- `reviewed.changedSinceReview` lists paths that changed after the snapshot.
- `reviewed.notReviewed` lists submodules and filtered files the review could not cover.
- A review that ends before finishing returns `status: "incomplete"` with a reason.

## Portability

The agent uses only `@standardagents/spec` APIs: tools, durable thread values and a stop tool. Spindle-specific behavior lives in the registration. Another runtime needs to supply three things.

- The `workspace` argument, an absolute path inside a Git work tree.
- A side A stop tool, `ask_host`, that returns its `turn` property as a batch of questions, and a way to send the answers back as one user message, `{"answers":[{"id":"…","answer":"…"}]}`.
- A model named `code_reviewer`. The definition here uses Spindle's `openaiCompatible` provider with the model ID `claude-opus-5-5`, so a Spindle operator routes that ID to their own connection.

## Methodologies

The reviewer loads review methodologies on demand from `methodologies/`, in the [Agent Skills](https://agentskills.io) format. Version 0.1 ships one, `correctness`, adapted from `ponytail-review` under the MIT License. See `methodologies/NOTICE.md`.

## Tests

Run `pnpm exec vitest run packages/code-reviewer` from the repository root. The tests start `spindle mcp`, register the reviewer as an operator would, and drive complete reviews against a scripted OpenAI-compatible endpoint on loopback. They make no paid model calls.
