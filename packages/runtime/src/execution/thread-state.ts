import type {
  ExecutionState,
  Message,
  QueueMessageInput,
  SubagentRegistryEntry,
  ThreadState,
  ThreadStatus,
  ToolResult,
} from "@standardagents/spec"
import { Cause, Context, Data, Effect, Exit, Predicate, Result } from "effect"
import type { SqlError } from "effect/sql/SqlError"
import {
  type Provenance,
  plainFields,
  plainMetadata,
  relayedValue,
  type SecretInArguments,
} from "#runtime/execution/admission.ts"
import {
  type Authority,
  type CrossingSource,
  chainExpired,
  classify,
  cross,
  originOf,
  sourceOf,
} from "#runtime/execution/authority.ts"
import type { Callback } from "#runtime/execution/callback.ts"
import type { Execution } from "#runtime/execution/Execution.ts"
import {
  type EnvScope,
  instanceEnv,
  learnRow,
  loadThreadSecrets,
  lookupEnv,
  newSecrets,
  type Secrets,
} from "#runtime/execution/env.ts"
import { copyMessage, type History } from "#runtime/execution/history.ts"
import {
  agentHooks,
  type HookCall,
  HookExpired,
  type HookFailed,
  type HookScope,
  type HookSet,
} from "#runtime/execution/hooks.ts"
import { injectMessage, updateMessage, type WriteContext } from "#runtime/execution/messages.ts"
import { handoffEntryEnv, prepareSides } from "#runtime/execution/prepare-sides.ts"
import { isPlain } from "#runtime/execution/redact.ts"
import { learnRegistrySecrets } from "#runtime/execution/registry-secrets.ts"
import { agentDeclares, callerSide, declaresRelationships, notAvailable } from "#runtime/execution/relationships.ts"
import type { InvalidOption } from "#runtime/execution/ThreadSupervisor.ts"
import { fileMethods } from "#runtime/execution/thread-files.ts"
import {
  describe,
  failed,
  invokeTool,
  notRun,
  type QueueRefused,
  queueTarget,
  type ToolContext,
} from "#runtime/execution/tools.ts"
import {
  assignedAgent,
  type FunctionTool,
  type Loaded,
  lookup,
  otherSide,
  SetupError,
} from "#runtime/execution/turn.ts"
import type { Definition } from "#runtime/registry/definition.ts"
import { Registry } from "#runtime/registry/Registry.ts"
import { MessageStore } from "#runtime/store/MessageStore.ts"
import {
  type Chain,
  type FileRefused,
  FlowEnded,
  HandleExpired,
  InvalidArguments,
  invalid,
  type Thread,
  type ThreadBusy,
  type ThreadNotFound,
  type ThreadTerminated,
  type ValueNotJson,
  type WriteOrigin,
} from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { registryEntry, SubagentStore } from "#runtime/store/SubagentStore.ts"
import type { Stores } from "#runtime/store/sqlite.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"

interface ExecutionRecord {
  readonly durableHistory?: History | undefined
  readonly parent?: WriteContext["parent"]
  readonly toolContext: ToolContext
  readonly history: History
  readonly run: Execution
}

// The members of ThreadState that reach past one execution: the queue, the run status, and termination. An execution
// that one of them starts runs with the services of the caller.
type WriteError = ThreadNotFound | SqlError | FlowEnded | ThreadTerminated | HandleExpired
export type AdmissionError = WriteError | ValueNotJson | InvalidOption | FileRefused | QueueRefused | SecretInArguments

export interface DirectCall {
  readonly deadlineNanos?: bigint | undefined
  readonly from: Definition | undefined
  readonly name: string
  readonly args: Record<string, unknown>
  readonly writeCall: WriteContext["call"]
  readonly secrets?: Secrets
  readonly chain?: Chain | undefined
}

export interface ThreadControl {
  readonly direct: (
    call: DirectCall,
    origin: WriteOrigin,
  ) => Effect.Effect<ToolResult, WriteError | ThreadBusy | SetupError, Registry | Stores>
  readonly runAgent: (agentName: string, origin: WriteOrigin) => Effect.Effect<void, AdmissionError, Registry | Stores>
  // The provenance is the runtime's, written after redaction (rules 23 and 44). It never comes from input.
  readonly queueMessage: (
    input: QueueMessageInput,
    secrets: Secrets,
    origin: WriteOrigin,
    wake?: boolean,
    provenance?: Provenance,
  ) => Effect.Effect<void, AdmissionError | QueueRefused, Registry | Stores>
  // The arguments are user data. The admission encodes them once and refuses a value of the live set (rule C9).
  readonly queueTool: (
    target: { readonly qualifiedName: string; readonly kind: "tool" | "prompt" | "agent" | "lifecycle" },
    args: unknown,
    origin: WriteOrigin,
    side?: "a" | "b" | null,
    wake?: boolean,
    secrets?: ReadonlySet<string>,
  ) => Effect.Effect<void, AdmissionError | QueueRefused | SecretInArguments, Registry | Stores>
  readonly status: Effect.Effect<ThreadStatus, ThreadNotFound | SqlError>
  readonly terminate: (origin: WriteOrigin) => Effect.Effect<number, WriteError>
  // The control of the authority's target, bound to its origin and its secret set once (review finding 9).
  readonly relayed: (authority: Authority) => RelayedControl
  // The control of another thread. A run it starts reports with its tree's settings (design note rule C2).
  readonly of: (threadId: string) => ThreadControl
  // Ownership decision 6: claims this thread for a start obligation, unless the supervisor is stopping.
  readonly wake: Effect.Effect<void, never, Registry | Stores>
}

