---
title: Definition builders
description: Exact TypeScript options, signatures, and return shapes for every @standardagents/spec 0.2.0 definition builder.
---

Every definition module under `agents/` exports a default value returned by one of the builders in `@standardagents/spec` (`0.45.13`, implementing `SPEC_VERSION = "0.2.0"`).

## `defineAgent(options)`

Place under `agents/agents/<name>.ts`.

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `name` | `string` | Yes | `snake_case` identifier |
| `sideA` | `SideConfig` | Yes | `HumanSide \| PromptSide \| HandlerSide` |
| `sideB` | `SideConfig` | Yes | `HumanSide \| PromptSide \| HandlerSide` (both human rejected) |
| `maxSessionTurns` | `number` | No | Total exchange cap across both sides (`null` rejected) |
| `exposeAsTool` | `boolean` | No | Default `false`. Required `true` when named in a prompt's `tools` |
| `primary` | `boolean` | No | Default `true`. `false` hides from `GET /agents?primary=true` |
| `toolDescription` | `string` | If `exposeAsTool` | Shown to callers when exposed as a tool |
| `description` | `string` | No | Human-readable agent description |
| `icon` | `string` | No | Optional UI icon identifier |
| `env` | `Record<string, string>` | No | Default thread environment values |
| `hooks` | `HookIds[]` | No | Fallback hooks when prompt omits `hooks`, plus at-rest hooks |
| `parentHooks` | `ParentHookRequirement[]` | No | `{ hook, reason, stage?: "before_parent" \| "after_parent" }` |
| `packageName`, `version`, `author`, `license` | `string` | No | Package metadata fields |

### Side configurations

| Backing | Allowed fields | Disallowed fields |
| --- | --- | --- |
| `HumanSide` | `human: true`, `label?` | `subagents`, prompt and handler options |
| `PromptSide` | `prompt`, `label?`, `subagents?`, `stopOnResponse?` (default `true`), `stopTool?`, `stopToolResponseProperty?`, `maxSteps?`, `sessionStop?`, `sessionFail?`, `sessionStatus?` | `human`, `handler` |
| `HandlerSide` | `handler`, `label?`, `subagents?` | `human`, `prompt`, prompt stop/step options |

`sessionStop`, `sessionFail`, and `sessionStatus` use `{ name, messageProperty?, attachmentsProperty? }` (`attachmentsProperty` accepts a path string or `string[]`).

### `SubagentRelationship`

| Field | Type | Default | Notes |
| --- | --- | --- | --- |
| `agent` | `string` | Required | Local name or qualified `pkg/agent` / `@scope/pkg/agent` |
| `as` | `string` | Unqualified `agent` | Relationship alias. Cannot be `subagents`, `subagent_create`, or `subagent_message` |
| `description` | `string` | Child `toolDescription` | Overrides child description shown to the parent model |
| `maxInstances` | `number` | Unbounded | Caps live child threads for this relationship |
| `blocking` | `boolean` | `false` | Pause `subagent_create` or `subagent_message` until child settles |
| `parentCommunication` | `"implicit" \| "explicit"` | `"implicit"` | Implicit delivers `stopSession` and `notifyParent` updates to parent |
| `scopedEnv` | `string[]` | None | Env keys transferred sealed into child `thread_env` |
| `immediate` | `boolean \| { nameEnv?, descriptionEnv?, scopedEnv? }` | `false` | Spawns child inside parent creation transaction |
| `initUserMessageProperty` | `string` | None | Field on child side A `requiredSchema` delivered as initial user text |
| `initAttachmentsProperty` | `string` | None | Field delivering initial file attachments |
| `initAgentNameProperty` | `string` | None | Field stored as child thread tag `name:<value>` |
| `optional` | `string` | None | Env variable flag (`"true"`, `"1"`, `"yes"`, case-insensitive) |
| `hidden` | `boolean` | `false` | Excludes relationship from model tools and `subagents` list |

## `definePrompt(options)`

Place under `agents/prompts/<name>.ts`.

| Field | Type | Default | Notes |
| --- | --- | --- | --- |
| `name` | `string` | Required | `snake_case` identifier |
| `toolDescription` | `string` | Required | Non-empty description |
| `model` | `Models` | Required | Target model definition name |
| `prompt` | `string \| PromptPart[]` | Required | `PromptPart`: `{ type: "text", content }`, `{ type: "include", prompt }`, or `{ type: "env", property }` |
| `includeChat` | `boolean` | `false` | Include prior thread messages |
| `includePastTools` | `boolean` | `false` | Include prior tool calls and tool results |
| `parallelToolCalls` | `boolean` | Unset | Forwarded to provider when supported |
| `toolChoice` | `"auto" \| "none" \| "required"` | `"auto"` | Tool selection constraint |
| `requiredSchema` | `ZodObject` | None | Schema for prompt-as-tool calls, thread args, and `input = "structured"` |
| `variables` | `VariableDefinition[]` | None | `{ name, type: "text" \| "secret", required, scoped?, description }` |
| `tools` | `(Callables \| SubpromptConfig \| PromptToolConfig)[]` | None | Offered tools, subprompts, and exposed agents |
| `env` | `Record<string, string>` | None | Prompt-tier default environment values |
| `reasoning` | `{ level?, maxTokens?, exclude?, include? }` | None | `level` 0 to 100, `include` defaults `true` |
| `recentImageThreshold` | `number` | `10` | Message window searched for multimodal images |
| `providerOptions` | `Record<string, unknown>` | None | Overrides `model.providerOptions` |
| `hooks` | `HookIds[]` | None | Overrides `agent.hooks` while this prompt executes |
| `historyLimit` | `number` | Ignored | Ignored by Spindle so full history stays visible |

