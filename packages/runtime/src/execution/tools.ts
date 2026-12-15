import type {
  AttachmentRef,
  LLMProviderInterface,
  Message,
  PromptDefinition,
  PromptToolConfig,
  ProviderRequest,
  ThreadState,
  ToolResult,
} from "@standardagents/spec"
import { Data, Duration, Effect, Predicate, Result } from "effect"
import type { Scope } from "effect"
import { Callback } from "#runtime/execution/callback.ts"
import { learnVariable, lookupEnv, registerVariables } from "#runtime/execution/env.ts"
import type { EnvScope, Secrets } from "#runtime/execution/env.ts"
import type { Execution } from "#runtime/execution/Execution.ts"
import type { executeHandoff } from "#runtime/execution/handoff.ts"
import type { HookScope } from "#runtime/execution/hooks.ts"
import type { commitMessage, WriteContext } from "#runtime/execution/messages.ts"
import { isPlain } from "#runtime/execution/redact.ts"
import type { DirectCrossing } from "#runtime/execution/relayed-code.ts"
import type { SubagentTools } from "#runtime/execution/subagents.ts"
import type { ThreadControl } from "#runtime/execution/thread-state.ts"
import {
  handoffFromThread,
  isAgentTool,
  isFunctionTool,
  isLifecycleName,
  lookupCallable,
} from "#runtime/execution/turn.ts"
import type {
  AutomatedSide,
  Callable,
  DeclaredTurn,
  FunctionTool,
  LifecycleTool,
  Loaded,
  PromptSideValue,
  ToolEntry,
} from "#runtime/execution/turn.ts"
import type { Definition } from "#runtime/registry/definition.ts"
import type { Registry } from "#runtime/registry/service.ts"
import { newFile, pendingRef, safeMimeType } from "#runtime/store/FileStore.ts"
import type { PendingFile } from "#runtime/store/FileStore.ts"
import { toJson } from "#runtime/store/json.ts"
import type { Chain, FileRefused, KeyNotWellFormed, NewMessage, WriteOrigin } from "#runtime/store/model.ts"
import { isAttachmentRef } from "#runtime/store/schema.ts"
import type { Stores } from "#runtime/store/sqlite.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { describeCause } from "#runtime/untrusted.ts"

export interface ToolCall {
  readonly id: string
  readonly name: string
  readonly arguments: Record<string, unknown> | undefined
  readonly argumentsText: string
  readonly problem: string | undefined
  // Review R7: the arguments as the response stored them, serialized before any user code ran.
  readonly stored?: string
}

export type PromptError = Effect.Error<ReturnType<typeof commitMessage>> | ResultUnreadable | KeyNotWellFormed

export type ToolEnvironment = AutomatedSide | { readonly kind: "agent"; readonly agent: AutomatedSide["agent"] }
export interface ToolContext<T extends ToolEnvironment = ToolEnvironment> {
  readonly thread: import("#runtime/store/model.ts").Thread
  readonly handoff: typeof executeHandoff
  readonly subagents: SubagentTools
  readonly providerOverride: LLMProviderInterface | undefined
  readonly responseFormat: ProviderRequest["responseFormat"]
  readonly generation: Execution["turns"]["generation"]
  readonly expired?: () => boolean
  // Review N3: called when the tool is entered, past its validation and the stop check. Nothing else reads it.
  readonly onEnter?: () => void
  readonly callerMessage?: Message | undefined
  // Review R2: the stored call this context dispatches, its caller message's sequence and its wire id. A nested
  // invokeTool builds its context from the run's, so it never inherits one.
  readonly storedCall?: { readonly seq: number; readonly id: string } | undefined
  readonly promptPath?: readonly string[] | undefined
  readonly runPrompt?: (
    prompt: Loaded<PromptDefinition>,
    entry: ToolEntry | undefined,
    args: Record<string, unknown>,
    caller: Message,
    deadline?: bigint,
  ) => Effect.Effect<ToolOutcome | undefined, PromptError, Registry | Stores>
  readonly secrets: Secrets
  readonly deadlineNanos?: bigint | undefined
  readonly scope: Scope.Scope
  readonly toolTimeout: ((qualifiedName: string) => Duration.Duration | undefined) | undefined
  readonly execution: Execution
  readonly turn: T
  // The hooks of the agent or prompt this context runs under, and the chain of a direct run at rest.
  readonly hooks: HookScope
  readonly chain?: Chain | undefined
  // Design note rule C24: set for a direct run on another thread, whose commits check what they store with its call.
  readonly crossing?: DirectCrossing | undefined
  readonly control: ThreadControl
  readonly stateFor: (
    tool: Loaded<FunctionTool>,
    entry: PromptToolConfig | undefined,
    callback: Callback,
    writeCall: WriteContext["call"],
    secrets?: Secrets,
    callerMessage?: Message,
  ) => ThreadState
}