// Design note rules C7, C9, and C12: what a relayed handle admits or ends on its target. Every member writes with the
// authority's origin and redacts or refuses with its live set, and an admission wakes the target.
export interface RelayedControl {
  readonly queueMessage: (
    input: unknown,
    provenance?: Provenance,
  ) => Effect.Effect<void, AdmissionError, Registry | Stores>
  readonly queueTool: (
    target: { readonly qualifiedName: string; readonly kind: "tool" | "prompt" | "agent" | "lifecycle" },
    args: unknown,
  ) => Effect.Effect<void, AdmissionError, Registry | Stores>
  readonly terminate: Effect.Effect<number, WriteError>
  readonly status: Effect.Effect<ThreadStatus, ThreadNotFound | SqlError>
}

class ExecutionEnded extends Data.TaggedError("ExecutionEnded")<{ readonly flowId: string }> {
  override get message() {
    return `Execution ${this.flowId} has ended, so Spindle refused this call from a ThreadState that belongs to it`
  }
}

// Design note rule C13: the one error of every method that rule C1 refuses on a handle to another thread.
class RelayedHandleUnsupported extends Data.TaggedError("RelayedHandleUnsupported")<{
  readonly method: string
}> {
  readonly code = "relayed_handle_unsupported"
  override get message() {
    return `ThreadState.${this.method} is not available on a handle to another thread in this version of Spindle.`
  }
}

// Rule C14 and brief answer 1: the package declares children a property, so a read that would wait for the connection
// throws this instead of returning an empty or stale array.
export class StoreBusy extends Data.TaggedError("StoreBusy")<{ readonly member: string }> {
  readonly code = "store_busy"
  override get message() {
    return `ThreadState.${this.member} cannot be read while another transaction holds the store. Read it again after an await.`
  }
}

// A synchronous read for a property. One that would wait for the connection is stopped before it reads, as
// bridge.runSync stops a write, and throws StoreBusy.
const readNow = <A, E>(
  services: Context.Context<Registry | Stores>,
  effect: Effect.Effect<A, E, Registry | Stores>,
  member: string,
) => {
  const exit = Effect.runSyncExitWith(services)(effect)
  if (Exit.isSuccess(exit)) return exit.value
  const failure = Cause.squash(exit.cause)
  if (!Cause.isAsyncFiberError(failure)) throw failure
  failure.fiber.interruptUnsafe()
  throw new StoreBusy({ member })
}

// Rule C1: each of these starts a run on the target in the caller's call, runs a target hook, or changes what the
// target's later runs read with no policy for the source's secrets.
const refusedOnRelayed = [
  "invokeTool",
  "injectMessage",
  "updateMessage",
  "deleteMessage",
  "setEnv",
  "writeFile",
  "unlinkFile",
  "mkdirFile",
  "rmdirFile",
  "moveFile",
  "renameFile",
  "runAgent",
] as const

// Rule C13: the refusal comes before the arguments and the chain check, and registers nothing.
const refusedMethods = () =>
  Object.fromEntries(
    refusedOnRelayed.map((method) => [
      method,
      (..._args: ReadonlyArray<unknown>) => Promise.reject(new RelayedHandleUnsupported({ method })),
    ]),
  ) as unknown as Pick<ThreadState, (typeof refusedOnRelayed)[number]>

// The members a relayed handle refuses or does not offer, which answer before any gate (rules C13 and 28), and the
// members the package declares synchronous, which throw a refusal instead of rejecting with it.
const ungated = new Set<string>([...refusedOnRelayed, "stopSession", "notifyParent", "setStatus"])
const synchronous = new Set(["queueTool", "emit", "getAgentNames", "getModelNames", "getPromptNames", "runCode"])

// Rule C14 and review finding 6: every allowed method of a relayed handle passes the store gate before it reads any
// argument, so no getter of an argument runs for a handle whose chain has ended. Recheck regression 1: a method that
// returns a Promise awaits the gate, so it waits for a connection another transaction holds.
const gateFirst = (handle: ThreadState, { gateNow, awaitGate }: Pick<Bridge, "gateNow" | "awaitGate">) => {
  for (const key of Object.keys(handle)) {
    const descriptor = Reflect.getOwnPropertyDescriptor(handle, key)
    const method: unknown = descriptor && "value" in descriptor ? descriptor.value : undefined
    if (typeof method !== "function" || ungated.has(key)) continue
    const value = synchronous.has(key)
      ? (...args: ReadonlyArray<unknown>) => {
          gateNow()
          return Reflect.apply(method, handle, args)
        }
      : async (...args: ReadonlyArray<unknown>) => {
          await awaitGate()
          return Reflect.apply(method, handle, args)
        }
    Reflect.defineProperty(handle, key, { ...descriptor, value })
  }
}

const isRecord = (value: unknown) => Predicate.isObject(value) && isPlain(value)

export interface StateContext {
  readonly promptCallback?: Callback | undefined
  readonly thread: Thread
  readonly services: Context.Context<Registry | Stores>
  readonly callback?: Callback
  readonly execution: ExecutionRecord | undefined
  readonly scope: EnvScope
  readonly from: Definition | undefined
  readonly context: Record<string, unknown>
  readonly secrets: Secrets
  readonly writeCall?: WriteContext["call"]
  // The hooks that a message this state writes runs, the execution's set or the agent's set at rest.
  readonly hooks: HookScope
  // The hook call this state belongs to, when a hook gets it.
  readonly call?: HookCall
  readonly control: ThreadControl
  // The tool whose ThreadState this is. Its uses list limits what queueTool and invokeTool reach.
  readonly caller?: Loaded<FunctionTool>
  // A local state's chain, which only a direct run at rest sets (design note rule 27).
  readonly chain?: Chain | undefined
  // Design note section 6a: set on a relayed handle, which acts on its target as an external caller fenced on the
  // authority's chain.
  readonly authority?: Authority | undefined
  // A relayed handle's classification of its target and the scope its env reads resolve in, read when an env read needs
  // them (rule C18).
  readonly classification?: Effect.Effect<Classification, ClassificationError, Registry | Stores>
}

