import type { LLMProviderInterface, Message, ProviderRequest } from "@standardagents/spec"
import { Effect, Fiber, Predicate } from "effect"
import type { Console, Context, Deferred, Logger } from "effect"
import type { HistoryView } from "#runtime/execution/assemble.ts"
import type { CallContext, ModelCall } from "#runtime/execution/call.ts"
import { drainQueue, queueRecipient } from "#runtime/execution/drain.ts"
import { loadThreadSecrets, newSecrets } from "#runtime/execution/env.ts"
import type { Secrets } from "#runtime/execution/env.ts"
import type { End, Execution } from "#runtime/execution/Execution.ts"
import { HandlerDeliveries, handlerTurn } from "#runtime/execution/handler.ts"
import type { HandlerCall } from "#runtime/execution/handler.ts"
import { makeHistory } from "#runtime/execution/history.ts"
import type { History } from "#runtime/execution/history.ts"
import type { WriteContext } from "#runtime/execution/messages.ts"
import { nextDelivery } from "#runtime/execution/next-delivery.ts"
import { agentParentHooks } from "#runtime/execution/parent-hooks.ts"
import { handoffEntryEnv, prepareSides, promptSecrets } from "#runtime/execution/prepare-sides.ts"
import { initMessage, prepareSide, promptRunner, promptStep } from "#runtime/execution/prompt-tool.ts"
import { isPlain, mapStrings, redactor } from "#runtime/execution/redact.ts"
import { learnRegistrySecrets } from "#runtime/execution/registry-secrets.ts"
import { observedMessage, sessionResult, stopToolOutcome } from "#runtime/execution/response.ts"
import { atRuntimeCap, stopReason } from "#runtime/execution/stop-rules.ts"
import type { ThreadControl } from "#runtime/execution/thread-state.ts"
import { makeToolScope } from "#runtime/execution/tool-scope.ts"
import type { ToolContext } from "#runtime/execution/tools.ts"
import type { Phase, TraceEntry } from "#runtime/execution/trace.ts"
import { handoffFromThread, isAgentTool, loadAgent, otherSide, SetupError } from "#runtime/execution/turn.ts"
import type {
  AgentSides,
  AutomatedSide,
  HandlerSideValue,
  PromptSideValue,
  SideValue,
} from "#runtime/execution/turn.ts"
import type { Registry } from "#runtime/registry/service.ts"
import { toJson } from "#runtime/store/json.ts"
import { MessageStore } from "#runtime/store/MessageStore.ts"
import type { Queued, Thread } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import type { Stores } from "#runtime/store/sqlite.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"

const USAGE_KNOWN_KEYS = new Set([
  "promptTokens",
  "completionTokens",
  "totalTokens",
  "reasoningTokens",
  "cachedTokens",
  "cost",
  "provider",
  "pricing",
])
const PRICING_KNOWN_KEYS = new Set(["inputPerMillion", "cachedInputPerMillion", "outputPerMillion"])

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  Predicate.isObject(value) && !Array.isArray(value) && isPlain(value)

export type ExecutionEvent =
  | { readonly type: "trace"; readonly entry: TraceEntry }
  | { readonly type: "message"; readonly message: Message; readonly handlerOutput?: boolean }
  | { readonly type: "request"; readonly request: ProviderRequest }

export interface ToolScope<T extends AutomatedSide = AutomatedSide> {
  readonly turn: T
  readonly write: WriteContext
  readonly toolContext: ToolContext<T>
}

export interface SideScope extends ToolScope<PromptSideValue> {
  readonly view: HistoryView
  // Rule 7: the primary model and its fallbacks in order, and the provider each one builds when it is tried.
  readonly candidates: readonly PromptSideValue["model"][]
  // The outer effect resolves the model's config, and the inner one yields the provider for each request.
  readonly providerOf: (model: PromptSideValue["model"]) => Effect.Effect<CallContext["provider"], SetupError>
  readonly streamed: CallContext["streamed"]
}

