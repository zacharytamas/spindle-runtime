---
title: ThreadState and ExecutionState
description: Complete property and method lookup for ThreadState and ExecutionState in Spindle.
---

Tools, hooks, handlers, effects, and thread endpoints receive a `ThreadState` handle scoped to their calling flow, depth, secret set, and deadline.

## `ThreadState` properties

| Property | Type | Notes |
| --- | --- | --- |
| `threadId` | `string` | Unique thread UUID |
| `agentId` | `string` | Stored owning agent name |
| `userId` | `string \| null` | Always `null` in Spindle while Users spec is Draft |
| `createdAt` | `number` | Creation timestamp in microseconds |
| `children` | `SubagentRegistryEntry[]` | Lazy-loaded snapshot cached per handle |
| `terminated` | `number \| null` | Termination timestamp in microseconds, or `null` |
| `arguments` | `Record<string, unknown>` | Deep-frozen original creation/invocation arguments |
| `execution` | `ExecutionState \| null` | Active execution handle, or `null` at rest |
| `context` | `Record<string, unknown>` | Mutable execution-scoped scratchpad (never persisted) |
| `skills` | `SkillsNamespace` | Thread-scoped skills library interface |
| `runtimeStreams` | `RuntimeStreams \| undefined` | Defined only when embedding host provides `RuntimeStreamHost` |

## `ExecutionState` (`state.execution`)

| Member | Type | Notes |
| --- | --- | --- |
| `flowId` | `string` | Active flow identifier |
| `currentSide` | `"a" \| "b"` | Side currently executing |
| `stepCount` | `number` | Total model steps in this execution |
| `sideAStepCount` | `number` | Cumulative steps executed by Side A in the current execution flow |
| `sideBStepCount` | `number` | Cumulative steps executed by Side B in the current execution flow |
| `stopped` | `boolean` | True after `stop()` is called |
| `stoppedBy` | `"a" \| "b" \| undefined` | Side that stopped the run |
| `messageHistory` | `Message[]` | Fresh deep copy of thread messages |
| `abortSignal` | `AbortSignal` | Aborts when flow is cancelled or timed out |
| `promptPath` | `string[]` | Active nested prompt call path |
| `forceTurn(side)` | `("a" \| "b") => void` | Transfers control to target side after current step |
| `stop()` | `() => void` | Requests cooperative stop after current step |

## Messages and registry

| Method | Signature | Behavior |
| --- | --- | --- |
| `getMessages` | `(options?: GetMessagesOptions) => Promise<MessagesResult>` | `options`: `limit`, `offset`, `order` (`"asc" \| "desc"`), `includeSilent`, `maxDepth` |
| `getMessage` | `(messageId: string) => Promise<Message \| null>` | Fetches one stored message by ID |
| `injectMessage` | `(input: InjectMessageInput) => Promise<Message>` | Roles `"user" \| "assistant" \| "system"`. Runs create hooks, never starts execution |
| `updateMessage` | `(messageId: string, updates: MessageUpdates) => Promise<Message>` | Updates `content` and top-level `metadata` only |
| `deleteMessage` | `(messageId: string) => Promise<boolean>` | Cascades to owned `tool` results. Rejects on open tool calls |
| `queueMessage` | `(input: QueueMessageInput) => Promise<void>` | Roles `"user" \| "assistant"`. Commits to queue and triggers idle thread |
| `loadModel` | `<T = unknown>(name: string) => Promise<T>` | Loads resolved model definition |
| `loadPrompt` | `<T = unknown>(name: string) => Promise<T>` | Loads resolved prompt definition |
| `loadAgent` | `<T = unknown>(name: string) => Promise<T>` | Loads resolved agent definition |
| `getModelNames`, `getPromptNames`, `getAgentNames` | `() => string[]` | Lists visible definition names in current namespace |

## Subagents, lifecycle, and environment

