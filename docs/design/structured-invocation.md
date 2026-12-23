# Structured input for registered agents

**Implementation status.** The runtime supports both message and structured input for [internal discovery](../../packages/runtime/src/invocation/describe.ts) and [invocation](workspace-settings.md#invoking-a-registered-agent). The [CLI](../../README.md#invoke-a-registered-agent) and [MCP server](../../README.md#use-agents-in-codex-and-claude-code) expose both operations.

## What the caller sees

An API expert can ask the caller for a package, a question and an optional preference. A model calling `ask_package` supplies these arguments directly.

```json
{
  "package": "effect",
  "question": "How do I define a service?",
  "include_examples": false
}
```

The CLI takes the same object inline or reads it from stdin.

```sh
spindle invoke ask_package --input '{"package":"effect","question":"How do I define a service?","include_examples":false}'
spindle invoke ask_package --input - --json < question.json
```

There is no extra `input` wrapper, generic instruction or repeated question for the caller to supply. An agent that reviews changes could instead take `{"files":["src/main.ts"],"focus":"correctness"}`. It needs no prose field at all.

## What the author and operator choose

The author declares the public object under one named field in the side A prompt's ordinary `requiredSchema`. The remaining fields belong to the host. For example, this expert can also run on a host that supplies no workspace settings.

```ts
import type { ToolArgs } from "@standardagents/spec"
import { z } from "zod"

const input = z.strictObject({
  package: z.string().min(1).describe("Installed package name"),
  question: z.string().min(1).describe("API question"),
  include_examples: z.boolean().optional(),
})

const requiredSchema = z.object({
  input,
  workspace: z.string().optional(),
  config: z.object({ format: z.enum(["brief", "explained"]).optional() }).optional(),
}) satisfies ToolArgs
```

The operator opts this alias into structured calls in the [operator file](../../README.md#register-agent-tools).

```toml
[tools.ask_package]
project = "/opt/agents/package-api-expert"
agent = "package_api_expert"
description = "Answer an API question using the installed package."
input = "structured"
config_id = "acme.package_api_expert"
completion = "session"
```

`input` accepts `"message"` (the default) or `"structured"`. A preexisting prompt with a field called `input` never changes the published contract by itself. The operator selects a mode without maintaining another copy of the schema. Older Spindle versions reject the new registration field.

The convention belongs to the adapter. The agent imports no Spindle APIs. Another host can supply the same creation arguments and human message. This changes neither the Standard Agent Specification nor internal handoffs, subagent creation, the Client API or `spindle run`.

## One call through the runtime

In [`invoke(host, payload)`](../../packages/runtime/src/invocation/invoke.ts), the host binds the registration, project, workspace, routes, deadline and cancellation. The caller supplies only the public payload. The registration determines its meaning even if a structured tool declares a field called `message`.

| Registration | Public payload | Root arguments without `config_id` | One human message |
| --- | --- | --- | --- |
| `message` | Exactly `{ message: string }`, nonblank | `{}` | The original string, preserving whitespace |
| `structured` | Object matching the declared input | `{ input: payload }` | Compact JSON serialization of the same original object |

With `config_id`, add the existing canonical `workspace` and selected `config` in either mode. In a repository with `format = "brief"`, the expert's creation hook receives this object in `state.arguments`.

```json
{
  "workspace": "/work/runtime",
  "config": { "format": "brief" },
  "input": {
    "package": "effect",
    "question": "How do I define a service?",
    "include_examples": false
  }
}
```

Build these fields explicitly. Never merge caller keys into root arguments, registration options or the worker request. A declared task field named `workspace` would stay at `state.arguments.input.workspace` and have no effect on host selection. Without `config_id`, skip `agents.toml` entirely. Neither the project nor the operator supplies per-call input defaults.

1. For structured input, `invoke` takes a [plain JSON snapshot](../../packages/runtime/src/store/json.ts) before it returns the Effect. The compact object must fit in 1 MiB of UTF-8. Use it for both arguments and message. Preserve omitted fields, explicit nulls where allowed, `false`, zero and array order. Reject non-JSON values, sparse arrays, non-finite numbers and unsafe integers before a lossy serialization or IPC transfer. Use strings for exact identifiers outside the safe integer range.
2. Resolve the same visible target and side A prompt for inspection and execution. Check the registration against the declaration. Read workspace settings once on invocation. Pass the original assembled arguments through [normal root creation](../../packages/runtime/src/execution/trigger.ts). Let the full schema validate them together before writing rows, running creation hooks or starting children. Do not parse the input separately and feed the result back into the schema.
3. After creation, call `supervisor.send` once. Creation alone starts no root turn. The human message gives the model the task in the user role and preserves normal inbound hooks, cancellation, delivery tracking and [completion rules](workspace-settings.md#invoking-a-registered-agent). The JSON contains only the public object. Never append workspace settings or inject caller text into the system prompt automatically.

The object in `ThreadState.arguments.input` is the source for tools and hooks. A message hook can edit the model's view without rewriting creation arguments. Code needing validated data should use the author's schema on the original value. [Prompt interpolation](secrets.md#2-thread-arguments-and-prompt-interpolation) keeps its existing render-time validation. Agents should tell the model to expect a JSON request and avoid interpolating the same input again.

**Every public field can reach the provider.** Treat it like user chat. Keep credentials and private host data out. A message filter runs too late to protect data from creation hooks. A tool that needs private arguments requires a different contract.

## Publish the input shape once

The internal `describeTool(alias, registration)` operation returns `{ name, description, inputSchema }`. It uses the operator description first, then the agent's `toolDescription`, and requires nonblank text for publication. It loads trusted project code and resolves the same target as root creation. It stops before the Client API checks which agents accept empty arguments, so discovery never needs to try a sample input. It reads no workspace settings, creates no threads and requests no inference.

`spindle tools describe <alias> --json` runs this operation in an isolated worker under a deadline and prints the object directly on success. Failures use the invocation error envelope and exit 1. `spindle tools list` reads only the operator file.

For message mode, publish the existing closed object with one required nonblank string. For structured mode, project **only** the declared `input` subtree. The expert publishes this `inputSchema`.

```json
{
  "type": "object",
  "properties": {
    "package": { "type": "string", "minLength": 1, "description": "Installed package name" },
    "question": { "type": "string", "minLength": 1, "description": "API question" },
    "include_examples": { "type": "boolean" }
  },
  "required": ["package", "question"],
  "additionalProperties": false
}
```

Start with a conservative subset of the pinned package's `ToolArgs`.

- Require a named, strict object at `requiredSchema.shape.input`. Support strict nested objects, arrays, strings, booleans, finite numbers, string enums, optional fields and nullable values. Every object rejects unknown keys. An empty call `{}` works when there are no required fields. Missing differs from `null`. Other required root fields must be supplied by the active workspace binding.
- Inspect declarations before conversion. Reject open or stripping objects, records, unknown values, coercion, defaults, transforms, recursion and unsupported unions within the public subtree. Keep workspace schema rules unchanged. In particular, exporting a Zod default can execute its factory during discovery. Use an optional public field and let the agent choose its fallback when omitted.
- Follow the runtime's [input schema conversion](../../packages/runtime/src/execution/provider-tools.ts) with `io: "input"`. Keep field descriptions and representable constraints. Exclude arbitrary metadata, defaults and examples. Reject non-finite bounds, invalid lengths and explicit regex flags other than `u`, since conversion loses flags. Never fall back to an unconstrained object, a text tool or the full root schema.
- Discovery describes shape. The full root schema remains authoritative for refinements such as whether a package and question make sense together. Never probe it with fabricated values. Recheck the loaded declaration on every call, including calls made after an installed agent changes.

## Transport and failures

The CLI accepts exactly one of `-m/--message` and `--input`. The former is shorthand for the payload `{ message: value }` on message registrations only. The latter reads one UTF-8 JSON object inline or from stdin with `-`. Never guess from a leading brace or interpret a value as a file path. Thus `-m '{"x":1}'` still sends literal text to a message tool. `--json` continues to select **output** only.

Apply the runtime’s 1 MiB limit to both the incoming UTF-8 document and the compact object passed to the worker. Bound stdin while reading. Charge reading, startup, loading, execution and cleanup to the same deadline. Preserve cancellation while waiting for EOF. Leave existing message limits unchanged. The MCP host passes the decoded object through the same snapshot and compact-size check.

| Failure | Result |
| --- | --- |
| Missing or conflicting input switches, malformed JSON, non-object, oversized input, unknown or invalid task field | `invalid_input` |
| Bad registration, unsupported declaration, missing host binding, bad workspace settings | `invalid_config` |
| Full schema validation rejects the arguments | In structured mode, a first issue rooted at `input` becomes `invalid_input`. All other root validation failures, including unscoped errors and thrown schema code, become `invalid_config`. Authors should attach caller-correctable refinements to `input`. |

Carry the source of a validation failure through [argument validation](../../packages/runtime/src/execution/arguments.ts) as typed data. Never infer it from diagnostic strings. Mention only known declared fields, for example `Invalid input field include_examples`. Never echo arbitrary keys, values, schema messages or exception text. Preserve bounded, screened errors, exit statuses and the existing `{ ok: true, text }` or `{ ok: false, code, message }` envelope. Interactive tools use the MCP response contract below.

## Interactive turns

[Register an interactive alias](../../README.md#let-an-mcp-tool-ask-questions) with either input mode. `spindle tools describe` checks the question binding and publishes the initial input schema without creating a conversation. `spindle invoke` runs the same conversation with one process per turn, using the alias `spindle_answer` for replies. The continuation is bound to the alias, project, workspace and session directory rather than to a process. MCP appends instructions to interactive descriptions, including one to tell the user what was asked and answered, and advertises one shared `spindle_answer` tool. On MCP revisions `2025-06-18` and `2025-11-25`, each successful turn returns the same object in `structuredContent` and as JSON text (alongside `outputSchema` on `tools/list`). On earlier supported revisions (`2024-11-05` and `2025-03-26`), Spindle returns the JSON text without `outputSchema` or `structuredContent`.

Give the root a prompt on side A and `{ human: true }` on side B. Offer the question tool in the prompt's `tools`. For example, set `stopTool: "ask_caller"` and `stopToolResponseProperty: "turn"` on side A. Both names must be nonblank. To ask a question, have that tool return a successful result like this.

```ts
const turn = {
  questions: [{ id: "target", prompt: "Which Node version does CI run?" }],
  progress: "Reviewing web-api",
  result: { package: "web-api" },
}
return { status: "success", result: JSON.stringify({ turn }) }
```

The extracted object must have a nonempty array of questions with unique IDs. Each `id` and `prompt` must be a nonblank string. The `progress` string and partial `result` object are optional. Spindle adds `status: "needs_input"` and a fresh opaque `continuation` when the root stops on the question tool. An ordinary reply or a waiting child cannot produce a successful question.

Calling the question tool ends the turn even when the tool fails, because the specification stops the side when the tool is called. If the tool returns no valid question, for example because its own `stopSession` call rejected, the caller receives `no_result`.

Send the continuation and exactly one nonblank answer per ID to `spindle_answer`. The agent receives a single user message in question order, such as `{"answers":[{"id":"target","answer":"24"}]}`. The continuation stays out of the message. Use `includeChat: true` to see the conversation and `includePastTools: true` if the prompt needs earlier tool results. Use `state.setValue` for durable work. `state.context` ends with the execution.

Any turn can finish with `await state.stopSession({ result: JSON.stringify({ target: "24" }) })`. Spindle returns `{"status":"completed","result":{"target":"24"}}`. A final result must be a JSON object. Answer requests and complete response objects must fit in 1 MiB. Each call has its own deadline and the agent's session limits still apply. See [workspace binding, retries and retention](workspace-settings.md#interactive-conversations).

## Status lines while a call runs

An invocation worker can send its host short status lines before the result. `spindle invoke --jsonl` prints them. `spindle mcp` does not request them yet.

An author writes a line with `state.emit("spindle.progress", "Reading src/auth.ts")`. The data must be a string. Until the first such line, [the worker](../../packages/runtime/src/invocation/progress.ts) reports `Using <tool>` as each tool call starts, in child threads too. After it, only the author's lines are sent.

- The caller may have written the work under review, so the worker never adds model text, tool arguments or other events. Authors must keep unshared findings out of their own lines.
- Each line is redacted with its thread's secrets, joined onto one line and cut to 512 characters. A line equal to the previous one is skipped.
- Delivery is best effort. A burst keeps the latest 64 lines, and the result never waits for a queued line.
- `--progress-interval` prints at most one line per interval and keeps the newest. A coding agent that wakes for every line pays for a model turn each time.

## Delivery

1. **Registration and discovery (implemented).** Discovery projects the public schema and excludes workspace settings. It rejects unsupported declarations without probing default factories or refinements.
2. **Invocation (implemented).** The runtime binds the snapshot and classifies validation failures. [Invocation tests](../../packages/runtime/test/invocation/invoke.test.ts) exercise both modes with and without `config_id`. [Root tests](../../packages/runtime/test/invocation/root.test.ts) check that validation failures leave no threads, hooks or inference calls.
3. **CLI and worker (implemented).** The worker receives the payload separately from the alias, workspace and request ID. [CLI tests](../../packages/runtime/test/cli/invoke.test.ts) cover inline and piped JSON, open pipes, byte limits, noisy definitions and a changed schema between discovery and invocation.
4. **MCP over stdio (implemented).** The [adapter](../../packages/runtime/src/platform/mcp.ts) serves one tool per alias. Each `tools/list` reloads the definitions and lists registered tools in alias order. A failed description fails the list and names the alias. An unknown tool name is a protocol error. For known tools, `tools/call` sends the public arguments to the invocation worker. Missing arguments mean `{}`. For `session` and `reply`, the selected answer becomes one text block. An invocation failure sets `isError` and includes the code and screened message.

The server shares four worker slots across requests to bound concurrent process creation. Queue time counts against each request's deadline. [Subprocess tests](../../packages/runtime/test/cli/mcp.test.ts) cover protocol output, concurrent calls, cancellation, disconnects, timeouts and workspace changes.