// A thrown value that is not an Error, such as a plain object, is shown as JSON where it can be.
export const describe = (cause: unknown) => {
  try {
    if (cause instanceof Error) {
      return describeCause(cause)
    }
    const json = JSON.stringify(cause)
    if (json !== undefined) {
      return json
    }
  } catch {
    // JSON can fail on cycles, BigInts, and user-defined getters.
  }
  return describeCause(cause)
}

export class ResultUnreadable extends Data.TaggedError("ResultUnreadable")<{ readonly message: string }> {}

export const notRun = Object.freeze({
  status: "error" as const,
  error: "Spindle did not run this call, because the execution was stopped before the call started.",
})

export const failed = (error: string): ToolResult => ({ status: "error", error })

export const scopeFor = (turn: ToolEnvironment | DeclaredTurn, entry: PromptToolConfig | undefined): EnvScope => ({
  agent: turn.agent.value.env,
  toolEntry: turn.kind !== "agent" && turn.entryEnv ? { ...turn.entryEnv, ...entry?.env } : entry?.env,
  prompt: turn.kind === "prompt" ? turn.prompt.value.env : undefined,
})

const optionalString = (value: unknown) => value === undefined || typeof value === "string"

export const isToolResult = (value: unknown): value is ToolResult =>
  Predicate.isObject(value) &&
  (value.status === "success" || value.status === "error") &&
  optionalString(value.result) &&
  optionalString(value.error) &&
  optionalString(value.error_code) &&
  optionalString(value.stack) &&
  (value.error_data === undefined || Predicate.isObject(value.error_data)) &&
  (value.attachments === undefined || Array.isArray(value.attachments))

const FIELDS = ["status", "result", "error", "error_code", "error_data", "stack", "attachments"] as const

// Reads each field of a returned result once into a plain object, so that a getter on the result runs here and
// later reads cannot throw.
const fieldsOf = (value: unknown) => {
  if (!Predicate.isObject(value)) {
    return value
  }
  const fields: Record<string, unknown> = {}
  for (const key of FIELDS) {
    const field = value[key]
    if (field !== undefined) {
      fields[key] = field
    }
  }
  return fields
}

const skipped = Symbol("skipped")

// A tool reads with the run's declarations and its own.
const toolSecrets = (tool: Loaded<FunctionTool> | Loaded<PromptDefinition>, secrets: Secrets): Secrets => {
  const local: Secrets = { ...secrets, declaredText: new Set(secrets.declaredText) }
  registerVariables(local, tool.value.variables ?? [])
  return local
}

export const learnToolVariables = Effect.fnUntraced(function* (
  scope: EnvScope,
  tool: Loaded<FunctionTool> | Loaded<PromptDefinition>,
  secrets: Secrets,
) {
  const local = toolSecrets(tool, secrets)
  for (const variable of tool.value.variables ?? []) {
    yield* learnVariable(scope, variable.name, local)
  }
  return local
})

const missingVariable = Effect.fnUntraced(function* (tool: Loaded<FunctionTool>, scope: EnvScope, secrets: Secrets) {
  for (const variable of tool.value.variables ?? []) {
    if (!variable.required) {
      continue
    }
    const value = yield* lookupEnv(scope, variable.name, secrets)
    if (value === undefined) {
      return `Tool ${tool.qualifiedName} requires variable ${variable.name}, which has no value`
    }
  }
})

export interface ToolOutcome {
  readonly originalStatus: ToolResult["status"]
  readonly result: ToolResult
}

