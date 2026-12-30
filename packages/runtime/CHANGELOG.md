# spindle-runtime

## 0.5.1

### Patch Changes

- 03b884f: `state.writeFile` now refuses a transferred `ArrayBuffer`, or a view of one, with `InvalidArguments` instead of an untyped `TypeError`.
- 03b884f: Stop an open file stream when its file moves, even if the file, or another copy of its bytes, is back at the same path by the next read. This covers `state.readFileStream` and the file download route. The first open of a database adds one column to its `files` table.
- 2c2b4e6: Work around a Node 24 bug that could end the Spindle process with `SIGSEGV` or `SIGTRAP` while it generated types or ran sandboxed code. Spindle now turns off V8's WebAssembly code cleanup on Node 24. Other Node versions and Bun are unchanged.

## 0.5.0

### Minor Changes

- 1e7dad7: Add `spindle add <package>`, which installs an agent package from npm and registers it. It routes the agent's models through a provider connection, creates the session directory and encryption key that interactive tools need, and prints the settings for Codex and Claude Code. Use `--dry-run` to see the changes first. A package supports it by declaring `spindle.tools` in its `package.json`.

## 0.4.2

### Patch Changes

- f045c54: Give `spindle invoke`, `spindle mcp` and `spindle tools describe` 15 minutes by default instead of 5, because an agent such as the code reviewer can need longer than 5 on a large change. An agent that hangs is also stopped later. Pass `--timeout 300` to keep the old limit. Your MCP client can have a shorter limit of its own, such as `tool_timeout_sec` in Codex.
- 7b82a1c: Apply `spindle serve --hook-timeout` to the hooks that run inside a request, such as the creation hooks of a thread that `POST /threads` makes. They used to keep the default limit of 30 seconds.
- 7b82a1c: Run every tool call from an OpenAI-compatible endpoint that omits tool call IDs or sends empty ones. Calls that ended up with the same ID used to be lost.

## 0.4.1

### Patch Changes

- a516cc8: Let Ctrl-C stop or abort a `spindle chat` run while a pager or pipe is slow to read its output. If the output is still stuck, one more Ctrl-C ends the chat. SIGTERM also ends any command whose output is stuck. When a signal ends a command, Spindle waits at most 500 ms for a stuck reader and then drops the output that it has not read.
- 6c8449b: Deliver messages that were stored before a `state.emit` event ahead of that event on the thread's stream.
- 255bb95: Keep `req.signal` working on Node while an endpoint streams its response. The signal could stop firing after garbage collection, so a handler's abort listener sometimes never ran at the deadline or when the client left.
- d8f8699: Report `outcome_unknown` when the worker that took a set of answers has died and another process now has its PID. A retry used to answer `in_progress` until that process exited. This applies on macOS and Linux, to answers accepted from this version on.
- 617ffef: Stop a running Git command when Spindle stops the review, for example at `spindle mcp --timeout`. Before, Git could keep running on its own. Tools can read `SPINDLE_WORKER_GROUP` to learn that Spindle ends their process group with the call.
- 99920cd: Show the question a child agent asked when `spindle run`, `send` or `chat` prompts for your answer. If another process edits that question while you type, Spindle asks again instead of sending your answer.
- cd98ad1: Keep a stopped thread's queued work held when its run ends while Ctrl-C is still being recorded. In that case the stopping process could still start a child on the held tree.
- 86b7832: Mask the rest of a secret that is first classified while a reply is streaming, even when its beginning has already been sent.
- cdfbf62: End an invocation worker when `spindle mcp` or `spindle invoke` is killed, even while a tool blocks the worker. On macOS and Linux, processes that the worker's tools started now end with it unless a tool detached them.

## 0.4.0

### Minor Changes

- f9a58c7: Add `spindle invoke --jsonl`, which prints progress lines while an agent works and then its result. Agents can write their own lines with `state.emit("spindle.progress", text)`. Use `--progress-interval` to space them out. `spindle invoke` now also runs interactive tools and answers their questions with the alias `spindle_answer`.

### Patch Changes

- 356443f: Speed up model requests on long conversations by reusing secret redaction rules and skipping request copies when no observer is listening. Keep fallback messages isolated from edits made by earlier providers.
- f9a58c7: Tell MCP clients to say what an interactive specialist asked and how they will answer before they call `spindle_answer`.

## 0.3.0

### Minor Changes

- 36c19ec: `spindle mcp` now negotiates MCP revisions `2024-11-05`, `2025-03-26`, `2025-06-18`, and `2025-11-25`. If your client only supports the `2024-10-07` draft, upgrade it before updating Spindle. Use `2025-06-18` or `2025-11-25` for structured interactive results. Older revisions receive the same JSON as text.
- ff11e4e: Import the OpenAI-compatible provider from `spindle-runtime/openai-compatible`. A packaged agent can use it without loading the rest of the runtime, and it is the same factory as the root export, so `[[routes]]` still apply.

