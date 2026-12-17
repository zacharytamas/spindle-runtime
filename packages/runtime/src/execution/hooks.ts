import type {
  AgentDefinition,
  HookExecutionSource,
  HookToolCall,
  Message,
  ThreadState,
  ToolResult,
} from "@standardagents/spec"
import { Clock, Context, Data, Duration, Effect, Predicate, Schema } from "effect"
import { Callback } from "#runtime/execution/callback.ts"
import type { Execution } from "#runtime/execution/Execution.ts"
import { isRequestHistory } from "#runtime/execution/llm-history.ts"
import type { RequestMessage } from "#runtime/execution/llm-history.ts"
import { redactor } from "#runtime/execution/redact.ts"
import {
  captureHistoryProvenance,
  cloneHistoryWithProvenance,
  restoreHistoryProvenance,
} from "#runtime/execution/request-provenance.ts"
import { isToolResult, readResult } from "#runtime/execution/tools.ts"
import { lookup, SetupError } from "#runtime/execution/turn.ts"
import type { Loaded, PromptSideValue } from "#runtime/execution/turn.ts"
import type { Definition } from "#runtime/registry/definition.ts"
import { parseJson, toJson } from "#runtime/store/json.ts"
import type { JsonValue } from "#runtime/store/json.ts"
import type { Chain, WriteOrigin } from "#runtime/store/model.ts"
import { isAttachmentRef } from "#runtime/store/schema.ts"
import { everyIndex } from "#runtime/untrusted.ts"

// Hooks section 1.2 asks for a timeout and names none. One setting covers every hook call.
export const HookTimeout = Context.Reference<Duration.Duration>("spindle/HookTimeout", {
  defaultValue: () => Duration.seconds(30),
})

// A hook that writes a message runs the create hooks again, and those may write too. One setting bounds how deep a
// chain of such writes may go.
export const NestedWriteLimit = Context.Reference<number>("spindle/NestedWriteLimit", { defaultValue: () => 8 })

interface ObserverArgs {
  after_thread_created: []
  // The child handle comes from argsFor, made from each hook call's own state (design note rule 19).
  after_subagent_created: []
  after_create_message: [Message]
  after_update_message: [Message]
  tool_call_started: [HookToolCall, string | undefined]
  tool_call_done: [HookToolCall, ToolResult]
}

interface Values {
  after_system_message: string
  filter_messages: readonly Message[]
  prefilter_llm_history: RequestMessage[]
  before_create_message: Message
  before_update_message: Record<string, unknown>
  before_store_tool_result: ToolResult
  after_tool_call_success: ToolResult
  after_tool_call_failure: ToolResult
}

type Veto = "before_create_message" | "before_update_message"
type Position = keyof Values | keyof ObserverArgs
type Prefix<K> = K extends "before_update_message"
  ? [string]
  : K extends "after_tool_call_success" | "after_tool_call_failure" | "before_store_tool_result"
    ? [HookToolCall]
    : []

const INVALID = Symbol("invalid")
const EXPIRED = Symbol("expired")

interface Transform<V> {
  readonly where: string
  readonly clone?: (value: V) => V
  readonly accept: (returned: unknown, current: V) => V | typeof INVALID
  readonly expects: string
  readonly kept: string
}

// A hook's return is user data. Reading it once into plain JSON data runs every getter here, so a getter that throws
// fails that hook, no later read can throw, and the store can hold what is left.
const plain = (value: unknown): JsonValue | typeof INVALID => {
  const text = toJson(value)
  return typeof text === "string" ? JSON.parse(text) : INVALID
}

// Hooks section 8.6 writes metadata as JSON text, and Messages section 1 types it as an object, so a string that
// holds a JSON object is read as that object.
const metadataOf = (value: unknown): Record<string, unknown> | undefined | typeof INVALID => {
  if (value === undefined || Predicate.isObject(value)) {
    return value
  }
  if (typeof value !== "string") {
    return INVALID
  }
  const parsed = parseJson(value)
  return Predicate.isObject(parsed) ? parsed : INVALID
}

// The text fields of a stored message, which a hook may set and Spindle redacts when a hook changes them.
export const TEXT_FIELDS = [
  "content",
  "name",
  "tool_calls",
  "tool_call_id",
  "reasoning_content",
  "reasoning_details",
  "prompt",
] as const