const notYet = (member: string, arrival: string) => () => {
  throw new Error(`ThreadState.${member} is not available in this version of Spindle. It arrives with ${arrival}.`)
}

const notYetAsync =
  (member: string, arrival: string) =>
  (..._args: ReadonlyArray<unknown>): Promise<never> =>
    Promise.reject(
      new Error(`ThreadState.${member} is not available in this version of Spindle. It arrives with ${arrival}.`),
    )

const executionState = (
  record: ExecutionRecord,
  readHistory: () => Array<Message>,
  check: () => void,
): ExecutionState => {
  const state: ExecutionState = {
    flowId: record.run.flowId,
    get currentSide() {
      return record.run.currentSide
    },
    get stepCount() {
      return record.run.steps
    },
    get sideAStepCount() {
      return record.run.sideASteps
    },
    get sideBStepCount() {
      return record.run.sideBSteps
    },
    get stopped() {
      return record.run.stopAtBoundary() !== undefined || record.toolContext.generation !== record.run.turns.generation
    },
    get messageHistory() {
      return readHistory()
    },
    forceTurn: (side) => {
      check()
      if (side !== "a" && side !== "b") throw new InvalidArguments({ message: "forceTurn takes the side a or b" })
      if (record.run.directSide === undefined) record.run.turns.pending = side
    },
    stop: () => {
      check()
      record.run.requestStop(state.currentSide)
    },
    abortSignal: record.run.signal,
    get promptPath() {
      if (record.toolContext.promptPath) return [...record.toolContext.promptPath]
      const active = record.run.turns.active
      return active?.kind === "prompt" ? [active.prompt.qualifiedName] : []
    },
  }
  // stoppedBy is absent until a stop, and a stop from outside comes from the side that is not running.
  Object.defineProperty(state, "stoppedBy", {
    enumerable: true,
    get: () => {
      return record.run.stopAtBoundary() !== undefined
        ? (record.run.stoppedBy ?? otherSide(state.currentSide))
        : undefined
    },
  })
  return state
}

// When a state's calls end: its hook's deadline, its callback, its execution, and the chain it was reached through. Its
// own link leaves the chain out, because a crossing from it extends that chain (rule C4).
const lifetimeOf = (state: StateContext) => {
  const { call, authority } = state
  const owner = state.execution?.run
  const ownExpiry = () =>
    call?.pastDeadline === true
      ? new HookExpired({ hook: call.hook, position: call.position })
      : state.promptCallback?.pastDeadline || state.callback?.pastDeadline || (state.callback ?? call)?.finished
        ? new HandleExpired()
        : owner?.ended === true
          ? new ExecutionEnded({ flowId: owner.flowId })
          : owner?.signal.aborted || state.execution?.toolContext.generation !== owner?.turns.generation
            ? new HandleExpired()
            : undefined
  const chain = authority?.chain ?? state.chain ?? []
  const expired = () => ownExpiry() ?? (chainExpired(chain) ? new HandleExpired() : undefined)
  const ownOrigin: WriteOrigin = {
    kind: "handle",
    flowId: owner?.flowId ?? null,
    terminated: state.thread.terminated,
    expired: () => ownExpiry() !== undefined,
  }
  const origin: WriteOrigin = authority
    ? originOf(authority)
    : { ...ownOrigin, expired: () => expired() !== undefined, ...(chain.length > 0 && { chain }) }
  return { owner, expired, ownOrigin, origin }
}

// The one place where Spindle runs an Effect for user code. Tools and hooks are Promise-based, and every ThreadState
// method they call runs here against the services of the execution.
const stateBridge = (state: StateContext) => {
  const { authority, services } = state
  const { owner, expired, ownOrigin, origin } = lifetimeOf(state)
  const check = () => {
    const refusal = expired()
    if (refusal) throw refusal
  }
  const runPromise = Effect.runPromiseWith(services)
  // A call from a ThreadState of an execution ends when the execution is aborted, so terminate stops what it started.
  const signal = owner === undefined ? undefined : { signal: owner.signal }
  // Review finding 7: every call through a relayed handle first checks its chain in the store, so a source flow that
  // another process recovered ends the handle before this process notices.
  const gate = authority && Context.get(services, RunStore).readGate(state.thread.id, origin)
  const gated = <A, E>(effect: Effect.Effect<A, E, Registry | Stores>) => (gate ? Effect.andThen(gate, effect) : effect)
  const run = <A, E>(effect: Effect.Effect<A, E, Registry | Stores>): Promise<A> => {
    const refused = expired()
    if (refused) return Promise.reject(refused)
    const pending = runPromise(gated(effect), signal)
    if (!owner?.directSide) return pending
    return pending.catch(async (error: unknown) => {
      // A termination can interrupt a pre-commit hook before its write reaches SQLite.
      if (
        owner.signal.aborted &&
        (await runPromise(Context.get(services, ThreadStore).getThread(state.thread.id))).terminated !== null
      )
        throw new FlowEnded({ threadId: state.thread.id, flowId: owner.flowId, why: "terminated" })
      throw error
    })
  }
  // queueTool returns void, so its work is done when it returns, and a refusal is thrown. A relayed handle's queueTool
  // passed gateNow before it got here.
  const runSync = <A, E>(effect: Effect.Effect<A, E, Registry | Stores>): A => {
    const refused = expired()
    if (refused !== undefined) throw refused
    const exit = Effect.runSyncExitWith(services)(effect)
    if (Exit.isSuccess(exit)) return exit.value
    const failure = Cause.squash(exit.cause)
    // Narrow recheck finding 1: a call that would wait for the connection is stopped before it writes, so its throw
    // means nothing was queued and a retry cannot run the tool twice.
    if (Cause.isAsyncFiberError(failure)) failure.fiber.interruptUnsafe()
    throw failure
  }
  // A relayed handle's properties and synchronous methods pass the gate too, which returns the target's current agent
  // and termination (review finding 13). Recheck regression 1: they cannot wait for a connection, so while another
  // transaction holds it they check only the chain this process knows, and the stopped gate runs no statement.
  const gateNow = () => {
    if (gate === undefined) return undefined
    const refused = expired()
    if (refused !== undefined) throw refused
    const exit = Effect.runSyncExitWith(services)(gate)
    if (Exit.isSuccess(exit)) return exit.value
    const failure = Cause.squash(exit.cause)
    if (!Cause.isAsyncFiberError(failure)) throw failure
    failure.fiber.interruptUnsafe()
    return undefined
  }
  const awaitGate = () => run(Effect.void)
  // Review finding 9: a relayed handle's writes go through a control bound once to its authority.
  const relayed = authority && state.control.relayed(authority)
  return { check, origin, ownOrigin, relayed, run, runSync, runPromise, signal, gateNow, awaitGate }
}