export const toolFailure = (message: string): ToolOutcome => ({ originalStatus: "error", result: failed(message) })

// A tool is entered: onExecute marks it for its caller, and onEnter tells a sessionStatus binding (review N3).
const enter = (context: ToolContext, onExecute: (() => void) | undefined) => {
  onExecute?.()
  context.onEnter?.()
}

class PreparationTimedOut extends Data.TaggedError("PreparationTimedOut")<{ readonly tool: string }> {
  override get message() {
    return `Tool ${this.tool} timed out at its inherited deadline`
  }
}

// Fix round 1, S8: the inherited absolute deadline bounds the runtime's own preparation of a call too, its resolution
// and its required-variable reads. No user callback runs there, so an expiry ends the call with nothing to wait for.
const preparing = <A, E, R>(
  context: Pick<ToolContext, "deadlineNanos">,
  name: string,
  effect: Effect.Effect<A, E, R>,
) =>
  context.deadlineNanos === undefined
    ? effect
    : new Callback(context.deadlineNanos).within(
        effect,
        Duration.infinity,
        () => new PreparationTimedOut({ tool: name }),
      )

const executePromptTool = Effect.fnUntraced(function* (
  context: ToolContext,
  tool: Loaded<PromptDefinition>,
  entry: ToolEntry | undefined,
  input: unknown,
  onExecute: (() => void) | undefined,
) {
  if (!context.callerMessage || !context.runPrompt) {
    return toolFailure("A prompt tool requires a stored caller message for its parent_id")
  }
  if (!Predicate.isObject(input) || Array.isArray(input)) {
    return toolFailure("A prompt tool requires an object of arguments")
  }
  const encoded = toJson(input)
  if (typeof encoded !== "string") {
    return toolFailure("Prompt arguments must be plain JSON data")
  }
  if (context.execution.stopAtBoundary() || context.execution.signal.aborted) {
    return undefined
  }
  enter(context, onExecute)
  return yield* context.runPrompt(tool, entry, JSON.parse(encoded), context.callerMessage, context.deadlineNanos)
})

const prepareFunctionTool = Effect.fnUntraced(function* (
  context: ToolContext,
  tool: Loaded<FunctionTool>,
  entry: ToolEntry | undefined,
) {
  const scope = scopeFor(context.turn, entry)
  const setup = yield* Effect.result(
    preparing(
      context,
      tool.qualifiedName,
      Effect.gen(function* () {
        const localSecrets = yield* learnToolVariables(scope, tool, context.secrets)
        const missing = yield* missingVariable(tool, scope, localSecrets)
        return { localSecrets, missing }
      }),
    ),
  )
  if (Result.isFailure(setup)) {
    if (setup.failure._tag === "FlowEnded" || setup.failure._tag === "HandleExpired") {
      return Result.fail(undefined)
    }
    return Result.fail(toolFailure(setup.failure.message))
  }
  if (setup.success.missing) {
    return Result.fail(toolFailure(setup.success.missing))
  }
  const { localSecrets } = setup.success
  // Rule C41: the publication and the receipt of a direct run on another thread add the entered tool's declarations.
  context.crossing?.dispatch(localSecrets.names)
  return Result.succeed(localSecrets)
})

const timeoutMessage = (
  name: string,
  timeout: Duration.Duration | undefined,
  inherited: bigint | undefined,
  callback: Callback,
) =>
  timeout === undefined || (inherited !== undefined && callback.deadlineNanos === inherited)
    ? `Tool ${name} timed out at its inherited deadline`
    : `Tool ${name} timed out after ${Duration.format(timeout)}`

const withinToolDeadline = <A, E, R>(
  context: Pick<ToolContext, "deadlineNanos" | "scope">,
  callback: Callback,
  timeout: Duration.Duration | undefined,
  onTimeout: () => string,
  effect: Effect.Effect<A, E, R>,
) =>
  timeout === undefined && context.deadlineNanos === undefined
    ? effect
    : callback.within(effect, timeout ?? Duration.infinity, onTimeout, context.scope)