export const DEFAULT_TURN_CAP = 1000
export const DEFAULT_STEP_CAP = 1000

export interface ThreadScope {
  readonly promptCallback?: import("#runtime/execution/callback.ts").Callback
  // Decision D7 and fix rule F1: the composition refusal that ends this nested prompt, wherever it surfaced.
  readonly refused?: Deferred.Deferred<never, SetupError>
  readonly durableHistory?: History
  readonly promptPath?: readonly string[]
  readonly deadlineNanos?: bigint | undefined
  readonly deliveries: HandlerDeliveries
  readonly handlerCalls: HandlerCall[]
  readonly sides: AgentSides
  readonly context: Record<string, unknown>
  readonly thread: Thread
  readonly services: Context.Context<Registry | Stores>
  readonly control: ThreadControl
  readonly secrets: Secrets
  readonly run: Execution
  readonly history: History
  readonly executionStartSeq: number
  readonly delivery: WriteContext
  readonly counter: { step: number; inFlight: number }
  readonly stepCap: number
  readonly turnCap: number
  readonly modelCalls: ModelCall[]
  readonly pending: Fiber.Fiber<void>[]
  readonly redact: (text: string) => string
  record: (phase: Phase, detail: string) => Effect.Effect<void>
  observe: (event: ExecutionEvent | (() => ExecutionEvent)) => Effect.Effect<void>
}

export interface ExecutionOptions {
  readonly onHold?: (operation: string) => Effect.Effect<void>
  readonly toolTimeout?: ToolContext["toolTimeout"]
  // Server rule 23: tool limits in milliseconds, a form a send stores on its tree's root. When set, they replace
  // toolTimeout. all applies to a tool that named does not list.
  readonly toolLimits?: { readonly all?: number; readonly named?: Readonly<Record<string, number>> }
  // The hook time limit in milliseconds, stored the same way. Without it a run uses the HookTimeout of its context.
  readonly hookLimit?: number
  readonly retries?: number
  readonly turnCap?: number
  readonly stepCap?: number
  readonly provider?: LLMProviderInterface
  readonly providerOptions?: Readonly<Record<string, unknown>>
  readonly responseFormat?: ProviderRequest["responseFormat"]
  // The execution adds each secret value it resolves, so that a caller can redact what it prints.
  readonly secrets?: Set<string>
  readonly observe?: (event: ExecutionEvent) => Effect.Effect<void>
  // The loggers a run's warnings go to. A send sets them to its command's, so its tree's runs report there.
  readonly loggers?: ReadonlySet<Logger.Logger<unknown, unknown>>
  // The console those loggers write to, which Effect's console loggers read from the fiber that logs.
  readonly console?: Console.Console
}

interface RunError {
  readonly message: string
  readonly code?: string
  readonly statusCode?: number
  readonly retryAfter?: number
  readonly origin?: string
  readonly upstream?: string
}

export interface StopToolOutcome {
  readonly tool: string
  readonly callId: string
  readonly status: "success" | "error"
  readonly value: unknown
  readonly ambiguous?: true
}

export interface RunOutcome {
  readonly threadId: string
  readonly flowId: string
  readonly status: "idle" | "failed"
  readonly reason: string
  readonly steps: number
  readonly error?: RunError
  readonly stopTool?: StopToolOutcome
  readonly handlerCalls: readonly HandlerCall[]
  readonly trace: readonly TraceEntry[]
  readonly modelCalls: readonly ModelCall[]
}

