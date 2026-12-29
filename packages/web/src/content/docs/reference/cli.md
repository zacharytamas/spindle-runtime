---
title: CLI reference
description: Complete command, argument, flag, exit code, and --script schema reference for the spindle CLI.
---

Install globally with `npm install -g spindle-runtime` (or run one-offs via `npx spindle-runtime --help`).

## Exit codes and duration syntax

- **`0`**: Command succeeded (including clean `SIGTERM` shutdown of `serve` and `mcp`).
- **`1`**: Validation failure, invocation error, command failure, or CLI usage error.
- **`130`**: Unhandled external signal (`SIGINT` or `SIGHUP`).
- **Duration flags** (`--load-timeout`, `--hook-timeout`, `--timeout`, `--endpoint-timeout`, `--env-request-ttl`, `--tool-timeout`): finite seconds between `0.001` and `9007199254740`, rounded to milliseconds.

Any file-backed `--db <path>` (other than `:memory:`) requires exactly one of `SPINDLE_ENCRYPTION_KEY` or `SPINDLE_ENCRYPTION_KEY_FILE` (32 random bytes in canonical padded base64).

## Shared delivery flags (`run`, `send`, subset in `chat`)

| Flag | Alias | Default | Commands | Purpose |
| --- | --- | --- | --- | --- |
| `--message` | `-m` | Required | `run`, `send` | Message sent from human side |
| `--dir` | | `"."` | `run`, `send`, `chat` | Project directory containing `agents/` |
| `--db` | | `":memory:"` (`run`/`chat`), required (`send`) | `run`, `send`, `chat` | SQLite database path |
| `--script` | | None | `run`, `send`, `chat` | JSON script supplying deterministic responses |
| `--trace` | | `false` | `run`, `send`, `chat` | Print execution phase traces to stdout |
| `--dump-requests` | | `false` | `run`, `send`, `chat` | Print redacted JSON provider requests |
| `--load-timeout` | | `30` | `run`, `send`, `chat`, `validate`, `serve` | Seconds per definition module loader |
| `--tool-timeout` | | Unlimited | `run`, `send`, `chat` | Repeatable: `SECONDS` or `NAME=SECONDS` |
| `--hook-timeout` | | `30` | `run`, `send`, `serve` | Seconds per hook call |
| `--provider-options` | | None | `run`, `send` | JSON object merged as request-tier `providerOptions` |
| `--provider-option` | | None | `run`, `send` | Repeatable `KEY=JSON` option override |

## All 15 commands

### `spindle init [dir]`

Scaffold a starter Standard Agent project (`package.json`, `tsconfig.json`, model, tool, prompt, agent, and `scripts/sample.json`).

| Flag | Default | Description |
| --- | --- | --- |
| `--name <name>` | Normalized `dir` basename | `snake_case` agent and prompt identifier |
| `--provider <preset>` | `"openrouter"` | `"openrouter"`, `"openai-compatible"`, or `"anthropic"` |
| `--model <id>` | Preset default | Default model ID (`openai/gpt-4.1-mini`, `gpt-4.1-mini`, `claude-haiku-4-5`) |
| `--force` | `false` | Overwrite existing files |

### `spindle add <package>`

Install an agent package from npm under `~/.local/share/spindle/`, append its tools and model routes to operator `config.toml`, create the session directory and key that interactive tools need, and print Codex and Claude Code settings. The package must declare `spindle.tools` in its `package.json`. Running it again changes nothing that is already set up, apart from updating the package.

| Flag | Default | Description |
| --- | --- | --- |
| `--alias <name>` | Package's own | Register the package's only tool under another name |
| `--connection <name>` | Only suitable one | Provider connection for the agent's models, created if new |
| `--base-url <url>` | Asks in a terminal | Endpoint of a new connection |
| `--api-key-env <name>` | Asks in a terminal | Name of the variable that holds the new connection's key |
| `--dry-run` | `false` | Show the changes. Inspects the package in a temporary directory |