const parseToolArguments = Effect.fnUntraced(function* (
  context: ToolContext,
  name: string,
  schema: FunctionTool["args"],
  input: unknown,
  operation: string,
  timeout: Duration.Duration | undefined,
  onExecute: (() => void) | undefined,
) {
  const validator = new Callback(context.deadlineNanos)
  if (schema === null) {
    return Result.succeed({ callback: validator, args: undefined as unknown })
  }
  const validate = () => schema.safeParseAsync(input)
  // Interrupting a nested invocation can return notRun while its user-supplied validator is still running.
  const parsing = Effect.tryPromise({
    try: () => (onExecute ? context.execution.call(validator, operation, validate) : validate()),
    catch: (cause) => `Validating the arguments of ${name} threw: ${describe(cause)}`,
  })
  const parsed = yield* Effect.result(
    withinToolDeadline(
      context,
      validator,
      timeout,
      () => timeoutMessage(name, timeout, context.deadlineNanos, validator),
      parsing,
    ),
  )
  const callback = new Callback(validator.deadlineNanos)
  if (Result.isFailure(parsed)) {
    return Result.fail(toolFailure(parsed.failure))
  }
  if (!parsed.success.success) {
    const issues = parsed.success.error.issues
      .map((issue) => `${issue.path.length === 0 ? "(arguments)" : issue.path.join(".")}: ${issue.message}`)
      .join("; ")
    return Result.fail(toolFailure(`The arguments for ${name} do not match its schema. ${issues}`))
  }
  return Result.succeed({ callback, args: parsed.success.data as unknown })
})

// Tools section 9: arguments are validated against the declared schema before execute runs, and anything the
// tool throws or returns becomes a ToolResult rather than a failure of the loop.
export const executeTool = Effect.fn("executeTool")(function* (
  context: ToolContext,
  tool: Callable,
  entry: ToolEntry | undefined,
  input: unknown,
  onExecute?: () => void,
  writeCall?: WriteContext["call"],
) {
  if (context.generation !== context.execution.turns.generation) {
    return undefined
  }
  if (tool.kind === "lifecycle") {
    // A lifecycle call commits its effects, so it is marked entered first, and a stop it causes keeps its result.
    if (context.execution.stopAtBoundary() || context.execution.signal.aborted) {
      return undefined
    }
    enter(context, onExecute)
    return yield* context.subagents.run(context, tool, input, contextOrigin(context), entry)
  }
  if (isAgentTool(tool)) {
    return yield* context.handoff(context, tool, entry, input, () => enter(context, onExecute))
  }
  if (!isFunctionTool(tool)) {
    return yield* executePromptTool(context, tool, entry, input, onExecute)
  }
  const prepared = yield* prepareFunctionTool(context, tool, entry)
  if (Result.isFailure(prepared)) {
    return prepared.failure
  }
  const localSecrets = prepared.success
  const name = tool.qualifiedName
  const schema = tool.value.args ?? null
  const timeout = context.toolTimeout?.(name)
  // Rule C40 and fix round 1, B8: a direct run on another thread waits under the member's label, not the tool's name.
  const operation = context.crossing?.label ?? `tool ${name}`
  const parsed = yield* parseToolArguments(context, name, schema, input, operation, timeout, onExecute)
  if (Result.isFailure(parsed)) {
    return parsed.failure
  }
  const { callback, args } = parsed.success
  const state = context.stateFor(tool, entry, callback, writeCall, localSecrets, context.callerMessage)
  const work = Effect.tryPromise({
    try: () =>
      context.execution.call(callback, operation, () => {
        if (state.execution?.stopped || context.execution.signal.aborted) {
          return skipped
        }
        enter(context, onExecute)
        return schema === null ? tool.value.execute(state) : tool.value.execute(state, args)
      }),
    catch: (cause) => `Tool ${name} threw: ${describe(cause)}`,
  })
  const onTimeout = () => timeoutMessage(name, timeout, context.deadlineNanos, callback)
  const returned = yield* Effect.result(withinToolDeadline(context, callback, timeout, onTimeout, work))
  if (Result.isFailure(returned)) {
    return toolFailure(returned.failure)
  }
  if (returned.success === skipped) {
    return undefined
  }
  const read = yield* Effect.result(
    Effect.try({
      try: () => {
        const result = readResult(returned.success)
        return result && { originalStatus: result.status, result: materializeResult(result) }
      },
      catch: describe,
    }),
  )
  if (callback.pastDeadline) {
    return toolFailure(onTimeout())
  }
  if (Result.isFailure(read)) {
    return toolFailure(`Reading the result of tool ${name} threw: ${read.failure}`)
  }
  const result = read.success
  if (result === undefined) {
    return toolFailure(
      `Tool ${name} returned a value that is not a ToolResult. A tool returns an object with status "success" or "error".`,
    )
  }
  return result
})