type Bridge = ReturnType<typeof stateBridge>

function messageQuery(
  messageStore: Context.Service.Shape<typeof MessageStore>,
  threadId: string,
  run: Bridge["run"],
): ThreadState["getMessages"] {
  return async (options = {}) => {
    if (!Predicate.isObject(options)) return invalid("getMessages takes an options object")
    const { order = "desc", includeSilent = false, limit, offset = 0, maxDepth } = options
    if (order !== "asc" && order !== "desc") return invalid("order must be asc or desc")
    if (typeof includeSilent !== "boolean") return invalid("includeSilent must be boolean")
    if (limit !== undefined && typeof limit !== "number") return invalid("limit must be a number")
    if (typeof offset !== "number") return invalid("offset must be a number")
    if (maxDepth !== undefined && typeof maxDepth !== "number") return invalid("maxDepth must be a number")
    return run(
      messageStore.getMessages(threadId, {
        order,
        includeSilent,
        offset,
        ...(limit !== undefined && { limit }),
        ...(maxDepth !== undefined && { maxDepth }),
      }),
    )
  }
}

function messageMethods(
  state: StateContext,
  { run, origin, relayed }: Bridge,
): Pick<
  ThreadState,
  "getMessages" | "getMessage" | "injectMessage" | "updateMessage" | "deleteMessage" | "queueMessage"
> {
  const messageStore = Context.get(state.services, MessageStore)
  const threadId = state.thread.id
  const write = {
    threadId,
    hooks: {
      ...state.hooks,
      get deadlineNanos() {
        return (state.call ?? state.callback ?? state.promptCallback)?.deadlineNanos
      },
    },
    secrets: state.secrets,
    call: state.call ?? state.writeCall,
    parent: state.execution?.parent,
    history: state.execution?.history,
    origin,
  }
  const provenance = relayProvenance(state)
  const writeFailure = (error: HookFailed) =>
    Effect.fail(state.callback?.pastDeadline || state.promptCallback?.pastDeadline ? new HandleExpired() : error)
  return {
    getMessages: messageQuery(messageStore, threadId, run),
    getMessage: (id) =>
      typeof id === "string" ? run(messageStore.getMessage(threadId, id)) : invalid("getMessage takes a string id"),
    injectMessage: async (input) => {
      if (!Predicate.isObject(input)) return invalid("injectMessage takes a message object")
      const { role, content, silent, metadata } = input
      if (role !== "user" && role !== "assistant" && role !== "system")
        return invalid("injectMessage takes the role user, assistant or system")
      if (typeof content !== "string") return invalid("injectMessage takes string content")
      if (silent !== undefined && typeof silent !== "boolean") return invalid("silent must be boolean")
      if (metadata !== undefined && !isRecord(metadata)) return invalid("metadata must be an object")
      return run(
        injectMessage(write, {
          role,
          content,
          ...(silent !== undefined && { silent }),
          ...(metadata !== undefined && { metadata }),
          status: "completed",
        }).pipe(
          Effect.catchTag("HookFailed", writeFailure),
          Effect.map((inserted) => inserted.message),
        ),
      )
    },
    updateMessage: async (id, updates) => {
      if (typeof id !== "string") return invalid("updateMessage takes a string id")
      if (!Predicate.isObject(updates)) return invalid("updateMessage takes an updates object")
      const patch = { ...updates }
      if (patch.content !== undefined && typeof patch.content !== "string") return invalid("content must be a string")
      if (patch.metadata !== undefined && !isRecord(patch.metadata)) return invalid("metadata must be an object")
      return run(updateMessage(write, id, patch).pipe(Effect.catchTag("HookFailed", writeFailure)))
    },
    deleteMessage: (id) =>
      typeof id === "string"
        ? run(
            Effect.tap(messageStore.deleteMessage(threadId, id, origin), (removed) =>
              Effect.sync(() => {
                if (removed) write.history?.deleted(id)
              }),
            ),
          )
        : invalid("deleteMessage takes a string id"),
    queueMessage: (input) => {
      const { authority } = state
      if (!relayed || authority === undefined) return run(state.control.queueMessage(input, state.secrets, origin))
      if (!Predicate.isObject(input)) return run(relayed.queueMessage(input))
      const fields = plainFields(input, ["role", "content", "silent", "metadata", "attachments"], authority.secrets)
      if (Result.isFailure(fields)) return Promise.reject(fields.failure)
      const { role, content, silent, metadata, attachments } = fields.success
      if (Array.isArray(attachments) && attachments.length > 0) return relayedAttachments("queueMessage")
      const tags = provenance(metadata)
      if (Result.isFailure(tags)) return Promise.reject(tags.failure)
      const { provenance: given, ...tagged } = tags.success
      return run(relayed.queueMessage({ role, content, ...(silent !== undefined && { silent }), ...tagged }, given))
    },
  }
}