const stepLog = (threadId: string, run: Execution, secrets: Secrets, options: ExecutionOptions) => {
  const { flowId } = run
  const handlerCalls: HandlerCall[] = []
  const trace: TraceEntry[] = []
  const modelCalls: ModelCall[] = []
  const pending: Fiber.Fiber<void>[] = []
  const redact = redactor(secrets.values)
  const { observe: listener } = options
  const observe =
    listener === undefined
      ? () => Effect.void
      : (event: ExecutionEvent | (() => ExecutionEvent)) => {
          const resolved = typeof event === "function" ? event() : event
          return listener(
            resolved.type === "message" && secrets.values.size
              ? { ...resolved, message: observedMessage(resolved.message, redact) }
              : resolved,
          )
        }
  // Only the text a tool, a provider, or a model wrote is redacted, never a field that the runtime reads back.
  const redactError = <E extends { readonly message: string; readonly origin?: string; readonly upstream?: string }>(
    error: E,
  ): E => ({
    ...error,
    message: redact(error.message),
    ...(error.origin === undefined ? {} : { origin: redact(error.origin) }),
    ...(error.upstream === undefined ? {} : { upstream: redact(error.upstream) }),
  })
  // A log keeps no secret in its keys either, and data that cannot be walked is left out.
  const redactLog = (data: object): Record<string, unknown> | null => {
    try {
      const encoded = toJson(data)
      if (typeof encoded !== "string") {
        return null
      }
      const plain: unknown = JSON.parse(encoded)
      return Predicate.isObject(plain) ? mapStrings(plain, redact, redact) : null
    } catch {
      return null
    }
  }
  const numeric = (value: unknown): number | undefined =>
    typeof value === "number" && Number.isFinite(value) ? value : undefined
  const copyExtraFields = (target: object, data: object, skip: ReadonlySet<string>) => {
    const extras: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(data)) {
      if (!skip.has(key)) {
        Object.defineProperty(extras, key, {
          value,
          enumerable: true,
          writable: true,
          configurable: true,
        })
      }
    }
    const redacted = redactLog(extras)
    if (redacted === null) {
      return
    }
    for (const [key, value] of Object.entries(redacted)) {
      if (!skip.has(key)) {
        Object.defineProperty(target, key, {
          value,
          enumerable: true,
          writable: true,
          configurable: true,
        })
      }
    }
  }
  const redactUsage = (usage: NonNullable<ModelCall["usage"]>): NonNullable<ModelCall["usage"]> => {
    let pricing: NonNullable<ModelCall["usage"]>["pricing"]
    if (isPlainRecord(usage.pricing)) {
      const target: NonNullable<ModelCall["usage"]>["pricing"] = {}
      copyExtraFields(target, usage.pricing, PRICING_KNOWN_KEYS)
      const input = numeric(usage.pricing.inputPerMillion)
      if (input !== undefined) {
        target.inputPerMillion = input
      }
      const cached = numeric(usage.pricing.cachedInputPerMillion)
      if (cached !== undefined) {
        target.cachedInputPerMillion = cached
      }
      const output = numeric(usage.pricing.outputPerMillion)
      if (output !== undefined) {
        target.outputPerMillion = output
      }
      pricing = target
    }
    const out: NonNullable<ModelCall["usage"]> = {
      promptTokens: numeric(usage.promptTokens) ?? 0,
      completionTokens: numeric(usage.completionTokens) ?? 0,
      totalTokens: numeric(usage.totalTokens) ?? 0,
    }
    if (isPlainRecord(usage)) {
      copyExtraFields(out, usage, USAGE_KNOWN_KEYS)
    }
    const reasoning = numeric(usage.reasoningTokens)
    if (reasoning !== undefined) {
      out.reasoningTokens = reasoning
    }
    const cached = numeric(usage.cachedTokens)
    if (cached !== undefined) {
      out.cachedTokens = cached
    }
    const cost = numeric(usage.cost)
    if (cost !== undefined) {
      out.cost = cost
    }
    if (typeof usage.provider === "string") {
      out.provider = redact(usage.provider)
    }
    if (pricing !== undefined) {
      out.pricing = pricing
    }
    return out
  }
  const counter = { step: 0, inFlight: 0 }

  const record = (phase: Phase, detail: string) => {
    const entry: TraceEntry = { step: counter.step, phase, detail: redact(detail) }
    trace.push(entry)
    return listener === undefined ? Effect.void : observe({ type: "trace", entry })
  }

  const report = (end: End, brief: boolean) =>
    Effect.gen(function* () {
      if (!brief) {
        yield* Effect.forEach(pending, Fiber.join, { concurrency: 1, discard: true })
      }
      const calls = brief
        ? []
        : modelCalls.map((call) => ({
            ...call,
            model: redact(call.model),
            ...(call.usage === undefined ? {} : { usage: redactUsage(call.usage) }),
            ...(call.error === undefined ? {} : { error: redactError(call.error) }),
            ...(call.rejected === undefined ? {} : { rejected: redact(call.rejected) }),
            ...(call.metadataError === undefined ? {} : { metadataError: redact(call.metadataError) }),
            ...(Predicate.isNullish(call.metadata) ? {} : { metadata: redactLog(call.metadata) }),
          }))
      return {
        threadId,
        flowId,
        status: end.status,
        reason: end.reason,
        steps: run.steps,
        ...(end.stopTool === undefined ? {} : { stopTool: end.stopTool }),
        ...(end.error === undefined ? {} : { error: redactError(end.error) }),
        trace: brief ? [] : trace,
        modelCalls: calls,
        handlerCalls: handlerCalls.map((call) => (call.error ? { ...call, error: redactError(call.error) } : call)),
      } satisfies RunOutcome
    })

  return { record, observe, report, handlerCalls, modelCalls, pending, counter, redact }
}