export const readResult = (value: unknown): ToolResult | undefined => {
  const result = fieldsOf(value)
  return isToolResult(result) ? result : undefined
}

// The origin of every store write a tool context makes itself, a lifecycle call's or a handoff's. A context reached
// through a handle, or inside a direct run at rest with a chain, gives a handle origin, so the fence checks the
// handle's expiry and every origin of the chain at commit (rule 27). A write with a shorter lifetime than its context
// passes its own expiry.
export const contextOrigin = (context: ToolContext, expired = context.expired): WriteOrigin =>
  expired === undefined && (context.chain?.length ?? 0) === 0
    ? { kind: "flow", flowId: context.execution.flowId }
    : {
        kind: "handle",
        flowId: context.execution.flowId,
        terminated: null,
        expired: expired ?? (() => false),
        ...(context.chain && { chain: context.chain }),
      }

const lifecycle = (name: string, caller: LifecycleTool["caller"]): LifecycleTool | undefined =>
  isLifecycleName(name) ? { kind: "lifecycle", name, caller } : undefined

// Design note rule 9: a model's lifecycle call is checked against the side's flags again when it runs.
const modelLifecycle = (context: ToolContext<PromptSideValue>, name: string) =>
  isLifecycleName(name)
    ? Effect.map(context.subagents.modelView(context.turn, context.execution, context.secrets), (view) =>
        view.length > 0 ? lifecycle(name, "model") : undefined,
      )
    : Effect.undefined

export const runToolCall = Effect.fn("runToolCall")(function* (context: ToolContext<PromptSideValue>, call: ToolCall) {
  if (call.problem !== undefined) {
    return toolFailure(call.problem)
  }
  const exposed = context.turn.tools.get(call.name)
  const runtimeTool = exposed === undefined ? yield* modelLifecycle(context, call.name) : undefined
  if (runtimeTool) {
    return yield* executeTool(context, runtimeTool, undefined, call.arguments)
  }
  if (exposed === undefined) {
    const offered = [...context.turn.tools.keys()]
    return toolFailure(
      `The model called ${call.name}, which prompt ${context.turn.prompt.qualifiedName} does not offer.${offered.length === 0 ? "" : ` It offers ${offered.join(", ")}.`}`,
    )
  }
  return yield* executeTool(context, exposed.tool, exposed.entry, call.arguments)
})

// Tools section 2.1: a supplied uses list limits the targets a tool may invoke or queue by name. An empty list
// permits none, and an omitted list permits any. Review finding 1: each entry resolves in the caller's own namespace
// and must name the very callable the target resolved to, because one spelling can name a different tool in another
// package. A lifecycle tool is the runtime's and is named only by its own name. A name that resolves to nothing is
// compared as spelled, so the refusal says that nothing has that name.
const outsideUses = Effect.fnUntraced(function* (
  caller: Loaded<FunctionTool>,
  name: string,
  target: Loaded<unknown> | LifecycleTool | undefined,
) {
  const { uses } = caller.value
  if (uses === undefined || uses === null) {
    return undefined
  }
  for (const entry of uses) {
    if (target === undefined ? entry === name : target.kind === "lifecycle" && entry === target.name) {
      return undefined
    }
    if (target?.kind !== "lifecycle" && !isLifecycleName(entry) && (yield* lookupCallable(entry, caller)) === target) {
      return undefined
    }
  }
  return `Tool ${caller.qualifiedName} does not list ${name} in uses`
})

export class QueueRefused extends Data.TaggedError("QueueRefused")<{ readonly message: string }> {}