| Method | Signature | Behavior |
| --- | --- | --- |
| `getChildThread` | `(referenceId: string) => Promise<ThreadState \| null>` | Returns relayed child handle fenced to caller and child flows |
| `getParentThread` | `() => Promise<ThreadState \| null>` | Returns relayed handle to parent thread |
| `notifyParent` | `(content: string) => Promise<void>` | Queues notification to parent thread |
| `setStatus` | `(status: string) => Promise<void>` | Sets `statusText` shown when child is `running` or `idle` |
| `stopSession` | `(options?: { result?, notifyParent?, status? }) => Promise<void>` | Ends current session and notifies parent/waiters |
| `terminate` | `() => Promise<void>` | Terminates thread and all descendants in one transaction |
| `status` | `() => Promise<ThreadStatus>` | Returns `{ state: "idle" \| "running" \| "failed", since, reason }` |
| `env` | `(propertyName: string) => Promise<string>` | Resolves across 5 precedence levels (`thread_env`, `agent.env`, `PromptToolConfig.env`, `prompt.env`, `instanceEnv`). Throws if unset |
| `instanceEnv` | `(propertyName: string) => Promise<string \| undefined>` | Reads host process environment directly |
| `envType` | `(propertyName: string) => Promise<"text" \| "secret">` | Returns strictest classification across active sources |
| `setEnv` | `(propertyName: string, value: string, options?: { type?: "text" \| "secret" }) => Promise<void>` | Stores sealed value in `thread_env` (new keys default to `"secret"`) |

## Tools, effects, KV store, files, and isolated code

| Method | Signature | Behavior |
| --- | --- | --- |
| `queueTool` | `(toolName: string, args: Record<string, unknown>) => void` | Enqueues synthetic function tool call for owning side |
| `invokeTool` | `(toolName: string, args: Record<string, unknown>) => Promise<ToolResult>` | Executes tool inline (`claimDirect` if invoked at rest) |
| `scheduleEffect` | `(name: string, args: Record<string, unknown>, delay?: number) => Promise<string>` | Schedules registered effect after optional delay in milliseconds |
| `getScheduledEffects` | `(name?: string) => Promise<ScheduledEffect[]>` | Lists pending scheduled effects on thread |
| `removeScheduledEffect` | `(id: string) => Promise<boolean>` | Removes pending effect. Returns `false` once started |
| `runAgent` | `(agentName: string) => Promise<void>` | Enqueues run-scoped agent override without changing `agentId` |
| `emit` | `(event: string, data: unknown) => void` | Broadcasts WebSocket `event` frame (redacted) |
| `getValue` | `<T = unknown>(key: string) => Promise<T \| null>` | Reads JSON value from `kv` |
| `setValue` | `(key: string, value: unknown) => Promise<void>` | Stores plain JSON up to nesting depth 1,000. `null`/`undefined` deletes |
| `writeFile` | `(path: string, data: ArrayBuffer \| string, mimeType: string, options?: WriteFileOptions) => Promise<FileRecord>` | Stores chunked file up to 256 MiB per transaction (Spindle also accepts `ArrayBufferView`) |
| `readFile`, `readFileStream` | `(path: string) => Promise<ArrayBuffer \| null>` / `(path: string, options?: { signal?: AbortSignal }) => Promise<AsyncIterable<FileChunk> \| null>` | Reads whole file or 1 MiB chunks |
| `statFile`, `readdirFile`, `mkdirFile`, `unlinkFile`, `rmdirFile`, `moveFile`, `renameFile`, `getFileStats` | Standard async virtual FS ops | Root is `/`. Paths normalize automatically |
| `grepFiles`, `findFiles` | `(pattern: string) => Promise<...>` | Searches text (`RegExp`) or paths (glob) |
| `getFileThumbnail` | `(path: string) => Promise<ArrayBuffer \| null>` | Always returns `null` in Spindle |
| `runCode` | `(source: string, options?: CodeExecutionOptions) => CodeExecution` | Executes JS/TS inside isolated QuickJS-NG WASM worker |
| `decide` | `(options: DecideOptions<Q>) => Promise<DecisionResult<Q>>` | Calls caller-supplied decision provider |

## Skills and Draft Users methods

- **`state.skills`**: `list()`, `get(name)`, `readFile(name, path)`, `install(files)`, `setEnabled(name, enabled)`, `remove(name)`.
- **Draft Users methods**: `state.user()` always resolves to `null`, while `getUserValue`, `setUserValue`, and `listUserValues` reject because `specification:users` is Draft in 0.2.0.