### `spindle validate [dir]`

Load project definitions and packages, check schemas, and exit `1` on errors.

| Flag | Default | Description |
| --- | --- | --- |
| `--list` | `false` | Print table of resolved definitions and visibility (`global`, `entry`, `internal`) |
| `--routes` | `false` | Inspect model routing against operator `config.toml` without calling providers |
| `--package` | `false` | Pack directory via `npm pack` (or inspect `.tgz`) and validate isolated install |
| `--json` | `false` | Print structured JSON output |
| `--load-timeout <sec>` | `30` | Definition loader timeout |

### `spindle types [dir]`

Generate or verify `StandardAgentSpec` ambient TypeScript declarations.

Include the generated file directly in the project's `files` or `include`. Spindle follows `extends` by file name or a package's `tsconfig` field. It skips package `exports` and project `references`. If the compiler and project are on volumes with different case rules, compare the result with `tsc --listFilesOnly`.

| Flag | Default | Description |
| --- | --- | --- |
| `--out <path>` | `<dir>/.agents/types.d.ts` | Output file path relative to working directory |
| `--check` | `false` | Exit `1` if missing, stale, or excluded from `tsconfig.json` without writing |

### `spindle run <agent>`

Create a thread, deliver `-m <message>`, stream output, and wait for the thread tree to settle. Accepts all shared delivery flags plus `--db` (default `":memory:"`). Prints `spindle: thread <id>` on stderr for file-backed runs.

### `spindle chat <agent>`

Start an interactive multi-turn session until EOF or `Ctrl-C`. Accepts `--dir`, `--db` (`":memory:"`), `--thread <id>` (resume existing file-backed thread), `--script`, `--tool-timeout`, `--load-timeout`, `--trace`, `--dump-requests`, and `--full-results` (disables 200-character truncation on successful tool results).

### `spindle send <thread>`

Send `-m <message>` to an existing persisted thread (`--db` required). Runs locally if idle, or queues the message if another process holds the thread. When that process delivers the message, it prints the reply. The waiting sender reports status on stderr and leaves stdout empty. Accepts all shared delivery flags.

### `spindle status <thread>`

Inspect thread run status, holder PID, queue count, failed deliveries, and termination status (`--db` required). Settles lost holders unless `spindle serve` owns the lease.

### `spindle recover <thread>`

Settle a thread whose holder died (`--db` required; refused while `spindle serve` runs).

| Flag | Default | Description |
| --- | --- | --- |
| `--force` | `false` | Settle as `failed (execution_lost)` even if the holder PID appears alive |
| `--discard-failed <seq>` | None | Delete only the failed queue entry at `<seq>` without settling the run |

### `spindle key <add|revoke> <name>`

Manage API keys for `spindle serve` without loading the project (`--db` required).

- `spindle key add <name> --db <file> [--admin]` prints the 64-hex-character bearer token once and stores its SHA-256 digest.
- `spindle key revoke <name> --db <file>` revokes the key immediately for HTTP and closes active streams/tickets.

### `spindle skill <install|list|enable|disable|remove>`

Manage Agent Skills libraries in `--db` (requires `--db` and exactly one of `--shared`, `--owner <ownerId>`, or `--local`).

- `install <dir>` installs or replaces a skill folder containing `SKILL.md`.
- `list` prints `<name>\t<enabled|disabled>\t<description>`.
- `enable <name>`, `disable <name>`, and `remove <name>` update skill availability.

### `spindle tools <list|describe>`

Inspect registered `[tools.<alias>]` entries in operator `config.toml`.

- `spindle tools list` prints sorted aliases without importing projects.
- `spindle tools describe <alias> [--timeout 900] [--json]` loads the target project in an isolated worker and prints `{ name, description, inputSchema }`.

### `spindle invoke <alias>`

