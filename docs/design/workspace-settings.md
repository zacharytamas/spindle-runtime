# Workspace settings for registered tools

[Tool registrations](../../README.md#register-agent-tools) belong to the operator. The registration's `project` points to installed agent code. The workspace is the directory the caller wants that agent to work on. Keeping them separate lets one installation use different settings in different repositories.

[`spindle invoke`](../../README.md#invoke-a-registered-agent) and [`spindle mcp`](../../README.md#use-agents-in-codex-and-claude-code) use [workspace discovery](../../packages/runtime/src/invocation/workspace.ts) and [root creation](../../packages/runtime/src/invocation/root.ts). Other CLI commands, including `spindle tools list` and `spindle tools describe`, do not read workspace settings.

## Example

The operator registers `ask_package` in `~/.config/spindle/config.toml`.

```toml
[tools.ask_package]
project = "/opt/agents/package-api-expert"
agent = "package_api_expert"
config_id = "acme.package_api_expert"
```

A repository can commit this `agents.toml` at the workspace root.

```toml
[agents."acme.package_api_expert"]
format = "brief"
```

The quoted ID matches `config_id` exactly, including case and punctuation. A teammate can register the same tool as `lookup_api` and select the same settings. The alias, agent name and installation path never participate in selection.

## Discovery contract

`resolveWorkspace(dir)` records the canonical path, device and inode. The CLI binds the workspace once per invocation. The MCP server binds it once at startup and sends the same binding to every worker. Omitting the directory selects the current working directory. From a subdirectory, supply the repository root explicitly. Discovery never searches parent directories, consults Git or changes the process working directory.

When a registration supplies a configuration ID, the worker calls `settingsFor(workspace, configId)` when starting an alias. The next start reads edits afresh, including when an editor replaces the file. If the bound directory disappears or another directory takes its place, an opted-in call fails. Bind the new workspace explicitly.

| Registration and workspace | Result |
| --- | --- |
| No `config_id` | Spindle skips the file entirely. |
| Opted in, file absent or no matching ID | `{}`. No explicit settings. |
| Matching example above | `{ "format": "brief" }`. Only the selected table's fields. |
| Unreadable or invalid file | Failure. Diagnostics omit setting values. |

Only a regular UTF-8 file at `<root>/agents.toml` is accepted. The reader refuses symbolic links and limits the file to 1 MiB before parsing. TOML syntax and duplicate keys are checked across the document. Only the top-level `agents` table is allowed, with a table for each ID. Other agents' table contents are ignored.

In the selected table, values can be strings, booleans, integers from −9,007,199,254,740,991 through 9,007,199,254,740,991 or flat arrays of these values. Floats, dates, nested tables and nested arrays fail. Strings are literal data with no environment expansion. Discovery does not apply defaults or decide which field names an agent accepts.

Keep secrets out of this file. Workspace data never changes the operator's providers, routes or tool registrations. A workspace path selects settings and provides no filesystem sandbox for installed code.

## Root arguments

The host supplies a fresh store and the registry for the registered project. `createInvocationRoot(alias, registration, workspace)` accepts a visible local agent or a public package entry with a prompt on side A and a human on side B. It resolves the prompt in the agent's own namespace. The host delivers the human message separately.

Message registrations start with `{}`. [Structured registrations](structured-invocation.md#one-call-through-the-runtime) start with `{ input: payload }`. In either mode, `config_id` adds the canonical `workspace` path and the selected settings as `config`. The author declares both fields in the side A prompt's ordinary `requiredSchema`. For example, this schema also allows another host to omit both fields.

```ts
const requiredSchema = z.object({
  workspace: z.string().optional(),
  config: z.object({
    format: z.enum(["brief", "explained"]).default("explained"),
  }).optional(),
})
```

Spindle recognizes a string for `workspace` and a plain or strict Zod object with at least one named field for `config`. Both may be optional or have defaults. Records, loose objects and catchalls that accept additional keys fail even when the file is absent. Spindle rejects unknown setting names before Zod can strip them, then validates the complete arguments through normal root creation. Invalid settings fail before any thread is written, creation hook runs or child starts. Diagnostics identify the tool and field when known and omit setting values and custom schema messages.

For the example above, a missing file gives the root `config: {}`. Prompt interpolation sees `format` set to `"explained"`, while `ThreadState.arguments` retains the original empty object. A tool that needs the same defaults can parse the original settings with the author's schema. Editing the file affects the next invocation.

## Invoking a registered agent

The internal [`invoke` operation](../../packages/runtime/src/invocation/invoke.ts) accepts a host binding and a caller payload. The host reads the operator configuration once, looks up the registration by alias, and binds a workspace. It supplies the registered project's registry layer so that loading happens inside the call's deadline.

An in-process host can pass an optional `AbortSignal` to cancel just its invocation, including while the registry closes. This is cooperative cancellation. A host that must stop synchronously blocked agent code needs process isolation.

For example, in an Effect with the platform services available, the host can dispatch a known registration like this.

```ts
const result = yield* invoke(
  {
    alias,
    tool,
    workspace,
    registry: Registry.layer(tool.project, routes),
    deadline,
    signal,
  },
  { message: "Which API should I use?" },
)
```

For the default message mode, the payload accepts exactly one nonblank string field, `message`. Spindle preserves its whitespace. For `input = "structured"`, pass the public object directly, for example `invoke(host, { files: ["src/main.ts"] })`. Spindle sends its compact JSON as one human message. Every public field can reach the model. Each one-shot call owns a fresh in-memory database and supervisor, creates the root, sends the message and waits for its tree to settle. The registration selects one completion policy.

| `completion` | What qualifies as an answer |
| --- | --- |
| `session` (default) | The root ends with `state_stop_session` and the final `state.stopSession({ result })` supplies nonblank text. A later call without a result clears an earlier answer. |
| `reply` | The root ends with `stop_on_response` and the step that ended the turn stored a completed, nonblank assistant message. A follow-up question counts as an answer in this mode. |

Only the committed execution that took the message can supply the answer. If that execution continues after a provisional reply, the reply is discarded. A successor on the root invalidates the previous execution's result. The host never selects a child's answer, a tool return value or a thread key.

Success returns `{ ok: true, text }`. The final text is screened against the live secret values and the thread's current classifications after the supervisor closes. Failures return `{ ok: false, code, message }`.

| Code | Meaning |
| --- | --- |
| `invalid_input` | The caller payload is invalid, exceeds the structured input limit or fails validation at `input` in structured mode. |
| `invalid_config` | The registered project could not load, the target is unsuitable or the settings failed validation. |
| `needs_input` | The root explicitly awaits a human or a child is parked for human input. This can happen during creation. |
| `no_result` | A clean stop produced no answer under the selected policy. |
| `failed` | Delivery, execution or screening failed, another execution took over, or the tree retained queued work. |
| `cancelled`, `timeout` | The optional abort signal fired or the absolute monotonic deadline in nanoseconds elapsed before publication. |

A reply is identified by its stored sequence number. Spindle reads that row after the supervisor closes, so an edit by a message hook changes the answer and a deletion leaves no result.

## Interactive conversations

With [`completion = "interactive"`](../../README.md#let-an-mcp-tool-ask-questions), the initial MCP call creates a private SQLite database. Each [answer batch](structured-invocation.md#interactive-turns) resumes the same root with the original creation arguments. Editing `agents.toml` affects new conversations. Project code and provider credentials can still change between turns.

Keep the same encryption key, session directory and registration across restarts. Spindle checks the alias, canonical project, agent, input and completion modes, configuration ID, question tool and response property. It also checks the workspace's canonical path, device and inode. Replacing the workspace at the same path invalidates the continuation. These checks apply to saved replies too.

### Retrying an answer

A lost reply or a `failed`, `timeout` or `cancelled` error can occur after Spindle accepts an answer batch. Retry `spindle_answer` with the **same continuation and answers**. Spindle admits the batch at most once. If it saved a response, it replays that response, including any next continuation or screened failure, subject to current binding and secret checks.

| Code | What to do |
| --- | --- |
| `in_progress` | The worker may still publish a reply. Retry the same batch later. |
| `already_answered` | Another batch won. Only the original answers can recover its reply. |
| `outcome_unknown` | Spindle accepted the answers and lost the worker before saving a reply. It will never resend them. Check external effects before starting over. |
| `expired` | The question or saved reply is past its retention interval. |
| `conflict` | The conversation changed and can no longer take these answers. |

Neither a saved failure nor an unknown outcome means that external work was undone. A new alias call always starts over. There is no retry key for a lost initial response.

### Retention and cleanup

`--session-ttl` is a retention interval in seconds, separate from the per-call timeout. Supply at least `0.001` seconds. Spindle rounds to milliseconds and checks that the expiry fits its microsecond clock. Each waiting question expires after one interval. Acceptance reserves it while the worker runs. Publishing a reply gives the receipt and any next question a fresh interval. If the worker is lost before publication, retention starts when Spindle confirms the loss. Reads and retries never renew the interval.

Expiry prevents further use of a round. Files remain on disk, including databases from failed starts, completed conversations and interrupted turns. A turn whose worker was killed can leave its thread marked `running` in its file. The saved round still prevents a second delivery, so Spindle does not repair the record. Protect the directory and backups because messages can contain sensitive data. For offline cleanup, finish or abandon all conversations and retries, then stop every server and worker using the directory. Move the whole directory aside, including SQLite sidecar files, create a new private directory at the original path with mode `0700`, and restart. Dispose of the old directory according to your retention policy. Never remove files from a live store.

## CLI lifetime

The [CLI](../../packages/runtime/src/cli/invoke.ts) reads the operator file once per command. The [MCP server](../../packages/runtime/src/platform/mcp.ts) reads it once at startup. For a registered alias, both hosts resolve the registration before starting an isolated [worker](../../packages/runtime/src/platform/invocation-worker.ts). For `spindle_answer`, the worker authenticates the continuation before selecting a project. Discovery sends the alias and registration. Invocation also sends the bound workspace, routes and public payload. The host ignores the worker's standard streams and uses a private request ID to distinguish the result from incidental process messages.

The parent enforces one deadline across input, startup, execution and cleanup. For `--input -` it reads at most 1 MiB of UTF-8 from stdin before starting the worker. The worker receives the remaining time when it is ready. SIGINT and SIGTERM cancel the call. On POSIX the worker runs in a separate process group so a terminal interrupt reaches the parent alone. The parent can terminate a worker blocked in synchronous code and waits for it to exit before printing a result. An unexpected worker exit fails the call. The host never retries automatically.

A forced stop can skip agent cleanup. A guard thread in the worker watches a pipe that the parent holds, so the worker ends even if the parent is killed while a tool blocks in synchronous code. On POSIX, ending a worker also ends the processes that its tools started, except those that a tool detached. A tool that would detach a child only to stop it later can compare `SPINDLE_WORKER_GROUP` with its own process ID. When they match, Spindle ends the whole group with the call, so the child needs no group of its own. External changes and detached processes may outlive the worker. The workspace selects inputs and does not restrict access to files, environment variables or the network.
