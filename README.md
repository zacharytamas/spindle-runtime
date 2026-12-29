<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/spindle-dark.svg">
    <img src="docs/assets/spindle.svg" alt="Spindle" width="320">
  </picture>
</h1>

Spindle runs [Standard Agent Specification](https://standardagentspec.org/) 0.2.0 projects on Node and Bun. Load definitions from an `agents/` directory, run a conversation locally, [expose agents as MCP tools](#use-agents-in-codex-and-claude-code), or serve durable SQLite threads over HTTP and WebSocket. The runtime is written in TypeScript on Effect v4.

## Run an agent without a model key

From the repository root, use Node 22.19.0 or later and pnpm 12. The workspace pins pnpm 12.23.0. Build once, then run the compiled CLI with Node or Bun 1.5.0. To install the global `spindle` command from a local checkout, run `npm install -g ./packages/runtime` after `pnpm build`.

```sh
pnpm install
pnpm build
cli=packages/runtime/dist/cli/main.js
project=packages/conformance/fixtures/step-loop
node "$cli" --version
node "$cli" validate "$project" --list
node "$cli" run assistant --dir "$project" \
  --script "$project/scripts/two-tools.json" \
  -m "Save color as blue and read it back"
```

The script supplies the model responses. Spindle executes the real `write_note` and `read_note` tools, prints `color is blue` in the read result, and finishes after two steps. Without `--db` this thread lives only in memory. Try `--trace` to follow execution or `--dump-requests` to inspect the provider requests. Treat diagnostic output as sensitive.

The examples below use the same shell variables in a POSIX shell. Start with neither Spindle encryption variable set for these disposable examples. Replace `node` with `bun` to run the compiled CLI under Bun.

## Keep a conversation in SQLite

A file database needs a stable encryption key for thread environment values and secret classifications. This example uses OpenSSL to make a temporary key for a **new disposable database**. Keep the same shell open. For a durable deployment, store the key separately and back it up. Losing the key makes the database unusable.

```sh
demo=$(mktemp -d)
db="$demo/threads.sqlite"
export SPINDLE_ENCRYPTION_KEY_FILE="$demo/key"
(umask 077 && openssl rand -base64 32 > "$SPINDLE_ENCRYPTION_KEY_FILE")
node "$cli" run assistant --dir "$project" --db "$db" \
  --script "$project/scripts/two-tools.json" -m "Save color as blue" 2>"$demo/run.log"
thread=$(awk '/^spindle: thread / {print $3}' "$demo/run.log")
node "$cli" status "$thread" --db "$db"
node "$cli" send "$thread" --dir "$project" --db "$db" \
  --script "$project/scripts/text-reply.json" -m "Anything else?"
```

The log contains the thread ID and any startup errors. To resume interactively, run `node "$cli" chat assistant --dir "$project" --db "$db" --thread "$thread" --script "$project/scripts/text-reply.json"`. The script has one reply. Use Ctrl-C or end of input to leave chat.

Set exactly one of `SPINDLE_ENCRYPTION_KEY_FILE` and `SPINDLE_ENCRYPTION_KEY`. The key is 32 bytes encoded as padded base64. Protect the database and its backups too. Message content and files can contain sensitive data. See the [server storage rules](docs/design/server.md).

## Serve a project

Create an owner key in a separate demo database using the encryption settings above. The command prints the API key only once. This example saves it in the temporary directory.

```sh
server_db="$demo/server.sqlite"
(umask 077 && node "$cli" key add demo --db "$server_db" > "$demo/api-key")
node "$cli" serve "$project" --db "$server_db" --host 127.0.0.1 --port 3000
```

The server holds an exclusive lease and runs scheduled work. Stop it with Ctrl-C. It serves plain HTTP. Terminate TLS at a reverse proxy before exposing it beyond loopback. Use the API key as a bearer token for `GET /threads`. An owner sees its own threads. An admin key can reach every thread. The server uses the project's configured providers for live model calls. The scripted responses above apply only to the CLI examples.

After stopping the demo, run `unset SPINDLE_ENCRYPTION_KEY_FILE` before working with another database.

For backup, upgrades, rollback, and lost runs, see [Operating Spindle](docs/operations.md).

See the [Thread Client API](docs/design/client-api.md) for messaging, attachments, endpoint routing, and WebSocket subscriptions, and the [server design](docs/design/server.md) for authentication, leases, and recovery.

## Configure provider connections

To use your own endpoint without editing an agent, create `~/.config/spindle/config.toml`. If you set `XDG_CONFIG_HOME` to an absolute path, use `$XDG_CONFIG_HOME/spindle/config.toml` instead. Spindle uses `USERPROFILE` as the home directory when `HOME` is unset.

For example, to send requests for one Anthropic model through a gateway that accepts Anthropic Messages, set `WORK_LLM_API_KEY` in the environment and replace the example URL below.

```toml
[providers.work]
type = "anthropic"
base_url = "https://gateway.example.com/v1"
api_key_env = "WORK_LLM_API_KEY"

[[routes]]
provider = "anthropic"
model = "claude-haiku-4-5"
via = "work"
```

Run `spindle validate ./my-project --routes` to inspect each model's connection, origin, and credential status without calling a provider. Use `--trace` on a live run to see the connection used for each attempt.

Add `--json` for an object with `issues` and `routes` arrays. Check each row's `kind` to distinguish a model using its own settings (`direct`, with `connection: null`), a model using a named connection (`routed`), and a route with no matching model (`unmatched`, with `definition: null`). For example, a connection named `direct` still produces a `routed` row. Project validation errors and unreadable or invalid operator configuration skip inspection, leave `routes` empty, and exit with status 1.

| Source provider in `[[routes]]` | Connection `type` | Default key variable |
| --- | --- | --- |
| `anthropic` | `anthropic` | `ANTHROPIC_API_KEY` |
| `openrouter` | `openrouter` | `OPENROUTER_API_KEY` |
| `openai_compatible` | `openai-compatible` | `OPENAI_API_KEY` (optional) |

A route matches the built-in provider and exact model ID, including any slashes. It preserves the protocol and model ID. Each fallback matches independently. Custom providers, extensions, and older copies of Spindle without routing support keep their own settings. Unmatched models still use their declared connections.

- Omit `base_url` to use the provider's built-in URL, even when its usual base URL environment variable is set. Omit `api_key_env` there to use the default key variable.
- For custom endpoints, use HTTPS or loopback HTTP. Supply the **name** of the key variable. Only OpenAI-compatible custom endpoints may omit it. They then receive no API key. Routed calls refuse redirects.
- A missing key fails that candidate when used. Invalid configuration stops loading. Restart `spindle serve` to pick up changes. The server uses the same configuration for all owners.
- To select a separate file for a trusted project, run `SPINDLE_CONFIG="$PWD/spindle.toml" spindle validate --routes`. The absolute path selects the entire file for that invocation. It must resolve to a regular file. Symlinks are allowed. Spindle never loads a repository's `spindle.toml` automatically. With no default file or explicit path, existing provider settings apply.

## Add an agent from npm

`spindle add` installs a published agent and registers it. For example, this adds the [code reviewer](packages/code-reviewer/README.md).

```sh
spindle add standardagent-code-reviewer --base-url https://gateway.example.com/v1 --api-key-env WORK_LLM_API_KEY
```

1. It installs the package with npm, without lifecycle scripts, in a temporary directory and checks it there. It then moves those files to a project of its own under `~/.local/share/spindle/`. A version that fails a check does not replace the one you have. An operator file other than `~/.config/spindle/config.toml` gets a separate installation in a subfolder there, so an update for one file does not affect the tools of another.
2. It adds the tools the package declares to your [operator file](#configure-provider-connections). It only appends, so your comments and settings stay as they are. It refuses an alias that is registered for something else. Pass `--alias` to choose another name. It also refuses an update that would break a tool you registered from the installed version.
3. It routes the package's models, and those of any agent packages it uses, through a provider connection. It uses the one you name with `--connection` or your only suitable one. Otherwise it creates one from `--base-url` and `--api-key-env`, or asks for them in a terminal. Supply the **name** of the key variable, never the key.
4. If a registered tool can ask questions, it creates the [private session directory and key](#let-an-mcp-tool-ask-questions) under `~/.local/state/spindle/`. It never replaces a key.
5. It prints the settings to paste into Codex and Claude Code. It does not edit their files.

Add `--dry-run` to see the changes first. Run the command again to update the package or finish a setup that failed partway. Adding a package runs its code, so add only packages you trust.

To support `spindle add`, an agent package declares its registration in `package.json`. The fields are those of [a registration](#register-agent-tools) without `project`, and `agent` names one of the package's entry agents.

```json
{
  "spindle": {
    "tools": {
      "review_code": {
        "agent": "code_reviewer",
        "config_id": "spindle.code_reviewer",
        "input": "structured",
        "completion": "interactive"
      }
    }
  }
}
```

## Register agent tools

Give an agent a local alias in the [same operator file](#configure-provider-connections) as your provider routes. A file containing only tool registrations also works.

```toml
[tools.ask_package]
project = "/opt/agents/package-api-expert"
agent = "package_api_expert"
description = "Check an installed TypeScript API and return a verified example."
config_id = "acme.package_api_expert"
completion = "session"
```

Run `spindle tools list` to print the registered aliases in sorted order, one per line. This example prints `ask_package`. An empty registry prints nothing. Listing checks the operator file without opening the registered directories, importing definitions or contacting a provider. It cannot tell whether an agent exists or is ready to run.

- Each alias is unique and case-sensitive. Start with an ASCII letter, digit or underscore. Later characters can also include hyphens and dots. Quote an alias containing dots, as in `[tools."api.lookup"]`.
- Each registration requires `project`, the absolute path to the agent project, and `agent`, the nonblank name of the target inside it. Write your home directory in full in place of `~`.
- `description` and `config_id` are optional nonblank strings. Use the stable `config_id` the agent author gives its project settings. Different aliases can share it.
- `input` defaults to `"message"`. Set `input = "structured"` for an agent whose side A prompt declares a [public input object](docs/design/structured-invocation.md#what-the-author-and-operator-choose).
- `completion` records how the agent will supply an answer. Use `session` for an explicit result (the default), `reply` for a final assistant reply or [`interactive`](#let-an-mcp-tool-ask-questions) for a conversation that can ask the caller questions.

Commands that load a project, including `run`, `serve` and `validate`, check the entire operator file at startup. An invalid registration stops loading. A missing registered directory only matters when you describe or invoke its tool. Older versions that only understand provider routes reject the `tools` table.

Run `spindle tools describe ask_package --json` to see the alias, description and JSON Schema as `{ name, description, inputSchema }`. Spindle loads the trusted project in a worker and uses the registered description or the agent's `toolDescription`. Discovery needs a nonblank description. It skips workspace settings and makes no model call. A failed lookup exits 1 and uses the same JSON error format as `invoke`.

## Invoke a registered agent

Run the installed agent from the current directory or select another workspace explicitly.

```sh
spindle invoke ask_package -m "How do I define a service?"
spindle invoke ask_package --workspace /work/tutorial -m "How do I define a service?" --json
```

Use exactly one of `-m` (or `--message`) and `--input`. Message tools accept literal text with `-m`, even if it looks like JSON. You can also pass `--input '{"message":"How do I define a service?"}'`.

For the [structured version of this agent](docs/design/structured-invocation.md#what-the-author-and-operator-choose), set `input = "structured"` in the registration. Pass the object described by `inputSchema` directly with `--input`. Use `-` to read through the end of stdin.

```sh
spindle invoke ask_package --input '{"package":"effect","question":"How do I define a service?"}'
spindle invoke ask_package --input - --json < question.json
```

Both the UTF-8 document and its compact JSON must fit in 1 MiB. Use strings for integers outside the safe JavaScript range. **Every field can reach the model.** Keep credentials out of the input. Spindle checks the current agent definition on each call.

For an agent that accepts a `format` setting, commit an `agents.toml` like this in the workspace root.

```toml
[agents."acme.package_api_expert"]
format = "brief"
```

The quoted ID must match the registration's `config_id`. Spindle reads only that workspace's file, without searching parent directories. It passes the canonical directory and selected settings as `workspace` and `config` to the agent. Omit `config_id` for an agent that needs no workspace settings. Spindle then skips the file entirely. See [workspace settings](docs/design/workspace-settings.md) for the schema and validation rules.

Each `spindle invoke` call starts fresh, except that an [interactive registration](#follow-a-run-from-the-shell) can continue a conversation. In `session` mode the agent must call `state.stopSession({ result })` with a nonblank answer. In `reply` mode the final completed assistant reply counts, even if it asks a question. A call that explicitly waits for human input returns `needs_input` without prompting.

On success the command writes the answer to stdout and exits 0. On invocation failure it writes a diagnostic to stderr and exits 1. With `--json`, stdout contains one object in either case, such as `{"ok":true,"text":"…"}` or `{"ok":false,"code":"no_result","message":"The agent stopped without the requested result."}`. See [all failure codes](docs/design/workspace-settings.md#invoking-a-registered-agent). Command syntax errors such as a flag missing its value still print CLI usage.

### Follow a run from the shell

An agent can work for minutes. Add `--jsonl` to print one JSON object per line while it runs. Lines with `"type":"progress"` say what it is doing. The last line has `"type":"result"` and otherwise matches the `--json` object.

```sh
spindle invoke ask_package -m "How do I define a service?" --jsonl
```

```json
{"type":"progress","message":"Using read_docs"}
{"type":"result","ok":true,"text":"…"}
```

By default a progress line names each tool the agent starts. An agent can write its own lines with `state.emit("spindle.progress", "Reading src/auth.ts")`, which then replace the tool names. Secrets are redacted. Use `--progress-interval SECONDS` to print at most one line in that time, keeping the newest.

Interactive tools also work here. Pass `--sessions-dir` and `--session-ttl` and set an encryption key, [as for `spindle mcp`](#let-an-mcp-tool-ask-questions). When `response.status` is `needs_input`, answer with the alias `spindle_answer`. Use the same workspace, session directory and key.

```sh
spindle invoke spindle_answer --jsonl --sessions-dir "$HOME/.local/state/spindle/sessions" --session-ttl 86400 \
  --input - < answer.json
```

The file holds the same object the MCP tool takes, such as `{"continuation":"c1","answers":[{"id":"target","answer":"24"}]}`. Send it on stdin to keep the continuation out of the process list.

**To have a coding agent narrate a run**, copy [`skills/spindle-agents`](skills/spindle-agents/SKILL.md) to `~/.claude/skills/` for Claude Code or `~/.agents/skills/` for Codex. It tells the agent to run this command, report progress and relay questions. Over MCP a model does not see progress while a tool runs.

Both `invoke` and `tools describe` accept `--timeout SECONDS` to change the 900-second limit. It includes reading stdin, worker startup, loading, execution and cleanup. Ctrl-C cancels the call. Spindle stops the worker before returning. Only register trusted projects. They run with your permissions, and cancellation cannot undo external actions.

## Use agents in Codex and Claude Code

[Register your agents](#register-agent-tools) once, then have your client launch `spindle mcp` over stdio. Each alias appears as a separate tool with the same public input schema as `spindle tools describe <alias> --json`. The client supplies the arguments directly. For example, a message tool takes `{"message":"How do I define a service?"}`. A structured tool takes its declared object.

Use the following in a trusted project's `.codex/config.toml` for [Codex](https://developers.openai.com/codex/mcp/). Replace `/work/tutorial` with the absolute path to the workspace.

```toml
[mcp_servers.spindle]
command = "spindle"
args = ["mcp", "--workspace", "/work/tutorial"]
tool_timeout_sec = 930
```

Codex stops waiting for a tool after its own limit. `tool_timeout_sec` sets it a little above Spindle's, so a call that runs out of time returns Spindle's error.

For [Claude Code](https://code.claude.com/docs/en/mcp), save this JSON as `spindle-mcp.json` and launch `claude --mcp-config ./spindle-mcp.json` from the project.

```json
{
  "mcpServers": {
    "spindle": {
      "command": "spindle",
      "args": ["mcp", "--workspace", "/work/tutorial"]
    }
  }
}
```

Make sure the client can find `spindle` on its PATH or use its absolute path. Pass through the environment variables required by your [provider connections](#configure-provider-connections). Keep credentials out of project files. To expose only a subset of registrations, point the server's `SPINDLE_CONFIG` at a separate absolute operator file containing just those tools and their routes.

One server process binds one workspace. If you omit `--workspace`, Spindle uses the server's starting directory. Restart the server to change workspace, registrations or routes. Edits to `agents.toml` take effect the next time you start an alias. Discovery loads trusted project code for every registered alias. If it fails, run `spindle tools describe` with the alias named in the error.

Spindle supports MCP `2025-11-25`, `2025-06-18`, `2025-03-26`, and `2024-11-05`. Use `2025-06-18` or `2025-11-25` if your client reads `outputSchema` or `structuredContent`; earlier revisions receive interactive results as JSON text.

The `session` and `reply` modes return the selected answer as text. A failed invocation returns a tool error with the Spindle failure code. Use `--timeout SECONDS` to change the 900-second deadline per discovery request or call. The client may impose a shorter timeout. Cancelling a call stops its worker. Closing stdin or stdout stops the server and its workers. External effects can outlive cancellation.

### Let an MCP tool ask questions

Register a specialist that [returns questions or a final object](docs/design/structured-invocation.md#interactive-turns) alongside your other tools.

```toml
[tools.plan_upgrade]
project = "/opt/agents/upgrade-planner"
agent = "planner"
description = "Plan an upgrade."
completion = "interactive"
```

Run `spindle tools describe plan_upgrade --json` to check the agent's question tool and input schema. Spindle adds the shared `spindle_answer` tool. If you already use that alias, rename it before enabling interactive tools. Servers with only `reply` and `session` tools need no session directory, retention interval or key.

For a new installation, create private storage and a key once. Keep the key outside the session directory and back it up. This example refuses to overwrite an existing key.

```sh
state="$HOME/.local/state/spindle"
(umask 077 && mkdir -p "$state/sessions" && set -C && openssl rand -base64 32 > "$state/mcp.key")
```

Give the client the absolute paths and make sure its server process inherits exactly one of `SPINDLE_ENCRYPTION_KEY_FILE` or `SPINDLE_ENCRYPTION_KEY` (32 bytes encoded as padded base64). Use the same key on every restart. The session directory must already exist, belong to the server user and be private. Use mode `0700` and a direct path without a symlink.

```sh
export SPINDLE_ENCRYPTION_KEY_FILE="$HOME/.local/state/spindle/mcp.key"
spindle mcp --workspace /work/app --sessions-dir "$HOME/.local/state/spindle/sessions" --session-ttl 86400
```

Call `plan_upgrade` with `{"message":"Plan the web-api upgrade"}`. A `completed` response contains the final `result`. On `needs_input`, answer every question in one `spindle_answer` call. For example, if the tool asks which Node version CI runs, send `{"continuation":"c1","answers":[{"id":"target","answer":"24"}]}`. Replace `c1` with the returned continuation. Treat it as a credential. Repeat with the new continuation if the agent asks again. No worker waits for you between calls.

**If an answer reply is lost**, retry with the same continuation and answers. Starting the alias again creates a new conversation. A lost initial reply cannot be recovered. The example retains questions and saved replies for one day each. Expiry leaves the files on disk. See [retry rules and offline cleanup](docs/design/workspace-settings.md#interactive-conversations).

### Review your changes with an independent reviewer

The [code reviewer](packages/code-reviewer/README.md) is an interactive MCP tool. It examines your uncommitted work, a commit or a branch before it hears your agent's explanation. It can ask questions when an answer could change its findings, checks each answer against the evidence, and returns a structured verdict. Follow [Set it up](packages/code-reviewer/README.md#set-it-up) to install it and run your first review.

## CLI reference

Run `node "$cli" --help` for the full list or append `--help` to any command for current flags.

| Command | Use |
| --- | --- |
| `init [dir]` | Scaffold a new project with `package.json`, `tsconfig.json`, a model, a tool, a prompt, an agent, and a sample script. |
| `add <package>` | [Install an agent package from npm and register its tools](#add-an-agent-from-npm). Accepts `--alias`, `--connection`, `--base-url`, `--api-key-env` and `--dry-run`. |
| `validate [dir]` | Load definitions and packages. Use `--list` to inspect names or `--json` for automation. Add `--routes` to inspect provider connections. |
| `validate --package [path]` | Check a built agent package directory or an npm tarball before publication. |
| `types [dir]` | Generate `.agents/types.d.ts` or select a path relative to the working directory with `--out`. |
| `run <agent>` | Start a thread with `-m`. Use `--provider-options` for a JSON object or repeat `--provider-option KEY=JSON`. |
| `chat <agent>` | Chat interactively or resume with `--thread` and `--db`. Pipe long input to avoid terminal line limits. |
| `send <thread>` | Send to an existing thread. A running thread takes queued messages before its next model call. |
| `status <thread>` | Inspect status, reason, timestamp, and queue count in `--db`. |
| `recover <thread>` | Settle a lost execution. Confirm the holder has stopped before considering `--force`. |
| `key add`, `key revoke` | Manage server API keys by name. |
| `skill install`, `list`, `enable`, `disable`, `remove` | Manage Agent Skills in a local, owner, or shared library. |
| `tools list` | List registered agent tool aliases without loading their projects. |
| `tools describe <alias>` | Load a registered project and show its public input schema. Accepts `--timeout` and `--json`. |
| `invoke <alias>` | [Run a registered agent](#invoke-a-registered-agent) once with `-m <message>`, `--input <json>` or `--input -`. Accepts `--workspace`, `--timeout`, `--json` and [`--jsonl`](#follow-a-run-from-the-shell). |
| `mcp` | [Serve registered tools over stdio](#use-agents-in-codex-and-claude-code). Accepts `--workspace` and `--timeout`. [Interactive tools](#let-an-mcp-tool-ask-questions) also require `--sessions-dir` and `--session-ttl`. |
| `serve [dir]` | Run the HTTP and WebSocket server with a file database. |

### Check an agent package before publication

Build your [agent package](https://standardagentspec.org/0.2.0/distribution/packaging/) first. From the package directory, run `spindle validate --package --list` to see which definitions Spindle can load after installation. To check an existing archive in CI, run `spindle validate --package ./standardagent-demo-1.0.0.tgz --json`. Validation errors cause a nonzero exit.

For a directory, Spindle runs `npm pack`. Spindle installs the archive in a temporary project and checks the installed package. This catches missing files that local imports can hide. npm must be on your PATH and may need network access to fetch dependencies.

Bundle required local dependencies in the archive or replace their paths with published versions. Spindle checks the archive for local dependencies of bundled packages, too. Required peers must use portable references. Peers marked optional in `peerDependenciesMeta` are exempt.

The target package must declare `standardagent.entryAgents` in `package.json`. Its names must match `__meta.entryAgents`. A mismatch fails `--package` validation and remains a warning during ordinary project validation.

Spindle disables npm lifecycle scripts during packing and installation. It uses `/usr/bin/true` as the npm script shell because some npm versions run `prepare` even with `--ignore-scripts`. Validation still imports the package and runs its definition loaders. Check only packages you trust. A successful check does not guarantee that every agent behavior is portable across runtimes.

### Check generated types

The built `spindle-runtime` package includes TypeScript declarations for its JavaScript exports and host interfaces. Use a package-aware module resolution mode such as `NodeNext` or `Bundler`. The `types` command separately describes the agents, prompts, and other definitions in your project.

Run `node "$cli" types ./my-project` after changing definitions. Include the declaration explicitly in the project's `tsconfig.json`. For example, merge these entries into an existing include list.

```json
{
  "include": ["agents/**/*.ts", ".agents/types.d.ts"]
}
```

Run `node "$cli" types ./my-project --check` in CI. The check makes no writes and fails for missing, stale, or excluded output. It checks root-file selection. Imports alone do not satisfy it. See [the type registry notes](packages/conformance/DIVERGENCES.md) for limits of the config matcher.

## More examples

### Two-prompt agents and per-thread files

Run a two-prompt agent (`pair`, where both sides are backed by prompts up to `maxSessionTurns`) or exercise per-thread file storage (`writeFile` and `readFile`):

```sh
node packages/runtime/dist/cli/main.js run pair \
  --dir packages/conformance/fixtures/sides \
  --script packages/conformance/fixtures/sides/scripts/pair.json \
  --trace \
  -m "Start review"

node packages/runtime/dist/cli/main.js run assistant \
  --dir packages/conformance/fixtures/files \
  --script packages/conformance/fixtures/files/scripts/write_read.json \
  -m "Write and read a file"
```

### Subagents

The `subagents` fixture exercises spawning child threads, maintaining the child registry, messaging across handles, and waiting for the whole subtree to settle. Its scripts use `byModel` so the parent (`lead`) and child (`researcher`) models each read their own scripted responses. `run` prefixes child output with the child's name, such as `[r1]`.

```sh
node packages/runtime/dist/cli/main.js run lead \
  --dir packages/conformance/fixtures/subagents \
  --script packages/conformance/fixtures/subagents/scripts/01-spawn.json \
  -m "Research tides"

node packages/runtime/dist/cli/main.js run lead \
  --dir packages/conformance/fixtures/subagents \
  --script packages/conformance/fixtures/subagents/scripts/02-message-list.json \
  -m "Research and check in"
```

See [packages/conformance/fixtures/subagents/README.md](packages/conformance/fixtures/subagents/README.md) for the fixture's other scripts and relationships.

### Chat with a live OpenAI-compatible model

The [hello-world fixture](packages/conformance/fixtures/hello-world/agents/providers/spindle_test.ts) uses `openaiCompatible`. Set `SPINDLE_TEST_BASE_URL`, `SPINDLE_TEST_MODEL`, and the provider's `SPINDLE_TEST_API_KEY` in your environment. Live requests may incur charges.

```sh
node "$cli" chat assistant --dir packages/conformance/fixtures/hello-world
```

## Runtime guide

- [Build and evaluate a refund triage agent](https://spindle.tools/tutorials/refund-triage/) walks through writing a conforming agent with prompts, tools, offline scripted tests, and a SQLite-backed model evaluation to pick the cheapest passing model.
- [Build a package API expert agent for coding agents](https://spindle.tools/tutorials/package-api-expert/) walks through building a specialist agent that inspects installed `node_modules` declarations, verifies examples with the TypeScript compiler API, delegates from a coding agent via `SKILL.md`, and layers a thin `effect_v4_expert` specialization over generic tools.
- [Sides and turns](docs/design/sides-and-turns.md) covers prompt and handler sides, session limits, handoffs, and direct calls. [Subagents](docs/design/subagents.md) covers child registries, relayed handles, blocking waits, and scoped values. [Thread files](docs/design/thread-files.md) describes storage and attachments.
- [Code execution](docs/design/code-execution.md) explains how `ThreadState.runCode` runs JavaScript or TypeScript in QuickJS with explicitly supplied capabilities. Project definitions, hooks, and tools run in the host process. Load only trusted projects. See [the trust boundary](docs/design/user-code-at-the-edge.md).
- [Models and runtime services](docs/design/models-and-the-rest.md) covers `anthropic`, `openrouter`, and `openaiCompatible`, model fallback and pricing, provider tools, model-call history, skills, and type generation. Runtime streams require a host supplied by the embedding application. They are separate from WebSocket message updates.

## Conformance and development

See [open work](docs/follow-ups.md) for unresolved decisions and engineering follow-ups. Users support waits for the draft specification.

The [ledger](packages/conformance/ledger.json) tracks 1,099 [statements](packages/conformance/requirements.json) from the [pinned specification](packages/conformance/spec.lock.json). Of these, 984 are covered, 18 partial, 58 deferred, 39 not testable, and none planned. Each covered claim names a passing runtime test. See [DIVERGENCES.md](packages/conformance/DIVERGENCES.md) for differences and limits.

```sh
pnpm check
bun --bun run check
```

Install both Node and Bun for the cross-runtime tests. Run these checks sequentially because they share a Vitest report. Both check formatting, lint, types, tests, requirements, the ledger, and dead code. To compare the extracted requirements against a fresh copy of the pinned spec, run `node scripts/spec-requirements.mjs --refresh --check`. See [AGENTS.md](AGENTS.md) for clean-room and contribution rules.

## License

[MIT](LICENSE).