const isText = (value: unknown) => value === undefined || value === null || typeof value === "string"
const oneOf = (value: unknown, allowed: readonly unknown[]) => value === undefined || allowed.includes(value)
const optional = (value: unknown, test: (value: unknown) => boolean) => value === undefined || test(value)
const isCount = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0
const isString = (value: unknown) => typeof value === "string"
// An id is a key that the store, a log line, and every reader hold as it is. Node's SQLite driver ends a string at a
// NUL character, and UTF-8 has no encoding for a lone surrogate.
const isSafeId = (id: string) => id !== "" && [...id].length <= 255 && !/[\p{Cc}\uD800-\uDFFF]/u.test(id)

// Messages section 1, as the package's Message type gives it. A hook may leave out a field that type makes optional.
const isMessage = (value: unknown): value is Message =>
  Predicate.isObject(value) &&
  isString(value.id) &&
  isCount(value.created_at) &&
  (value.role === "system" || value.role === "user" || value.role === "assistant" || value.role === "tool") &&
  (value.content === null || isString(value.content)) &&
  everyIndex(TEXT_FIELDS, (field) => isText(value[field])) &&
  oneOf(value.tool_status, ["success", "error", null]) &&
  oneOf(value.status, ["pending", "completed", "failed", null]) &&
  isText(value.parent_id) &&
  optional(value.depth, isCount) &&
  optional(value.silent, (silent) => typeof silent === "boolean") &&
  optional(value.attachments, (list) => list === null || (Array.isArray(list) && everyIndex(list, isAttachmentRef))) &&
  optional(value.metadata, Predicate.isObject) &&
  optional(value.subagent_id, (id) => id === null || isString(id))

// The returned message is stored as it is, so every field it sets must be one the store can hold. A hook may not
// change which message a record is, so the role, the tool calls, and a tool result's call id stay as the hook was
// given them. The loop runs the calls the model returned, and each result must answer a call that the record lists.
const acceptMessage = (returned: unknown, current: Message): Message | typeof INVALID => {
  const value = plain(returned)
  if (!Predicate.isObject(value)) {
    return INVALID
  }
  const metadata = metadataOf(value.metadata)
  if (metadata === INVALID) {
    return INVALID
  }
  const message = {
    ...value,
    metadata,
    parent_id: value.parent_id === undefined ? current.parent_id : value.parent_id,
    depth: value.depth === undefined ? current.depth : value.depth,
    subagent_id: value.subagent_id === undefined ? current.subagent_id : value.subagent_id,
  }
  return isMessage(message) &&
    isSafeId(message.id) &&
    message.role === current.role &&
    message.parent_id === current.parent_id &&
    message.depth === current.depth &&
    (message.tool_calls ?? null) === current.tool_calls &&
    (current.role !== "tool" || message.tool_call_id === current.tool_call_id)
    ? message
    : INVALID
}

// The array a request hook returns shapes one request and is never stored, so a structured clone, which is cheaper
// than a round trip through JSON on a long history, is enough to run each getter once.
const acceptMessages = (returned: unknown) => {
  const value: unknown = structuredClone(returned)
  return Array.isArray(value) && everyIndex(value, isMessage) ? value : INVALID
}

// MessageUpdates holds content and metadata. A key the hook adds or changes beyond those has nowhere to go, so the
// return is refused rather than stored in part. A key the caller passed and the hook kept is the caller's.
const acceptUpdate = (returned: unknown, current: Record<string, unknown>) => {
  const value = plain(returned)
  if (!Predicate.isObject(value)) {
    return INVALID
  }
  const metadata = metadataOf(value.metadata)
  if (metadata === INVALID) {
    return INVALID
  }
  const patch = { ...value, ...(metadata === undefined ? {} : { metadata }) }
  for (const [key, field] of Object.entries(patch)) {
    if (key === "content" && (field === undefined || typeof field === "string")) {
      continue
    }
    if (key === "metadata") {
      continue
    }
    if (Object.hasOwn(current, key) && current[key] === field) {
      continue
    }
    return INVALID
  }
  return patch
}

