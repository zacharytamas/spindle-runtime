---
title: Configuration files
description: Exact TOML schemas and discovery precedence for operator config.toml, workspace agents.toml, and environment variables.
---

Spindle separates machine-level operator configuration (`config.toml`) from repository workspace settings (`agents.toml`) and runtime environment variables.

## Operator `config.toml` discovery

Spindle checks configuration paths in strict order:

1. `SPINDLE_CONFIG` environment variable (must be an absolute path to a regular file; symlinks allowed; missing file fails).
2. `$XDG_CONFIG_HOME/spindle/config.toml` (only if `XDG_CONFIG_HOME` is an absolute path; optional).
3. `$HOME/.config/spindle/config.toml` (uses `USERPROFILE` when `HOME` is unset; optional).

Spindle never auto-loads a config file from the target project directory. Only three top-level tables are allowed (`providers`, `routes`, `tools`).

### `[providers.<name>]`

| Key | Required | Constraints |
| --- | --- | --- |
| `type` | Yes | `"anthropic"`, `"openrouter"`, or `"openai-compatible"` |
| `base_url` | No | `https:` URL or loopback `http:` (`localhost`, `127.x.x.x`, `[::1]`). No userinfo, `?`, or `#` |
| `api_key_env` | Required if `base_url` set on `anthropic` or `openrouter` | Env variable name matching `/^[A-Za-z_][A-Za-z0-9_]*$/`. Reserved env names forbidden |

### `[[routes]]`

| Key | Required | Constraints |
| --- | --- | --- |
| `provider` | Yes | `"anthropic"`, `"openrouter"`, or `"openai_compatible"` (uses `_`, not `-`) |
| `model` | Yes | Exact non-empty upstream model ID. Duplicate `(provider, model)` entries fail |
| `via` | Yes | Connection key defined under `[providers.*]` whose `type` matches `provider` |

Routed HTTP calls reject redirects (`redirect: "error"`).

### `[tools.<alias>]`

Alias must match `/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/` (quote aliases containing dots in TOML).

| Key | Required | Default | Constraints |
| --- | --- | --- | --- |
| `project` | Yes | | Absolute path to trusted project directory (no NUL bytes, no `~`) |
| `agent` | Yes | | Nonblank target agent name inside `project` |
| `description` | No | Agent `toolDescription` | Nonblank tool description |
| `config_id` | No | None | Exact key matching `[agents."<config_id>"]` in workspace `agents.toml` |
| `input` | No | `"message"` | `"message"` or `"structured"` |
| `completion` | No | `"session"` | `"session"` (`state.stopSession({ result })`), `"reply"` (assistant reply), or `"interactive"` (MCP questions and final JSON object) |

For an [interactive tool](/guides/coding-agents-and-mcp/#let-a-specialist-ask-questions), side A must name a prompt, a `stopTool` included in that prompt's tool list, and a nonblank `stopToolResponseProperty`, while side B must be `{ human: true }`. Whenever a server registers at least one interactive alias, the tool name `spindle_answer` is reserved.

When the root agent's `stopTool` succeeds, Spindle parses its JSON result and reads the property named by `stopToolResponseProperty`. Its value must be an object with a nonempty `questions` array. Each question must have a unique `id` and a `prompt`, both nonblank strings. The object containing `questions` can also include a `progress` string and a partial `result` object. Spindle supplies `status` and `continuation` automatically. To complete the conversation on any turn, call `state.stopSession({ result: JSON.stringify(output) })` where `output` is a JSON object.

## Interactive session storage

For interactive tools, [`spindle mcp`](/reference/cli/#spindle-mcp) requires an existing private, user-owned directory with write and search access (use mode `0700`), and the directory itself cannot be a symlink. Configure exactly one [encryption key variable](#environment-variables) and store or back up the key separately from the session directory and its backups, since stored messages and files can contain sensitive information.

Resuming a conversation or replaying an answer requires the same encryption key, session directory, alias, canonical project path, agent name, input and completion modes, configuration ID, and question binding. Spindle also checks the workspace's canonical path, device, and inode, so replacing the workspace directory at the same path breaks the binding. Edits to `agents.toml` apply only to new conversations, while resumed conversations keep their original arguments and settings. Project code and provider credentials may still change between turns.

The `--session-ttl` window starts when Spindle publishes a question, and accepting an answer reserves that round while the worker runs. Both the saved reply and any follow-up question receive a fresh TTL interval when published. If the worker exits before publishing a reply, the interval for that uncertain outcome starts once Spindle confirms the worker is gone. Reads and retries never extend an interval.

**Expiry leaves files on disk.** Completed conversations and failed starts can also leave session files behind. To retire a dedicated sessions directory, finish or abandon all active conversations and outstanding retries, then stop every server and worker using that directory. Move the entire directory aside together with its SQLite sidecar files, create a new private directory before restarting, and dispose of the old files according to your retention policy.

## Workspace `agents.toml`

Read from `<workspace>/agents.toml` only when a registered tool sets `config_id` (no parent-directory walk, no Git root lookup, symlinks rejected, max file size `1 MiB`).

- Only top-level `[agents]` table is permitted.
- Each `[agents."<config_id>"]` table maps directly to `config` inside the agent's root `arguments` (`{ input?, workspace, config }`).
- Allowed values are strings, booleans, safe integers (`±9,007,199,254,740,991`; floats rejected), and flat arrays of those scalar types.
- Target agent's side A `requiredSchema` must define `config` as a strict `ZodObject` with at least one named field. Unknown TOML keys are rejected before parsing.

## Environment variables

| Variable | Owner | Meaning |
| --- | --- | --- |
| `SPINDLE_ENCRYPTION_KEY` | Runtime (reserved) | 32-byte key in canonical padded base64 (mutually exclusive with `KEY_FILE`) |
| `SPINDLE_ENCRYPTION_KEY_FILE` | Runtime (reserved) | Path to file holding padded base64 32-byte key |
| `SPINDLE_CONFIG` | Runtime (reserved) | Explicit absolute path to operator `config.toml` |
| `ANTHROPIC_API_KEY` | `anthropic` provider | Required API key (`x-api-key`) |
| `ANTHROPIC_BASE_URL` | `anthropic` provider | Base URL override (default `https://api.anthropic.com/v1`) |
| `OPENROUTER_API_KEY` | `openrouter` provider | Required Bearer API key |
| `OPENROUTER_BASE_URL` | `openrouter` provider | Base URL override (default `https://openrouter.ai/api/v1`) |
| `OPENROUTER_HTTP_REFERER` | `openrouter` provider | Optional `HTTP-Referer` header |
| `OPENROUTER_APP_TITLE` | `openrouter` provider | Optional `X-Title` header |
| `OPENAI_API_KEY` | `openaiCompatible` | Optional Bearer API key |
| `OPENAI_BASE_URL` | `openaiCompatible` | Base URL override (default `https://api.openai.com/v1`) |

Runtime-reserved variables (`SPINDLE_ENCRYPTION_KEY`, `SPINDLE_ENCRYPTION_KEY_FILE`, `SPINDLE_CONFIG`) are stripped from `state.env()` and `state.instanceEnv()` inside agent code.