Execute a registered agent once in an isolated worker with fresh `:memory:` state. Interactive registrations (`completion = "interactive"`) keep their conversation in `--sessions-dir` and need `--session-ttl` and an encryption key, as `spindle mcp` does. Answer their questions with the alias `spindle_answer`.

| Flag | Default | Description |
| --- | --- | --- |
| `--message` / `-m <text>` | None | Literal message text (mutually exclusive with `--input`) |
| `--input <json\|->` | None | Compact JSON object or `-` for stdin (max 1 MiB) |
| `--workspace <dir>` | `"."` | Workspace directory checked for `agents.toml` |
| `--timeout <sec>` | `900` | End-to-end deadline including stdin, load, run, and cleanup |
| `--json` | `false` | Print `{ "ok": true, "text": "..." }` or `{ "ok": false, "code", "message" }`. Interactive tools return `response` in place of `text`. |
| `--jsonl` | `false` | Print `{ "type": "progress", "message" }` lines while the agent works, then the `--json` object with `"type": "result"` |
| `--progress-interval <sec>` | None | Print at most one progress line in this time, keeping the newest |
| `--sessions-dir <dir>` | None | Private `0700` directory for interactive conversations (absolute path) |
| `--session-ttl <sec>` | None | How long to keep each interactive question or saved reply |

### `spindle mcp`

Expose all registered aliases from `config.toml` over MCP stdio (up to `4` concurrent workers). Supports MCP revisions `2025-11-25`, `2025-06-18`, `2025-03-26`, and `2024-11-05` (`2025-06-18` or `2025-11-25` for `outputSchema` and `structuredContent`). Accepts `--workspace <dir>` (default `"."`) and `--timeout <sec>` (default `900`). When any registered alias sets `completion = "interactive"`, `spindle mcp` also exposes `spindle_answer` and requires `--sessions-dir <dir>` (absolute path to an existing private `0700` directory with no symlinks), `--session-ttl <sec>`, and `SPINDLE_ENCRYPTION_KEY` or `SPINDLE_ENCRYPTION_KEY_FILE`. See [Review changes with the code reviewer](/guides/code-reviewer/) for a complete interactive setup.

### `spindle serve [dir]`

Start the HTTP and WebSocket server holding an exclusive SQLite lease.

| Flag | Default | Description |
| --- | --- | --- |
| `--db <file>` | Required | SQLite database path |
| `--host <addr>` | `"127.0.0.1"` | Bind address (plain HTTP; place behind TLS reverse proxy) |
| `--port <int>` | `3000` | TCP port (`0` selects an ephemeral port) |
| `--prefix <path>` | `""` | Optional URL mount prefix starting with `/` |
| `--max-body <bytes>` | `16777216` (`16 MiB`) | Max HTTP request body size |
| `--max-streams <int>` | `1024` | Max concurrent open and pending WebSocket streams |
| `--endpoint-timeout <sec>` | `30` | Total deadline per HTTP request |
| `--env-request-ttl <sec>` | `86400` (`24h`) | Lifetime of subagent bootstrap variable requests |
| `--hook-timeout <sec>` | `30` | Per-hook execution timeout |
| `--load-timeout <sec>` | `30` | Definition loader timeout |

## `--script` JSON schema

With `reasoning.exclude` enabled, Spindle omits scripted reasoning text, reasoning chunks, and the finish chunk's `reasoningDetails`. Other requests can still replay the original script.

Offline script files passed via `--script <file>` accept `{ responses, repeat?, byModel? }`:

```json
{
  "responses": [
    {
      "text": "Optional reply text",
      "reasoning": "Optional reasoning text",
      "toolCalls": [{ "id": "call_1", "name": "tool_name", "arguments": {} }],
      "chunks": [],
      "error": { "message": "Optional simulated error", "code": "rate_limit", "statusCode": 429, "retryAfter": 1 }
    }
  ],
  "repeat": false,
  "byModel": {
    "model-id-or-name": { "responses": [] }
  }
}
```