const idle = (reason: string, continueIfQueued = false): End => ({ status: "idle", reason, continueIfQueued })

// A completed prompt turn advances the durable counter. A human destination goes
// through the store's atomic queue check so admission racing settlement cannot lose a wakeup.
const afterStep = Effect.fnUntraced(function* (
  side: SideScope,
  thread: ThreadScope,
  step: Exclude<Effect.Success<ReturnType<typeof promptStep>>, undefined | string>,
  sideSteps: number,
) {
  const { run, sides, stepCap } = thread
  const { calls, results, response } = step
  const progress = { text: response.content, calls, sideSteps, totalSteps: run.steps }
  const natural = stopReason(progress, side.turn.config, stepCap)
  if (natural === "session_stop" || natural === "session_fail") {
    run.stopSession(natural, sessionResult(side.turn, calls, natural))
    return run.abortEnd
  }
  if (natural === undefined && run.turns.pending === undefined) {
    return undefined
  }
  if (sides[otherSide(side.turn.side)].kind === "handler") {
    yield* run.settledCallbacks
    if (run.stopAtBoundary()) {
      return run.abortEnd
    }
  }
  const forced = run.turns.takeTarget()
  const reason = forced === undefined ? natural : "force_turn"
  if (reason === undefined) {
    return undefined
  }
  if (reason === "max_total_steps") {
    return idle(reason)
  }
  const sessionEnd = yield* run.completeTurn(
    thread.thread.id,
    side.view,
    sides.agent.value.maxSessionTurns,
    thread.turnCap,
  )
  if (sessionEnd) {
    return sessionEnd
  }
  const next = sides[forced ?? otherSide(side.turn.side)]
  if (next.kind === "human") {
    if (reason === "stop_on_response") {
      return { ...idle(reason, true), replySeq: step.replySeq }
    }
    const stopTool = reason === "stop_tool" ? stopToolOutcome(side.turn, calls, results, thread.redact) : undefined
    return { ...idle(reason === "force_turn" ? "forced_human_turn" : reason, true), ...(stopTool && { stopTool }) }
  }
  if (run.steps >= stepCap) {
    return idle("max_total_steps")
  }
  return { next, reason }
})