const isNewFile = Schema.is(
  Schema.Struct({
    name: Schema.String,
    mimeType: Schema.String,
    data: Schema.String,
    width: Schema.optional(Schema.Natural),
    height: Schema.optional(Schema.Natural),
  }),
)

const acceptResult = (returned: unknown) => {
  const result = readResult(returned)
  if (result === undefined) {
    return INVALID
  }
  const value = plain(result)
  return isToolResult(value) &&
    (value.attachments === undefined ||
      everyIndex(value.attachments, (item) => isAttachmentRef(item) || isNewFile(item)))
    ? value
    : INVALID
}

const branch = (where: string): Transform<ToolResult> => ({
  where,
  accept: (returned, current) => (returned === null ? current : acceptResult(returned)),
  expects: "a ToolResult or null",
  kept: "kept the result the hook was given",
})

const observers: Record<keyof ObserverArgs, string> = {
  after_thread_created: "after a thread is created, before any message",
  after_subagent_created: "after a child thread is created",
  after_create_message: "after a message is stored",
  after_update_message: "after a message is updated",
  tool_call_started: "when a tool call starts in the model's stream",
  tool_call_done: "after a tool call's result is stored",
}

const transforms: { [K in keyof Values]: Transform<Values[K]> } = {
  after_system_message: {
    where: "after the system prompt is interpolated, before the history snapshot",
    accept: (returned, current) => {
      if (returned === null || returned === undefined) {
        return current
      }
      return typeof returned === "string" ? returned : INVALID
    },
    expects: "a string, null, or undefined",
    kept: "kept the system message the hook was given",
  },
  filter_messages: {
    where: "once per context assembly, on the history snapshot",
    accept: acceptMessages,
    expects: "an array of messages",
    kept: "kept the history the hook was given",
  },
  prefilter_llm_history: {
    where: "after the history becomes provider messages, before the request",
    clone: cloneHistoryWithProvenance,
    accept: (returned, current) => {
      if (!Array.isArray(returned)) {
        return INVALID
      }
      const value: unknown = structuredClone(returned)
      if (!isRequestHistory(value)) {
        return INVALID
      }
      const provenance = captureHistoryProvenance(returned, current, value)
      return provenance === undefined ? INVALID : restoreHistoryProvenance(value, provenance)
    },
    expects: "an array of messages that provider messages can hold",
    kept: "kept the provider messages the hook was given",
  },
  before_create_message: {
    where: "before a message is stored",
    accept: acceptMessage,
    expects: "a message the store can hold, with the role, the tool calls, and the call id it was given",
    kept: "kept the message the hook was given",
  },
  before_update_message: {
    where: "before a message is updated",
    accept: acceptUpdate,
    expects: "updates that change only content and metadata",
    kept: "kept the updates the hook was given",
  },
  before_store_tool_result: {
    where: "before a tool result is stored",
    accept: acceptResult,
    expects: "a ToolResult",
    kept: "kept the result the hook was given",
  },
  after_tool_call_success: branch("after a tool call succeeds, before its result is stored"),
  after_tool_call_failure: branch("after a tool call fails, before its result is stored"),
}

export interface SelectedHook {
  readonly id: string
  readonly definition: Definition
  readonly execute: (...args: readonly unknown[]) => unknown
  readonly source: HookExecutionSource
}

// Design note rule 55: the hooks that run at one position, the base set among its child requirements, resolved when the
// position runs. count is how many child requirements could run there, for a caller that skips a position with none.
export interface Composition {
  readonly at: (position: string, base: readonly SelectedHook[]) => Effect.Effect<readonly SelectedHook[], SetupError>
  readonly count: (position: string) => number
}

export interface HookSet {
  readonly byPosition: ReadonlyMap<string, readonly SelectedHook[]>
  readonly compose?: Composition
}

// One call of one hook. Its ThreadState refuses every call once the call runs past the hook time limit. A write that
// the loop, a tool, or a caller at rest makes has depth 0, and a hook called for a write of depth d has depth d + 1,
// which its own writes carry.
export interface HookCall extends Callback {
  readonly cleanup?: boolean
  readonly hook: string
  readonly position: Position
  readonly depth: number
}