// Brief answer 5: a relayed write keeps the caller's role. A write toward a child names the thread it came from, and a
// write toward a parent names the child it came from. A value that is not an object is left for the check to refuse.
// Recheck finding 10: the metadata is read once into plain data. Review R6: the provenance stays apart from it, so the
// policy writes it after redacting the caller's metadata.
type Relayed = { readonly metadata?: Record<string, unknown>; readonly provenance: Provenance }
const relayProvenance =
  (state: StateContext) =>
  (metadata: unknown): Result.Result<Relayed, ValueNotJson> => {
    const { authority } = state
    const source = authority && sourceOf(authority)
    const given = metadata === undefined ? {} : metadata
    if (authority === undefined || source === undefined || !isRecord(given))
      return Result.succeed(
        metadata === undefined ? { provenance: {} } : { metadata: metadata as Record<string, unknown>, provenance: {} },
      )
    return Result.map(plainMetadata(given as object, authority.secrets), (plain) => ({
      metadata: plain,
      provenance: state.thread.parentId === source ? { forwarded_from: source } : { subagent_id: source },
    }))
  }

const relayedAttachments = (member: string) =>
  Promise.reject(
    new InvalidArguments({ message: notAvailable(`${member} with attachments through a relayed handle`, "M3b-4") }),
  )

function definitions(state: StateContext, { run, check }: Bridge) {
  const registry = Context.get(state.services, Registry)
  const load =
    (kind: "model" | "prompt" | "agent") =>
    <T = unknown>(name: string) => {
      if (typeof name !== "string") return invalid(`load ${kind} takes a string name`)
      return run(lookup(kind, name, state.from)).then((found) => {
        if (found === undefined) throw new Error(`No ${kind} named ${name} is defined`)
        return found.value as T
      })
    }
  const names = (kind: "model" | "prompt" | "agent") => () => {
    check()
    return registry.definitions
      .filter((definition) => definition.kind === kind)
      .map((definition) => definition.qualifiedName)
  }
  return {
    loadModel: load("model"),
    loadPrompt: load("prompt"),
    loadAgent: load("agent"),
    getPromptNames: names("prompt"),
    getAgentNames: names("agent"),
    getModelNames: names("model"),
  }
}

function environment(
  state: StateContext,
  { run, origin }: Bridge,
): Pick<ThreadState, "env" | "instanceEnv" | "envType" | "setEnv"> {
  const { secrets } = state
  const store = Context.get(state.services, ThreadStore)
  // Rule C18: a relayed handle classifies with its target's declarations, into its source's live set.
  const classified = state.classification ?? Effect.succeed({ secrets, scope: state.scope })
  return {
    env: async (name) => {
      if (typeof name !== "string") return invalid("env takes a string name")
      const found = await run(
        Effect.flatMap(classified, (known) =>
          Effect.map(lookupEnv(known.scope, name, known.secrets, origin), (found) => {
            if (found?.secret) known.secrets.values.add(found.value)
            return found
          }),
        ),
      )
      if (found === undefined) throw new Error(`Environment variable ${name} has no value`)
      return found.value
    },
    instanceEnv: async (name) => {
      if (typeof name !== "string") return invalid("instanceEnv takes a string name")
      const value = await run(instanceEnv(name))
      if (value !== undefined) secrets.values.add(value)
      return value
    },
    envType: async (name) => {
      if (typeof name !== "string") return invalid("envType takes a string name")
      return run(
        Effect.flatMap(classified, (known) =>
          Effect.map(store.getEnv(state.thread.id, name, origin), (row) =>
            row ? learnRow(known.secrets, row) : "secret",
          ),
        ),
      )
    },
    setEnv: async (name, value, options) => {
      if (typeof name !== "string" || !name.length) return invalid("setEnv takes a non-empty string name")
      if (typeof value !== "string") return invalid("setEnv takes a string value")
      if (options !== undefined && !Predicate.isObject(options)) return invalid("setEnv takes an options object")
      const type = options?.type
      if (type !== undefined && type !== "text" && type !== "secret")
        return invalid("setEnv type must be text or secret")
      await run(
        Effect.map(store.setEnv(state.thread.id, name, value, type, origin), (row) => {
          learnRow(secrets, row, value)
        }),
      )
    },
  }
}

// Rule C15 and review finding 1: a relayed queueTool resolves its target in the target's current agent, because the
// queued tool runs there, and checks the uses list of the tool whose state took the outermost handle.
const queueTargetOf = (state: StateContext, toolName: string) =>
  Effect.gen(function* () {
    if (state.authority) {
      const { agentId } = yield* (yield* ThreadStore).getThread(state.thread.id)
      const agent = yield* assignedAgent(agentId)
      const declares = yield* agentDeclares(agentId)
      return yield* queueTarget(state.authority.caller, agent, toolName, state.thread.id, undefined, declares)
    }
    const declares = state.execution
      ? declaresRelationships(state.execution.toolContext.turn, state.execution.run)
      : yield* agentDeclares(state.thread.agentId)
    const source = state.execution?.toolContext.turn.agent
    return yield* queueTarget(state.caller, state.from, toolName, state.thread.id, source, declares)
  })

// Review R3 and brief answer 10: a queued lifecycle call records the side whose view admitted it, so the drain runs it
// with that view. Every other target records the run's current side (sides and turns rule 27).
const queuedSide = (state: StateContext, target: { readonly kind: string }) =>
  state.execution && target.kind === "lifecycle"
    ? callerSide(state.execution.toolContext.turn, state.execution.run)
    : (state.execution?.run.currentSide ?? null)