const promptTurn = Effect.fnUntraced(function* (
  side: SideScope,
  thread: ThreadScope,
  options: ExecutionOptions,
  handoff: boolean,
) {
  const { run, record, stepCap } = thread
  let steps = 0
  while (true) {
    thread.counter.step++
    if (run.stopAtBoundary()) {
      return run.abortEnd
    }
    const prompted = yield* drainQueue(side, thread)
    if (run.stopAtBoundary()) {
      return run.abortEnd
    }
    if (run.turns.handoff) {
      break
    }
    if (steps === 0 && !handoff && !prompted) {
      return idle("awaiting_human", true)
    }
    const step = yield* promptStep(side, thread, options)
    if (step === "max_total_steps") {
      return idle(step)
    }
    if (run.stopAtBoundary()) {
      return run.abortEnd
    }
    if (step) {
      steps++
    }
    if (run.turns.handoff) {
      break
    }
    if (!step) {
      return run.abortEnd
    }
    const boundary = yield* afterStep(side, thread, step, steps)
    if (boundary) {
      return boundary
    }
    yield* record("stop", "continue")
  }
  if (steps > 0) {
    const end = yield* run.completeTurn(
      thread.thread.id,
      side.view,
      thread.sides.agent.value.maxSessionTurns,
      thread.turnCap,
    )
    if (end) {
      return end
    }
  }
  if (run.steps >= stepCap) {
    return idle("max_total_steps")
  }
  return idle("handoff")
})

const prepareHandler = Effect.fnUntraced(function* (
  thread: ThreadScope,
  turn: HandlerSideValue,
  options: ExecutionOptions,
) {
  const cached = thread.run.turns.handlerScopes.get(turn)
  if (cached) {
    return cached
  }
  const write = thread.delivery
  const { toolContext } = yield* makeToolScope(thread, turn, write.hooks.set, options, {
    runPrompt: promptRunner(thread, turn, options, [], yield* Effect.scope),
  })
  const scope = { turn, write, toolContext }
  thread.run.turns.handlerScopes.set(turn, scope)
  return scope
})

// A prompt side is prepared once per run, with the secrets that promptSecrets gives its scope.
const preparedSide = Effect.fnUntraced(function* (
  scoped: ThreadScope,
  active: PromptSideValue,
  options: ExecutionOptions,
) {
  const cached = scoped.run.turns.scopes.get(active)
  if (cached) {
    return cached
  }
  const side = yield* prepareSide(scoped, active, options)
  scoped.run.turns.scopes.set(active, side)
  return side
})

const takeTurn = Effect.fnUntraced(function* (
  thread: ThreadScope,
  active: SideValue,
  reason: string,
  options: ExecutionOptions,
) {
  if (active.kind === "human") {
    return idle("awaiting_human")
  }
  if (active.kind === "handler") {
    const side = yield* prepareHandler(thread, active, options)
    return yield* handlerTurn(side, thread, reason === "force_turn", thread.turnCap)
  }
  const scoped = { ...thread, secrets: promptSecrets(active, thread.secrets) }
  const side = yield* preparedSide(scoped, active, options)
  const peer = thread.sides[otherSide(active.side)]
  thread.deliveries.begin(peer.kind === "handler" ? active.role : undefined)
  const boundary = yield* promptTurn(side, scoped, options, reason !== "queue")
  thread.deliveries.finish(peer, "next" in boundary)
  return boundary
})

const drainHandoffs = Effect.fnUntraced(function* (initialThread: ThreadScope, options: ExecutionOptions) {
  let thread = initialThread
  let transferred = false
  const { run } = thread
  while (run.turns.handoff && !run.stopAtBoundary()) {
    thread = yield* transferredScope(thread, run.turns.handoff, options)
    transferred = true
  }
  return { thread, transferred }
})

const agentBoundary = Effect.fnUntraced(function* (
  thread: ThreadScope,
  active: SideValue,
  boundary: { readonly next: SideValue; readonly reason: string },
) {
  if (
    boundary.reason === "force_turn" ||
    boundary.next.kind !== "prompt" ||
    (yield* nextDelivery(thread.thread.id, thread.run))?.kind !== "agent"
  ) {
    return undefined
  }
  if (active.kind === "handler" && thread.deliveries.inbox[active.side].length > 0) {
    return "handler_delivery" as const
  }
  return "yield" as const
})