export interface HookScope {
  readonly deadlineNanos?: bigint | undefined
  readonly execution?: Execution
  // An operation at rest has no execution, so its warnings redact with the set its state learned (rule 47).
  readonly secrets?: ReadonlySet<string> | undefined
  readonly onInterrupt?: (call: Callback) => Effect.Effect<void>
  // Fix rule F1: fails the run or the nested prompt that owns this scope's positions. A scope at rest has no owner.
  readonly refuse?: (error: SetupError) => void
  readonly set: HookSet
  // A chain extends the state's own, for a hook that a lifecycle call runs (design note rule 19).
  readonly stateFor: (hook: SelectedHook, call: HookCall, chain?: Chain) => ThreadState
  // Fix round 1, S2: runs before each hook enters. A relayed message write checks its target's termination here, and
  // interrupts the write instead of entering the hook when the condition no longer holds.
  readonly enter?: Effect.Effect<void> | undefined
}

export const countHooks = (scope: HookScope, position: Position) =>
  (scope.set.byPosition.get(position)?.length ?? 0) + (scope.set.compose?.count(position) ?? 0)

export const isHook = (value: unknown): value is { hook: string; id: string; execute: SelectedHook["execute"] } =>
  Predicate.isObject(value) &&
  typeof value.hook === "string" &&
  typeof value.id === "string" &&
  typeof value.execute === "function"

// Hooks section 1: the positions a thread runs. A user-scoped hook is not one of them.
export const isThreadHook = (name: string) => Object.hasOwn(observers, name) || Object.hasOwn(transforms, name)

// Hooks section 1.3: one list is the whole set. Each id runs once, in the order the list first names it.
const selectHooks = Effect.fn("selectHooks")(function* (
  ids: readonly string[],
  from: Definition,
  source: HookExecutionSource,
) {
  const byPosition = new Map<string, SelectedHook[]>()
  const seen = new Set<Definition>()
  for (const id of ids) {
    const found = yield* lookup("hook", id, from)
    if (found === undefined || !isHook(found.value)) {
      return yield* new SetupError({ message: `${from.qualifiedName} names hook ${id}, which is not a defined hook` })
    }
    if (seen.has(found)) {
      continue
    }
    seen.add(found)
    byPosition.set(found.value.hook, [
      ...(byPosition.get(found.value.hook) ?? []),
      { id: found.value.id, definition: found, execute: found.value.execute, source },
    ])
  }
  return { byPosition } satisfies HookSet
})

// Prompts section 8: a non-empty prompt list is the whole set, whatever types it holds. Otherwise the agent's list is.
export const turnHooks = (turn: PromptSideValue) => {
  const listed = turn.prompt.value.hooks ?? []
  return listed.length > 0
    ? selectHooks(listed, turn.prompt, { kind: "prompt", promptName: turn.prompt.qualifiedName })
    : agentHooks(turn.agent)
}

// Hooks section 1.3: an operation at rest has no active prompt and uses the agent's list.
export const agentHooks = (agent: Loaded<AgentDefinition>) =>
  selectHooks(agent.value.hooks ?? [], agent, { kind: "agent", agentName: agent.qualifiedName })

export class HookExpired extends Data.TaggedError("HookExpired")<{
  readonly hook: string
  readonly position: Position
}> {
  override get message() {
    return `Hook ${this.hook} (${this.position}) ran past its time limit, so Spindle refused this call from its ThreadState`
  }
}

export class NestedWriteTooDeep extends Data.TaggedError("NestedWriteTooDeep")<{
  readonly hook: string
  readonly position: Position
  readonly depth: number
  readonly limit: number
}> {
  override get message() {
    return `Hook ${this.hook} (${this.position}) made a write ${this.depth} hook writes deep, past the limit of ${this.limit}, so Spindle refused it`
  }
}

export class HookFailed extends Data.TaggedError("HookFailed")<{
  readonly hook: string
  readonly position: Position
  readonly problem: string
}> {
  override get message() {
    return `Hook ${this.hook} (${this.position}) ${this.problem}, so Spindle did not make the change`
  }
}