// Tools section 2.1: queueTool throws for a target outside a supplied uses list. It also throws for a name that
// resolves to no callable definition, so that nothing is queued that could never run.
export const queueTarget = Effect.fn("queueTarget")(function* (
  caller: Loaded<FunctionTool> | undefined,
  from: Definition | undefined,
  name: string,
  threadId: string,
  source?: ToolEnvironment["agent"],
  declares = false,
) {
  const runtimeTool = declares ? lifecycle(name, "code") : undefined
  const target = runtimeTool ?? (yield* lookupCallable(name, from))
  const outside = caller === undefined ? undefined : yield* outsideUses(caller, name, target)
  if (outside !== undefined) {
    return yield* new QueueRefused({ message: outside })
  }
  if (!target) {
    return yield* new QueueRefused({ message: `No tool named ${name} is defined` })
  }
  if (target.kind === "lifecycle") {
    return { qualifiedName: target.name, kind: target.kind }
  }
  if (isAgentTool(target)) {
    const thread = yield* (yield* ThreadStore).getThread(threadId)
    const problem = yield* handoffFromThread(thread.agentId, source, target)
    if (problem) {
      return yield* new QueueRefused({ message: problem })
    }
  }
  return target
})

// Tools section 2.1: a call by name resolves to its callable, or to the error that a target outside a supplied uses list
// or a name that resolves to nothing gives. Design note rule C15 reads it before a relayed claim too.
export const callTarget = Effect.fnUntraced(function* (
  caller: Loaded<FunctionTool> | undefined,
  from: Definition | undefined,
  name: string,
  declares: boolean,
) {
  const target = (declares ? lifecycle(name, "code") : undefined) ?? (yield* lookupCallable(name, from))
  const outside = caller === undefined ? undefined : yield* outsideUses(caller, name, target)
  if (outside !== undefined) {
    return Result.fail(outside)
  }
  if (!target) {
    return Result.fail(`No tool named ${name} is defined`)
  }
  return Result.succeed(target)
})

// Tools section 2.1: invokeTool returns an error result for a target outside a supplied uses list.
export const invokeTool = Effect.fn("invokeTool")(function* (
  context: ToolContext,
  from: Definition | undefined,
  caller: Loaded<FunctionTool> | undefined,
  name: string,
  input: unknown,
  onExecute: () => void,
  writeCall?: WriteContext["call"],
) {
  const declares = context.subagents.declares(context.turn, context.execution)
  const resolved = yield* preparing(context, name, callTarget(caller, from, name, declares)).pipe(
    Effect.catchTag("PreparationTimedOut", (late) => Effect.succeed(Result.fail(late.message))),
  )
  if (Result.isFailure(resolved)) {
    return failed(resolved.failure)
  }
  const target = resolved.success
  // Rule 46: a lifecycle call from code resolves its transfers in the env its calling tool reads, with that tool's
  // declarations even when the prompt does not list it (review finding 8).
  const exposedAs = target.kind === "lifecycle" ? caller : target
  const entry =
    context.turn.kind === "prompt"
      ? [...context.turn.tools.values()].find((exposed) => exposed.tool === exposedAs)?.entry
      : undefined
  const reads =
    target.kind === "lifecycle" && caller ? { ...context, secrets: toolSecrets(caller, context.secrets) } : context
  return (yield* executeTool(reads, target, entry, input, onExecute, writeCall))?.result ?? notRun
})

export const REF_FIELDS = ["type", "id", "path", "name", "mimeType", "size", "width", "height", "description"] as const

export const projectAttachment = (value: unknown, redact: (text: string) => string): AttachmentRef | undefined => {
  if (!Predicate.isObject(value)) {
    return undefined
  }
  const ref: Record<string, unknown> = {}
  for (const key of REF_FIELDS) {
    const field = value[key]
    if (field !== undefined) {
      ref[key] = field
    }
  }
  if (!isAttachmentRef(ref)) {
    return undefined
  }
  return {
    ...ref,
    name: redact(ref.name),
    mimeType: safeMimeType(ref.mimeType, redact),
    ...(ref.description === undefined ? {} : { description: redact(ref.description) }),
  }
}

const contentOf = (result: ToolResult) =>
  result.status === "success"
    ? (result.result ?? "")
    : [result.error, result.result].filter((part) => part !== undefined && part !== "").join("\n\n")