function toolMethods(
  state: StateContext,
  { check, runPromise, runSync, signal, origin, relayed }: Bridge,
): Pick<ThreadState, "invokeTool" | "queueTool"> {
  return {
    // Threads section 3.1 and Tools section 2.1. The constrained ThreadState of a tool with a uses list lets it leave
    // out the arguments.
    queueTool: (toolName, args) =>
      runSync(
        Effect.gen(function* () {
          if (typeof toolName !== "string")
            return yield* new InvalidArguments({ message: "queueTool takes a string name" })
          const given: unknown = args === undefined ? {} : args
          if (!Predicate.isObject(given))
            return yield* new InvalidArguments({
              message: `queueTool(${String(toolName)}) takes an object of arguments`,
            })
          const target = yield* queueTargetOf(state, toolName)
          if (relayed) return yield* relayed.queueTool(target, given)
          const side = queuedSide(state, target)
          yield* state.control.queueTool(target, given, origin, side, false, state.secrets.values)
        }),
      ),
    // A nested call is pending from here, before its lookup and its validation, so the run waits for it.
    invokeTool: async (toolName, input) => {
      const args = input === undefined && state.caller ? {} : input
      if (typeof toolName !== "string") return invalid("invokeTool takes a string name")
      if (!Predicate.isObject(args)) return invalid("invokeTool takes an object of arguments")
      check()
      const deadlineNanos = (state.call ?? state.callback ?? state.promptCallback)?.deadlineNanos
      const writeCall = state.call ?? state.writeCall
      if (!state.execution)
        return runPromise(
          state.control.direct(
            {
              name: toolName,
              args,
              from: state.from,
              deadlineNanos,
              writeCall,
              secrets: state.secrets,
              // Rule 27: the direct run writes under the caller's own handle as well as the chain it was reached
              // through, so it stops when the hook or tool that started it ends.
              chain:
                origin.kind === "handle"
                  ? [...(state.chain ?? []), { threadId: state.thread.id, origin }]
                  : state.chain,
            },
            origin,
          ),
        )
      const { run: owner, toolContext } = state.execution
      const release = owner.track(`tool ${toolName}`)
      let entered = false
      try {
        if (owner.stopAtBoundary()) return notRun
        const result = await runPromise(
          invokeTool(
            { ...toolContext, deadlineNanos, expired: () => origin.kind === "handle" && origin.expired() },
            state.from,
            state.caller,
            toolName,
            args,
            () => {
              entered = true
            },
            writeCall,
          ),
          signal,
        )
        return !entered && owner.stopAtBoundary() ? notRun : result
      } catch (error) {
        if (owner.promptFailure) throw owner.promptFailure
        if (entered) throw error
        return owner.signal.aborted || owner.stopAtBoundary()
          ? notRun
          : failed(`Preparing tool ${toolName} threw: ${describe(error)}`)
      } finally {
        release()
      }
    },
  }
}

function unavailableMethods(check: () => void) {
  const unavailable = (member: string, arrival: string) => () => {
    check()
    return notYet(member, arrival)()
  }
  const unavailableAsync = (member: string, arrival: string) => async () => {
    check()
    return notYetAsync(member, arrival)()
  }
  return {
    scheduleEffect: unavailableAsync("scheduleEffect", "M4"),
    getScheduledEffects: unavailableAsync("getScheduledEffects", "M4"),
    removeScheduledEffect: unavailableAsync("removeScheduledEffect", "M4"),

    getUserValue: unavailableAsync("getUserValue", "the Users page, which is a Draft"),
    setUserValue: unavailableAsync("setUserValue", "the Users page, which is a Draft"),
    listUserValues: unavailableAsync("listUserValues", "the Users page, which is a Draft"),
    decide: unavailableAsync("decide", "M4"),
    runCode: unavailable("runCode", "M5"),
    skills: {
      list: unavailableAsync("skills.list", "M7"),
      get: unavailableAsync("skills.get", "M7"),
      readFile: unavailableAsync("skills.readFile", "M7"),
      install: unavailableAsync("skills.install", "M7"),
      setEnabled: unavailableAsync("skills.setEnabled", "M7"),
      remove: unavailableAsync("skills.remove", "M7"),
    },
  }
}

function freezeArguments<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) freezeArguments(child)
    Object.freeze(value)
  }
  return value
}

// Rules 40 to 42 and review R10: the one check of a value a child sends up. A root accepts any string (brief answer 2).
const signalProblem = (state: StateContext, member: string, value: unknown) =>
  typeof value !== "string"
    ? `${member} takes a string`
    : value === "" && state.thread.parentId !== null
      ? `${member} takes a non-empty string`
      : undefined

// Rules 40 and 41 and finding 10: a child's notification and label commit when called, in their own transactions fenced
// on the caller's origin, and a notification then claims the parent. On a root a string writes nothing.
const parentSignals = (state: StateContext, bridge: Bridge): Pick<ThreadState, "notifyParent" | "setStatus"> => {
  const threadId = state.thread.id
  const runs = Context.get(state.services, RunStore)
  const registry = Context.get(state.services, SubagentStore)
  const send = <E>(
    member: string,
    value: unknown,
    write: (text: string) => Effect.Effect<void, E, Registry | Stores>,
  ) => {
    const problem = signalProblem(state, member, value)
    if (problem !== undefined) return invalid(problem)
    return bridge.run(state.thread.parentId === null ? Effect.void : write(value as string))
  }
  const secrets = state.secrets.values
  return {
    notifyParent: async (content) =>
      send("notifyParent", content, (text) =>
        Effect.flatMap(runs.notifyParent(threadId, text, bridge.origin, secrets), (parent) =>
          parent === undefined ? Effect.void : state.control.of(parent).wake,
        ),
      ),
    setStatus: async (status) =>
      send("setStatus", status, (text) => registry.setStatusText(threadId, text, bridge.origin, secrets)),
  }
}