const timeoutProblem = (call: HookCall, scope: HookScope, timeout: Duration.Duration) =>
  scope.deadlineNanos !== undefined && scope.deadlineNanos === call.deadlineNanos
    ? "did not settle within its inherited deadline"
    : `did not settle within ${Duration.format(timeout)}`

// Rule 56: each invocation gets its own copy, so a callback that edits its source cannot change the next one's.
const copySource = (source: HookExecutionSource): HookExecutionSource =>
  source.kind === "child" && source.package ? { ...source, package: { ...source.package } } : { ...source }

const invoke = Effect.fnUntraced(function* (
  scope: HookScope,
  hook: SelectedHook,
  call: HookCall,
  args: (state: ThreadState) => readonly unknown[],
  timeout: Duration.Duration,
  progress: Progress | undefined,
  origin: WriteOrigin | undefined,
) {
  if (scope.enter) {
    yield* scope.enter
  }
  const execute = () => {
    if (origin?.kind === "handle" && origin.expired()) {
      return EXPIRED
    }
    if (progress) {
      progress.invoked++
    }
    const state = scope.stateFor(hook, call)
    return hook.execute(state, ...args(state), { source: copySource(hook.source) })
  }
  const work = Effect.tryPromise({
    try: () => (scope.execution ? scope.execution.call(call, `hook ${hook.id}`, execute) : call.invoke(execute)),
    catch: () => "threw an error",
  })
  // After the prompt deadline the runtime still delivers completion. Only ready work
  // may finish in this notification. A suspended observer cannot hold the run open.
  const bounded = call.cleanup
    ? Effect.raceFirst(
        work,
        Effect.andThen(Effect.yieldNow, Effect.fail("did not settle during timeout cleanup")),
      ).pipe(Effect.ensuring(Effect.sync(() => call.expire())))
    : call.within(work, timeout, () => timeoutProblem(call, scope, timeout))
  const { onInterrupt } = scope
  const result = yield* Effect.result(
    onInterrupt && !call.cleanup ? Effect.onInterrupt(bounded, () => onInterrupt(call)) : bounded,
  )
  return result._tag === "Failure" ? { problem: result.failure } : { value: result.success }
})

interface HookOptions<V> {
  origin?: WriteOrigin
  cleanup?: boolean
  copyInitial?: (value: V) => V
  depth?: number
  check?: (next: V, current: V, hook: string) => Effect.Effect<string | undefined>
  // Normalizes each accepted value before check sees it and the next hook receives it.
  settle?: (next: V, hook: string) => V
  // Lets timeout cleanup resume a pipeline after the hooks it already invoked, and assembly read what it selected.
  progress?: Progress
  // Passes the arguments as they are, for a ThreadState that a structured clone cannot copy.
  shared?: boolean
  // Builds the arguments for each hook from its own state, for a handle that crosses from that state.
  argsFor?: (state: ThreadState) => readonly unknown[]
}

const accept = <V>(row: Transform<V>, returned: unknown, current: V): V | typeof INVALID => {
  try {
    return row.accept(returned, current)
  } catch {
    return INVALID
  }
}

// Fix rule F2: one run of a position, with the list it selected when it started and how many of those it invoked.
export interface Progress {
  selected?: readonly SelectedHook[]
  invoked: number
}

// Fix rule F2: a position selects its hooks once, and a run that resumes it gets the rest of that list. Fix rule F1: a
// composition that cannot resolve fails the owner of its position, even when the code whose write reached the position
// catches the rejection.
export const selectPosition = (scope: HookScope, position: Position, progress?: Progress) => {
  if (progress?.selected) {
    return Effect.succeed(progress.selected.slice(progress.invoked))
  }
  const { byPosition, compose } = scope.set
  const base = byPosition.get(position) ?? []
  const selected = compose
    ? Effect.tapError(compose.at(position, base), (error) => Effect.sync(() => scope.refuse?.(error)))
    : Effect.succeed(base)
  if (!progress) {
    return selected
  }
  return Effect.tap(selected, (hooks) =>
    Effect.sync(() => {
      progress.selected = hooks
    }),
  )
}

// Design note rule 47: a warning can quote a value the run treats as secret, a transferred one included.
const warn = (scope: HookScope, text: string) =>
  Effect.logWarning(redactor(scope.execution?.secrets ?? scope.secrets ?? new Set())(text))