const plural = (count: number, one: string, many: string) => (count === 1 ? one : many)

// Check prototypes before copying fields. Remember each copy so shared getters run once and cycles reach the store.
const copyErrorData = (value: unknown, copies = new Map<object, object>()): unknown => {
  if (value === null || typeof value !== "object") {
    return structuredClone(value)
  }
  const existing = copies.get(value)
  if (existing !== undefined) {
    return existing
  }
  if (!isPlain(value)) {
    throw new TypeError("error_data must be a plain JSON object")
  }
  if (Array.isArray(value)) {
    const copy = new Array<unknown>(value.length)
    copies.set(value, copy)
    // Only indexed elements contribute to the stored JSON array.
    Array.prototype.forEach.call(value, (item: unknown, index: number) => {
      copy[index] = copyErrorData(item, copies)
    })
    return copy
  }
  const copy = {}
  copies.set(value, copy)
  for (const key of Object.keys(value)) {
    Object.defineProperty(copy, key, {
      value: copyErrorData(Reflect.get(value, key), copies),
      enumerable: true,
      writable: true,
      configurable: true,
    })
  }
  return copy
}

// Preserve attachment extensions for result hooks. An uncloneable field still prevents a hook from
// receiving an isolated copy. Only the reference fields survive the later projection for storage.
const snapshotAttachment = <A>(item: A): A => {
  if (!Predicate.isObject(item)) {
    return item
  }
  const keys = new Set([...Object.keys(item), ...REF_FIELDS, "data"])
  const fields = []
  for (const key of keys) {
    const value = item[key]
    if (value !== undefined) {
      fields.push([key, value !== null && typeof value === "object" ? structuredClone(value) : value])
    }
  }
  return Object.fromEntries(fields) as A
}

// A hook receives a structured clone, which strips a prototype. Checking here, before any hook, keeps a class
// instance from reaching the store as its own fields, and reads each getter of the tool's data once.
const materializeResult = (result: ToolResult): ToolResult => {
  if (result.error_data === undefined && result.attachments === undefined) {
    return result
  }
  try {
    return {
      ...result,
      ...(result.attachments && { attachments: Array.from(result.attachments, snapshotAttachment) }),
      ...(result.error_data && { error_data: copyErrorData(result.error_data) as typeof result.error_data }),
    }
  } catch (error) {
    return unstorableResult(result, `reading it threw: ${describe(error)}`)
  }
}

export interface StoredResult {
  readonly message: NewMessage
  readonly pending: readonly PendingFile[]
}

// Rule 21: the result is stored without its new files, as a tool error that keeps its text and names each file.
const withoutFiles = <M extends NewMessage>(
  { message, pending }: { readonly message: M; readonly pending: readonly PendingFile[] },
  reason: string,
  names: readonly string[] = pending.map((file) => file.name),
  noun: "new file" | "attachment" = "new file",
): { readonly message: M; readonly pending: readonly PendingFile[] } => {
  const paths = new Set<string>(pending.map((file) => file.path))
  const refs = (message.attachments ?? []).filter((ref) => !paths.has(ref.path))
  const note = `Spindle did not store the ${plural(names.length, noun, `${noun}s`)} ${names.join(", ")}, because ${reason}`
  return {
    message: {
      ...message,
      tool_status: "error",
      content: [message.content ?? "", note].filter((part) => part !== "").join("\n\n"),
      attachments: refs.length === 0 ? null : refs,
    },
    pending: [],
  }
}