## 0.2.1

### Patch Changes

- bf23757: Add internal support for answering a pending batch of questions on the original agent session. Spindle accepts a complete batch once and saves the result and any next question together. MCP registration will follow separately.
- 7c98df6: Ignore non-decimal numeric `Retry-After` headers such as `0x10` and `1e3`. HTTP dates and decimal seconds, including fractions, still work.
- ecd23bc: Store each interactive question round in the conversation's SQLite database. Only one worker can accept a batch of answers, and only while the root's message history is unchanged. Spindle saves the response and any next question in one transaction so a restart cannot leave them out of sync.
- 4f9ece9: Register a specialist with `completion = "interactive"` to let MCP callers answer questions across calls and server restarts. Start `spindle mcp` with a private `--sessions-dir`, a `--session-ttl` in seconds and a database encryption key. Use `spindle_answer` to continue the conversation or recover a saved reply.
- 7c98df6: Honor `reasoning.exclude` for scripted responses and explicit chunks in both `stream` and `generate`.
- b3100ba: Add internal MCP support for specialists that ask questions across calls. The adapter returns structured results and accepts answers through a shared `spindle_answer` tool. Operator configuration remains unchanged.
- e781f6d: Add internal validation for interactive agent turns. Spindle distinguishes a request for input from a completed JSON result and matches each answer to its question by ID. Existing MCP tools keep their current behavior.
- d0f5c5f: Run each interactive start or answer in a separate worker. The host validates the reply and waits for the worker to exit before returning, so no worker stays open between questions.
- cf6d196: Track transactions through the safe SQL client and clear the transaction marker before running post-commit callbacks.
- a47f164: Mask the full span of overlapping secrets in stored and streamed text. Keep masking short assignments when another transferred value hides the variable name.
- f7d0382: Add private SQLite storage for interactive agent conversations. A fresh worker can reopen the same database using a sealed continuation. Spindle checks the tool registration, project, workspace, and database file identity before returning the store.
- 0b7f0ee: Let internal callers retry the same answers to recover a saved response, including its original continuation. Spindle reports when work is still in progress, the outcome is unknown, or the answers conflict. A retry never sends accepted answers to the agent again.
- 562a493: Encrypt pending bootstrap inputs and validated arguments before writing them to SQLite. Check the proposed child tree in memory so rejected creates and request lookups leave no provisional child data in the write-ahead log.
  
  Stop older writers before upgrading. The first open uses the existing key to migrate pending requests, rebuilds the database with `VACUUM`, and truncates the write-ahead log. Allow time and disk space for this step. To roll back, restore a protected pre-upgrade backup with the older runtime.
- cd8cbeb: Skip create and update hooks that have yet to start when the writer's handle expires.
- 9657f78: Add internal support for starting an interactive invocation. The first turn can return a final JSON object or save questions and the open session before returning a continuation. MCP registration for interactive agents will follow separately.

## 0.2.0

### Minor Changes

- 7d00209: Run a registered agent with `spindle invoke <alias> -m "your question"`. Select a workspace with `--workspace`, set a deadline with `--timeout`, or request a machine-readable answer with `--json`. Agents that opt in through `config_id` receive project settings from the workspace's `agents.toml`.
- 9ba8e7a: Run `spindle mcp --workspace /path/to/repo` to expose registered agents as individual MCP tools over stdio. Codex and Claude Code can discover each tool's input schema and call it with a message or a structured object. The server reads workspace settings on each call.
- 123d9a1: Register agent tool aliases in `~/.config/spindle/config.toml` alongside provider routes. Run `spindle tools list` to inspect the registrations without loading project code.
- 2d49462: Route built-in model providers through your own compatible endpoints in `~/.config/spindle/config.toml`. Inspect the selected connections with `spindle validate --routes`.
- 7ac8f89: Register and list agent tools with `input = "structured"` in the operator file. The runtime validates structured tool arguments together with any workspace settings and sends only the caller’s JSON as the human message. Inspect the public schema with `spindle tools describe <alias> --json` and pass an object with `spindle invoke <alias> --input` inline or from stdin with `--input -`. Message tools still accept `-m`.
- f6f4ed6: Run `spindle validate --package` before publishing an agent to npm. Pass a built package directory or a `.tgz` archive to check the installed definitions, entry agents, and local dependencies.

## 0.1.1

### Patch Changes

- 74f7d19: Use `npm install` in the next steps printed by `spindle init` so the starter works without pnpm.

## 0.1.0

### Minor Changes

- Initial release of Spindle, a self-hosted runtime for Standard Agent Specification 0.2.0 on Node and Bun, with the `spindle` CLI.
