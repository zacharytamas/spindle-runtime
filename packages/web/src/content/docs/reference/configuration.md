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
| `completion` | No | `"session"` | `"session"` (`state.stopSession({ result })`), `"reply"` (assistant reply), or `"interactive"` (MCP conversation via `spindle_answer`) |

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