// Rule 42 and review R4: stopSession's options are user data, read once inside one try, the prototype check included.
// Each escalation option passes the check its standalone method makes. Undefined refuses.
const sessionOptions = (state: StateContext, options: unknown) => {
  try {
    if (!Predicate.isObject(options) || Array.isArray(options) || !isPlain(options)) return undefined
    const read = plainFields(options, ["result", "notifyParent", "status"], state.secrets.values)
    if (Result.isFailure(read)) return undefined
    const { result, notifyParent, status } = read.success
    if (result !== undefined && typeof result !== "string") return undefined
    for (const [member, value] of [
      ["notifyParent", notifyParent],
      ["status", status],
    ] as const)
      if (value !== undefined && signalProblem(state, member, value) !== undefined) return undefined
    return { result, notify: notifyParent, status } as {
      readonly result?: string | undefined
      readonly notify?: string | undefined
      readonly status?: string | undefined
    }
  } catch {
    return undefined
  }
}

const ownSession = (bridge: Bridge, member: string) => async () => {
  bridge.check()
  return invalid(`${member} acts on the caller's own session, so a handle on another thread cannot call it`)
}

// Rules 25 to 28 and brief answer 9: the registry snapshot, the relayed handles, and the members a child or a relayed
// handle does not offer yet.
const crossingSource = (state: StateContext, bridge: Bridge): CrossingSource => ({
  threadId: state.thread.id,
  origin: bridge.ownOrigin,
  chain: state.chain,
  secrets: state.secrets.values,
  caller: state.caller,
  authority: state.authority,
})

// Review finding 3: the crossing each state's own lookups make, so an after_subagent_created hook's child argument is
// the same crossing as a lookup through the hook's state.
const crossings = new WeakMap<ThreadState, { readonly source: CrossingSource; readonly control: ThreadControl }>()

export const relayFrom = (state: ThreadState, target: Thread) => {
  const crossing = crossings.get(state)
  if (crossing === undefined) return Effect.die(new Error("Spindle made this ThreadState without its crossing"))
  return Effect.flatMap(cross(crossing.source, target), (authority) => relayedState(authority, crossing.control))
}

const treeMembers = (state: StateContext, bridge: Bridge) => {
  const threadId = state.thread.id
  const registry = Context.get(state.services, SubagentStore)
  const threads = Context.get(state.services, ThreadStore)
  const source = crossingSource(state, bridge)
  // Rule C5: each lookup derives its handle's authority in one call.
  const relay = (target: Thread) =>
    Effect.flatMap(cross(source, target), (authority) => relayedState(authority, state.control))
  const parentId = state.thread.parentId
  return {
    getChildThread: (id: string) =>
      typeof id !== "string"
        ? invalid("getChildThread takes a string reference id")
        : bridge.run(
            Effect.gen(function* () {
              if (!(yield* registry.isChild(threadId, id))) return null
              return yield* relay(yield* threads.getThread(id))
            }),
          ),
    getParentThread: () =>
      bridge.run(parentId === null ? Effect.succeed(null) : Effect.flatMap(threads.getThread(parentId), relay)),
    ...(state.authority === undefined
      ? parentSignals(state, bridge)
      : {
          stopSession: ownSession(bridge, "stopSession"),
          notifyParent: ownSession(bridge, "notifyParent"),
          setStatus: ownSession(bridge, "setStatus"),
        }),
  }
}

// The members that act on the thread's session, its queue of agents, and its status.
const sessionMembers = (
  state: StateContext,
  { run, check, origin, relayed }: Bridge,
): Pick<ThreadState, "runAgent" | "stopSession" | "emit" | "user" | "status"> => ({
  runAgent: async (name) => {
    if (typeof name !== "string" || !name.length) return invalid("runAgent takes a non-empty agent name")
    return run(
      Effect.gen(function* () {
        const agent = yield* lookup("agent", name, state.from)
        if (!agent) return yield* new SetupError({ message: `No agent named ${name} is defined` })
        yield* state.control.runAgent(agent.qualifiedName, origin)
      }),
    )
  },
  stopSession: async (options = {}) => {
    check()
    if (!state.execution) return invalid("stopSession needs an active execution")
    const recorded = sessionOptions(state, options)
    if (recorded === undefined)
      return invalid("stopSession takes an options object with optional string result, notifyParent and status")
    // A getter can run past the caller's deadline, so expiry is checked again before anything is recorded.
    check()
    state.execution.run.stopSession("state_stop_session", recorded)
  },
  // No client connects to a thread before the Thread Client API in M6, so an event has no receiver.
  emit: (event) => {
    check()
    if (typeof event !== "string") throw new InvalidArguments({ message: "emit takes a string event name" })
  },
  user: () => run(Effect.succeed(null)),
  status: () => run(relayed?.status ?? state.control.status),
})

// The thread's key-value store. A relayed setValue refuses a secret of its source (rule C17).
const valueMethods = (state: StateContext, { run, origin }: Bridge): Pick<ThreadState, "getValue" | "setValue"> => {
  const threadStore = Context.get(state.services, ThreadStore)
  const threadId = state.thread.id
  return {
    getValue: (key) =>
      typeof key === "string"
        ? (run(threadStore.getValue(threadId, key)) as Promise<never>)
        : invalid("getValue takes a string key"),
    setValue: (key, value) =>
      typeof key !== "string"
        ? invalid("setValue takes a string key")
        : run(
            state.authority
              ? Effect.flatMap(relayedValue(key, value, state.authority.secrets), ({ plain, check }) =>
                  threadStore.setValue(threadId, key, plain, origin, check),
                )
              : threadStore.setValue(threadId, key, value, origin),
          ),
  }
}

// A read of the store finishes in the call that starts it, because no transaction spans an await. Each read gets its
// own copy, so a tool or a hook that changes it changes nothing that a later read sees.
const executionOf = (state: StateContext, check: () => void) => {
  const record = state.execution
  if (record === undefined) return null
  const history = record.durableHistory ?? record.history
  const readHistory = () => {
    check()
    return Effect.runSyncWith(state.services)(history.read).rows.map(({ message }) => copyMessage(message))
  }
  return executionState(record, readHistory, check)
}