const hookCall = Effect.fnUntraced(function* (
  scope: HookScope,
  hook: SelectedHook,
  position: Position,
  options: Pick<HookOptions<unknown>, "cleanup" | "depth">,
) {
  const deadline = scope.deadlineNanos
  const cleanup = options.cleanup === true && deadline !== undefined && (yield* Clock.monotonicTimeNanos) >= deadline
  return Object.assign(new Callback(deadline), { cleanup, hook: hook.id, position, depth: (options.depth ?? 0) + 1 })
})

const pipeline = <V, E = never>(
  scope: HookScope,
  position: Position,
  contract: string | Transform<V>,
  prefix: readonly unknown[],
  initial: V,
  options: HookOptions<V>,
  refuse?: (error: HookFailed) => Effect.Effect<never, E>,
) =>
  Effect.gen(function* () {
    const hooks = yield* selectPosition(scope, position, options.progress)
    const timeout = yield* HookTimeout
    const transform = typeof contract === "string" ? undefined : contract
    let current = initial
    for (const hook of hooks) {
      const call = yield* hookCall(scope, hook, position, options)
      const value = current
      const returned = yield* invoke(
        scope,
        hook,
        call,
        (state) => {
          let args: unknown[]
          if (options.argsFor) {
            args = [...options.argsFor(state)]
          } else if (options.shared) {
            args = [...prefix]
          } else {
            args = prefix.map((arg) => structuredClone(arg))
          }
          if (transform) {
            const copy = transform.clone ?? ((item: V) => structuredClone(item))
            args.push(value === initial && options.copyInitial ? options.copyInitial(initial) : copy(value))
          }
          return args
        },
        timeout,
        options.progress,
        options.origin,
      )
      if (returned.value === EXPIRED) {
        // The store decides whether the expired writer lost its flow or only its handle.
        return current
      }
      let { problem } = returned
      if (problem === undefined) {
        if (!transform) {
          continue
        }
        const accepted = accept(transform, returned.value, current)
        const next = accepted === INVALID || !options.settle ? accepted : options.settle(accepted, hook.id)
        if (call.pastDeadline) {
          problem = timeoutProblem(call, scope, timeout)
        } else if (next === INVALID) {
          problem = `returned a value that is not ${transform.expects}`
        } else {
          problem = options.check ? yield* options.check(next, current, hook.id) : undefined
          if (problem === undefined) {
            current = next
            continue
          }
        }
      }
      const late = call.pastDeadline
        ? " Its ThreadState refuses every later call, and Spindle cannot undo what it does after this point by other means."
        : ""
      const where = typeof contract === "string" ? contract : contract.where
      const action = refuse ? "refused the change" : (transform?.kept ?? "went on")
      yield* warn(scope, `Hook ${hook.id} (${position}, ${where}) ${problem}. Spindle ${action}.${late}`)
      if (refuse) {
        return yield* refuse(new HookFailed({ hook: hook.id, position, problem }))
      }
    }
    return current
  })

export const observeHooks = <K extends keyof ObserverArgs>(
  scope: HookScope,
  position: K,
  args: ObserverArgs[K],
  options: Pick<HookOptions<void>, "depth" | "cleanup" | "progress" | "shared" | "argsFor"> = {},
) => pipeline(scope, position, observers[position], args, undefined, options)

// Ownership decision 7: a child's after_thread_created fails its start at the first hook that throws or times out.
export const strictHooks = <K extends keyof ObserverArgs>(scope: HookScope, position: K, args: ObserverArgs[K]) =>
  pipeline(scope, position, observers[position], args, undefined, {}, Effect.fail)

export const transformHooks = <K extends Exclude<keyof Values, "before_update_message">>(
  scope: HookScope,
  position: K,
  prefix: Prefix<K>,
  value: Values[K],
  options: HookOptions<Values[K]> = {},
) => pipeline(scope, position, transforms[position], prefix, value, options)

export const vetoHooks = <K extends Veto>(
  scope: HookScope,
  position: K,
  prefix: Prefix<K>,
  value: Values[K],
  options: HookOptions<Values[K]> = {},
) => pipeline(scope, position, transforms[position], prefix, value, options, Effect.fail)