// Rules 20 and 21 and fix rule F4: the tool result a store refusal leaves. It drops the new files and the reference the
// store refused, becomes an error, and its note names what it dropped by the final reference's name, which is user
// text, so the note is redacted. Undefined when the message is not a tool result or names nothing the refusal drops.
// Live completion and recovery's repair both apply it, so both store the same result.
export const refusedResult = <M extends NewMessage>(
  message: M,
  pending: readonly PendingFile[],
  error: FileRefused,
  redact: (text: string) => string,
): M | undefined => {
  const paths = new Set<string>(pending.map((file) => file.path))
  const dropped = new Map<string, string>()
  for (const ref of message.attachments ?? []) {
    if ((paths.has(ref.path) || ref.path === error.path) && !dropped.has(ref.path)) {
      dropped.set(ref.path, ref.name)
    }
  }
  if (message.role !== "tool" || dropped.size === 0) {
    return undefined
  }
  const kept = { ...message, attachments: (message.attachments ?? []).filter((ref) => !dropped.has(ref.path)) }
  const reason = `the path ${JSON.stringify(error.path)} ${error.reason}`
  const noun = paths.has(error.path) || !dropped.has(error.path) ? "new file" : "attachment"
  const retry = withoutFiles({ message: kept, pending }, reason, [...dropped.values()], noun).message
  return { ...retry, content: redact(retry.content ?? "") }
}

// Rule 19: a new file becomes a pending file and a reference to its pending path, in the result's order. Rule 21: one
// new file that cannot be read keeps every new file of the result out of the store. Runtime section 5.2: any other
// attachment that is not a reference is dropped, and the result becomes a tool error that says so.
// createMessage redacts the message after Spindle adds its notes, so a secret that is a word of a note is removed too.
export const storedResult = (turn: AutomatedSide, call: ToolCall, result: ToolResult): StoredResult => {
  const attachments: readonly unknown[] = result.attachments ?? []
  const refs: AttachmentRef[] = []
  const pending: PendingFile[] = []
  const names: string[] = []
  let problem: string | undefined
  let odd = 0
  for (const item of attachments) {
    const ref = projectAttachment(item, (text) => text)
    const file = ref ? undefined : newFile(item)
    if (ref) {
      refs.push(ref)
    } else if (file === undefined) {
      odd++
    } else if (Result.isSuccess(file)) {
      pending.push(file.success)
      names.push(file.success.name)
      refs.push(pendingRef(file.success))
    } else {
      names.push(file.failure.name)
      problem ??= file.failure.problem
    }
  }
  const dropped =
    odd === 0
      ? []
      : [
          `Spindle dropped ${odd} ${plural(odd, "attachment that is", "attachments that are")} neither a file reference nor a new file.`,
        ]
  const stored: StoredResult = {
    message: {
      role: "tool",
      name: call.name,
      tool_call_id: call.id,
      prompt: turn.kind === "prompt" ? turn.prompt.qualifiedName : null,
      status: "completed",
      tool_status: dropped.length === 0 ? result.status : "error",
      content: [contentOf(result), ...dropped].filter((part) => part !== "").join("\n\n"),
      attachments: refs.length === 0 ? null : refs,
      metadata: {
        ...(result.error_code === undefined ? {} : { error_code: result.error_code }),
        ...(result.error_data === undefined ? {} : { error_data: copyErrorData(result.error_data) }),
      },
    },
    pending,
  }
  return problem === undefined ? stored : withoutFiles(stored, problem, names)
}

// The result that a stored tool message holds, in the shape a tool returns it.
export const resultOf = (message: Message): ToolResult => {
  const text = message.content ?? ""
  const { error_code, error_data } = message.metadata ?? {}
  return {
    ...(message.tool_status === "error" ? { status: "error", error: text } : { status: "success", result: text }),
    ...(Predicate.isNullish(message.attachments) ? {} : { attachments: message.attachments }),
    ...(typeof error_code === "string" ? { error_code } : {}),
    ...(Predicate.isObject(error_data) ? { error_data } : {}),
  }
}

// Runtime section 5.2: a result that fails between the tool's return and the store becomes a tool error for its
// call. It keeps the tool's own text and error code, and drops its attachments and error data.
export const unstorableResult = (result: ToolResult, reason: string): ToolResult => {
  const parts = [
    ...((result.attachments ?? []).length === 0 ? [] : ["attachments"]),
    ...(result.error_data === undefined ? [] : ["error data"]),
  ]
  const note = `Spindle dropped the ${parts.length === 0 ? "data" : parts.join(" and ")} of this result, because ${reason}`
  return {
    status: "error",
    error: [result.error ?? "", note].filter((part) => part !== "").join("\n\n"),
    ...(result.result === undefined ? {} : { result: result.result }),
    ...(result.error_code === undefined ? {} : { error_code: result.error_code }),
  }
}