export const makeThreadState = (state: StateContext): ThreadState => {
  const bridge = stateBridge(state)
  const { runPromise, origin, check, gateNow } = bridge
  const threadId = state.thread.id
  let terminated = state.thread.terminated
  const args = freezeArguments(structuredClone(state.thread.creationArguments ?? state.thread.arguments))
  // Rule 25: one registry snapshot per handle, read on first access so a step that never reads children pays nothing.
  let children: SubagentRegistryEntry[] | undefined
  const handle: ThreadState = {
    get children() {
      gateNow()
      children ??= readNow(state.services, Context.get(state.services, SubagentStore).list(threadId), "children").map(
        registryEntry,
      )
      return children
    },
    threadId,
    get agentId() {
      return gateNow()?.agentId ?? state.thread.agentId
    },
    userId: null,
    createdAt: state.thread.createdAt,
    get terminated() {
      const current = gateNow()
      return current ? current.terminated : terminated
    },
    get arguments() {
      gateNow()
      return args as Record<string, unknown>
    },
    context: state.context,
    execution: executionOf(state, check),
    ...messageMethods(state, bridge),
    ...definitions(state, bridge),
    ...environment(state, bridge),
    ...toolMethods(state, bridge),
    ...unavailableMethods(check),
    ...fileMethods(state, bridge),
    ...sessionMembers(state, bridge),
    // The termination aborts the execution that this state may belong to, so the call itself is not bound to it.
    terminate: async () => {
      if (state.call?.pastDeadline) throw new HookExpired({ hook: state.call.hook, position: state.call.position })
      if (state.promptCallback?.pastDeadline || state.callback?.pastDeadline) throw new HandleExpired()
      terminated = await runPromise(bridge.relayed?.terminate ?? state.control.terminate(origin))
    },
    ...valueMethods(state, bridge),
    ...treeMembers(state, bridge),
    ...(state.authority !== undefined && refusedMethods()),
  }
  if (state.authority) gateFirst(handle, bridge)
  crossings.set(handle, { source: crossingSource(state, bridge), control: state.control })
  return handle
}

// Hooks section 1.3 and Execution State section 1: an operation at rest has no active prompt, so the agent's hooks
// apply, and state.execution is null. A state that writes text for user code learns the turn's secrets first.
export const atRest = (
  thread: Thread,
  control: ThreadControl,
  options: {
    readonly learn: boolean
    readonly secrets?: Set<string>
    readonly authority?: Authority
  },
) =>
  Effect.gen(function* () {
    const services = yield* Effect.context<Registry | Stores>()
    const agent = yield* assignedAgent(thread.agentId)
    const set: HookSet =
      agent === undefined
        ? { source: { kind: "agent", agentName: thread.agentId }, byPosition: new Map() }
        : yield* agentHooks(agent)
    const known = newSecrets(options.secrets)
    const learn = options.learn || set.byPosition.size > 0
    if (learn) yield* learnRegistrySecrets(known)
    const secrets = yield* loadThreadSecrets(thread.id, known)
    if (agent && learn)
      yield* Effect.ignore(
        Effect.flatMap(
          Effect.orElseSucceed(handoffEntryEnv(thread, thread.agentId), () => undefined),
          (env) => prepareSides(agent, secrets, env),
        ),
      )
    const base = {
      thread,
      services,
      execution: undefined,
      scope: { agent: agent?.value.env, toolEntry: undefined, prompt: undefined },
      context: {},
      secrets,
      control,
      authority: options.authority,
    }
    const hooks: HookScope = {
      set,
      stateFor: (hook, call) => makeThreadState({ ...base, from: hook.definition, hooks, call }),
    }
    return { hooks, secrets, state: makeThreadState({ ...base, from: agent, hooks }) }
  })

// Design note rules 26 to 28: a handle on a parent or a child, which acts on its target as an external caller with the
// target's control. Its writes are fenced on its authority's chain. It redacts with the outermost source's live secret
// set, so a value only the source knows, even one it learns after taking the handle, never reaches the target in plain
// text (rule 43). Review finding 5: building it runs none of the target's authored code. A relayed handle runs none of
// its target's hooks (rule C1), so their bindings are not resolved, and a missing one cannot block a terminate.
const relayedState = (authority: Authority, control: ThreadControl) =>
  Effect.gen(function* () {
    const services = yield* Effect.context<Registry | Stores>()
    const target = authority.target
    const agent = yield* assignedAgent(target.agentId)
    const hooks: HookScope = {
      set: { source: { kind: "agent", agentName: target.agentId }, byPosition: new Map() },
      stateFor: () => Effect.runSync(Effect.die(new Error("A handle on another thread runs no hook of its target"))),
    }
    return makeThreadState({
      thread: target,
      services,
      execution: undefined,
      // An env read through the handle resolves in its classification's scope (rule C18), so no definition is read here.
      scope: { agent: undefined, toolEntry: undefined, prompt: undefined },
      from: agent,
      context: {},
      secrets: newSecrets(authority.secrets),
      hooks,
      control: control.of(target.id),
      authority,
      classification: currentClassification(authority),
    })
  })

interface Classification {
  readonly secrets: Secrets
  readonly scope: EnvScope
}
type ClassificationError = Effect.Error<ReturnType<typeof classify>>

// Review finding 4: a retained handle classifies by its target's current agent, so a handoff that declares a value
// secret makes the next read learn it. The classification is read again only when the assignment changed.
const currentClassification = (authority: Authority) => {
  let cached: { readonly agentId: string; readonly value: Classification } | undefined
  return Effect.gen(function* () {
    const current = yield* (yield* ThreadStore).getThread(authority.target.id)
    if (cached?.agentId === current.agentId) return cached.value
    const { secrets, env } = yield* classify(current, authority.secrets)
    const value = { secrets, scope: { agent: env, toolEntry: undefined, prompt: undefined } }
    cached = { agentId: current.agentId, value }
    return value
  })
}