## `defineTool(options)`

Place under `agents/tools/<name>.ts`. Filename determines the tool name.

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `description` | `string` | Yes | Tool description sent to models |
| `args` | `ZodObject` | No | Allowed Zod types up to nesting depth 7 |
| `execute` | `(state, args?) => Promise<ToolResult>` | Yes | Returns `{ status: "success" \| "error", result?, error?, error_code?, error_data?, stack?, attachments? }` |
| `variables` | `VariableDefinition[]` | No | Declared env variable classifications |
| `uses` | `readonly string[]` | No | Pass `as const` to constrain `queueTool` and `invokeTool` |
| `executionMode` | `"local" \| "provider"` | No | Default `"local"` |
| `executionProvider` | `string` | No | Provider identifier for provider-executed tools |
| `progressArgument` | `string` | No | Arg name emitting streamed `tool_call_started` progress events |
| `annotations` | `Record<string, unknown>` | No | Non-behavioral metadata |

## `defineHook(options)`

Place under `agents/hooks/<name>.ts`. All 14 thread hooks receive `state: ThreadState` first and `context: HookExecutionContext` last.

| Hook (`hook` property) | Signature |
| --- | --- |
| `after_thread_created` | `(state, context) => Promise<void>` |
| `after_subagent_created` | `(state, childState, context) => Promise<void>` |
| `after_system_message` | `(state, systemMessage, context) => string \| Promise<string \| null \| undefined> \| null \| undefined` |
| `filter_messages` | `(state, messages, context) => Promise<Message[]>` |
| `prefilter_llm_history` | `(state, messages, context) => Promise<LLMMessage[]>` |
| `before_create_message` | `(state, message, context) => Promise<Message>` |
| `after_create_message` | `(state, message, context) => Promise<void>` |
| `before_update_message` | `(state, messageId, updates, context) => Promise<Record<string, unknown>>` |
| `after_update_message` | `(state, message, context) => Promise<void>` |
| `before_store_tool_result` | `(state, toolCall, toolResult, context) => Promise<HookToolResult>` |
| `after_tool_call_success` | `(state, toolCall, toolResult, context) => Promise<HookToolResult \| null>` |
| `after_tool_call_failure` | `(state, toolCall, toolResult, context) => Promise<HookToolResult \| null>` |
| `tool_call_started` | `(state, toolCall, progress, context) => Promise<void>` |
| `tool_call_done` | `(state, toolCall, toolResult, context) => Promise<void>` |

Spindle rejects the three Draft Users hooks (`user_client_attached`, `user_client_detached`, `user_value_changed`) with `hook_type_invalid`.

## `defineModel`, `defineProvider`, `defineHandler`, `defineEffect`

- **`defineModel({ name, provider, model, includedProviders?, fallbacks?, inputPrice?, outputPrice?, cachedPrice?, capabilities?, providerOptions?, providerTools? })`**: `name` cannot contain spaces. `capabilities` accepts `reasoningLevels`, `supportsImages`, `supportsToolCalls`, `supportsStreaming`, `supportsJsonMode`, `maxContextTokens`, and `maxOutputTokens`.
- **`defineProvider({ name, label?, baseProvider, config?, overrides?, createFetch? })`**: `config` accepts `providerEnv(name, opts?)`, `providerValue(val)` (aliased `providerConst`), bare literals, or nested maps. Return `async` functions from `overrides` if returning `null` intentionally.
- **`defineHandler({ description?, execute })`**: `execute: (state, message) => Promise<void>` under `agents/handlers/<name>.ts`.
- **`defineEffect(description, [args,] handler)`**: Positional arguments under `agents/effects/<name>.ts`. `handler` receives `(state, args?)`.

## `defineThreadEndpoint`, `defineController`, and `decide`

- **`defineThreadEndpoint(handler, options?)`**: `handler` signature `(req: Request, state: ThreadState, params: Record<string, string>, auth: { caller: ThreadUser \| null; threadAccess: boolean }) => Response \| Promise<Response>`. `options.access` defaults to `"authenticated"` (or `"public"`).
- **`defineController(controller, options?)`**: Receives `ControllerContext` and returns `Response | ReadableStream | string | object | null | void`.
- **`decide(state, options)`**: Evaluates `choice`, `score`, or `boolean` questions against `options.provider` (`DecisionProviderFactory`), `options.model`, `options.context`, and optional `options.signal`.