// A new run takes the destination of its FIFO head. Work addressed to a human
// is delivered by the automated peer, which can then park without calling a model.
const advance = Effect.fnUntraced(function* (
  initialThread: ThreadScope,
  options: ExecutionOptions,
  head: Queued | undefined,
  agentEntry: boolean,
) {
  let thread = initialThread
  const { run } = thread
  const entry = queueRecipient(thread.sides, undefined)
  const promptEntry = agentEntry && entry.kind === "prompt"
  if (agentEntry && !promptEntry && (!head || head.kind === "agent")) {
    return idle("handler_idle", true)
  }
  run.turns.active = promptEntry ? entry : queueRecipient(thread.sides, head)
  let reason = promptEntry ? "run_agent" : "queue"
  while (true) {
    if (run.stopAtBoundary()) {
      return run.abortEnd
    }
    const active: SideValue = run.turns.active
    const boundary: End | { next: SideValue; reason: string } = yield* takeTurn(thread, active, reason, options)
    run.turns.pending = undefined
    yield* thread.record("stop", boundary.reason)
    const capped = "status" in boundary && atRuntimeCap(boundary.reason)
    const handoff = yield* drainHandoffs(thread, options)
    if (handoff.transferred) {
      thread = handoff.thread
      reason = "handoff"
      if (!capped) {
        continue
      }
    }
    if (!("next" in boundary)) {
      return boundary
    }
    const pendingAgent = yield* agentBoundary(thread, active, boundary)
    if (pendingAgent === "handler_delivery") {
      run.turns.active = active
      reason = "handler_delivery"
      continue
    }
    if (pendingAgent === "yield") {
      return idle(boundary.reason, true)
    }
    run.turns.active = boundary.next
    reason = boundary.reason
  }
})

const transferredScope = Effect.fnUntraced(function* (
  source: ThreadScope,
  transfer: NonNullable<Execution["turns"]["handoff"]>,
  options: ExecutionOptions,
) {
  const { turns } = source.run
  yield* transfer.previous.drained.await
  turns.handoff = undefined
  turns.pending = undefined
  turns.agents.clear()
  turns.scopes.clear()
  turns.handlerScopes.clear()
  source.deliveries.begin(undefined)
  source.deliveries.inbox.a.length = 0
  source.deliveries.inbox.b.length = 0
  const stored = yield* (yield* ThreadStore).getThread(source.thread.id)
  const start = (yield* (yield* MessageStore).latestMessageSeq(stored.id)) + 1
  const thread = yield* agentScope(
    { ...source, thread: stored, secrets: transfer.secrets, executionStartSeq: start },
    transfer.sides,
    options,
  )
  turns.agentName = stored.agentId
  turns.agents.set(stored.agentId, thread)
  const target = queueRecipient(thread.sides, undefined)
  turns.active = target
  if (
    target.kind !== "human" &&
    (transfer.entry?.initUserMessageProperty !== undefined || transfer.entry?.initAttachmentsProperty !== undefined)
  ) {
    thread.deliveries.begin(target.side === "a" ? "user" : "assistant")
    yield* initMessage(
      { turn: target, write: thread.delivery },
      thread,
      transfer.entry,
      transfer.args,
      transfer.attachments,
    )
    thread.deliveries.finish(target, !turns.handoff)
  }
  return thread
})

const prepareAgentScope = Effect.fnUntraced(function* (
  base: Omit<ThreadScope, "delivery" | "sides">,
  name: string,
  options: ExecutionOptions,
) {
  const agent = yield* loadAgent(name, true)
  const secrets: Secrets = { ...base.secrets, names: new Set(), agentText: new Set(), declaredText: new Set() }
  const scoped = { ...base, secrets }
  const sides = yield* prepareSides(agent, secrets, yield* handoffEntryEnv(base.thread, name))
  if (name !== base.thread.agentId) {
    for (const side of [sides.a, sides.b]) {
      if (side.kind !== "prompt") {
        continue
      }
      for (const { tool } of side.tools.values()) {
        if (!isAgentTool(tool)) {
          continue
        }
        const problem = yield* handoffFromThread(base.thread.agentId, agent, tool)
        if (problem) {
          return yield* new SetupError({ message: problem })
        }
      }
    }
  }
  return yield* agentScope(scoped, sides, options)
})

const agentScope = Effect.fnUntraced(function* (
  scoped: Omit<ThreadScope, "delivery" | "sides">,
  sides: AgentSides,
  options: ExecutionOptions,
) {
  const { hooks } = yield* makeToolScope(
    scoped,
    { kind: "agent", agent: sides.agent },
    yield* agentParentHooks(sides, scoped.secrets, scoped.thread.id),
    options,
  )
  const delivery: WriteContext = {
    threadId: scoped.thread.id,
    hooks,
    secrets: scoped.secrets,
    call: undefined,
    history: scoped.history,
    origin: { kind: "flow", flowId: scoped.run.flowId },
  }
  return { ...scoped, delivery, sides }
})

export const prepareSteps = Effect.fnUntraced(function* (
  threadId: string,
  run: Execution,
  control: ThreadControl,
  options: ExecutionOptions,
) {
  const secrets = newSecrets(run.secrets)
  const log = stepLog(threadId, run, secrets, options)
  const stepCap = options.stepCap ?? DEFAULT_STEP_CAP
  const turnCap = options.turnCap ?? DEFAULT_TURN_CAP
  const setup = yield* Effect.cached(
    Effect.gen(function* () {
      const executionStartSeq = (yield* (yield* MessageStore).latestMessageSeq(threadId)) + 1
      const thread = yield* (yield* ThreadStore).getThread(threadId)
      const services = yield* Effect.context<Registry | Stores>()
      const deliveries = new HandlerDeliveries()
      const history = makeHistory(threadId, {
        onInsert: (row) => {
          if (!row.message.depth) {
            deliveries.inserted(row)
          }
        },
        onUpdate: (message) => deliveries.updated(message),
        onDelete: (messageId) => deliveries.deleted(messageId),
      })
      yield* learnRegistrySecrets(secrets)
      return {
        thread,
        services,
        secrets: yield* loadThreadSecrets(threadId, secrets, { kind: "flow", flowId: run.flowId }),
        control,
        history,
        run,
        context: run.context,
        stepCap,
        turnCap,
        ...log,
        deliveries,
        executionStartSeq,
      }
    }),
  )
  const dispatch = Effect.gen(function* () {
    if (run.stopAtBoundary()) {
      return run.abortEnd
    }
    const base = yield* setup
    const store = yield* RunStore
    let head = yield* nextDelivery(threadId, run)
    const entry = head?.kind === "agent" ? head : undefined
    const name = entry?.agentName ?? run.turns.agentName ?? base.thread.agentId
    // F1: a queued agent leaves the queue only once its scope and the side it starts are ready, provider included, so
    // a setup failure leaves the entry queued.
    const scope =
      run.turns.agents.get(name) ??
      (yield* prepareAgentScope({ ...base, thread: yield* (yield* ThreadStore).getThread(threadId) }, name, options))
    if (entry) {
      const starts = queueRecipient(scope.sides, undefined)
      if (starts.kind === "prompt") {
        yield* preparedSide({ ...scope, secrets: promptSecrets(starts, scope.secrets) }, starts, options)
      }
      yield* store.consumeQueued(threadId, entry.seq, run).pipe(
        Effect.tap(() => Effect.sync(() => run.recordTaken(entry.seq))),
        Effect.uninterruptible,
      )
      head = yield* nextDelivery(threadId, run)
    }
    run.turns.agentName = name
    run.turns.agents.set(name, scope)
    return yield* advance(scope, options, head, !!entry)
  })
  return { advance: dispatch, report: log.report, stepCap }
})

/** @internal */
export type { RunError }
