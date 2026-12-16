import type { AttachmentRef } from "@standardagents/spec"
import { Cause, Deferred, Effect, Exit, Latch, Scheduler, Semaphore } from "effect"
import type { Fiber, Scope } from "effect"
import type { SqlError } from "effect/sql/SqlError"
import { ProviderFailure } from "#runtime/execution/call.ts"
import type { Callback } from "#runtime/execution/callback.ts"
import { callerSecretsOf } from "#runtime/execution/env.ts"
import { flushEvents } from "#runtime/execution/live.ts"
import { CLOSING } from "#runtime/execution/run-status.ts"
import type { ExecutionOptions, RunOutcome, SideScope, ThreadScope, ToolScope } from "#runtime/execution/step.ts"
import { atRuntimeCap } from "#runtime/execution/stop-rules.ts"
import type { PromptError } from "#runtime/execution/tools.ts"
import { SetupError } from "#runtime/execution/turn.ts"
import type { HandlerSideValue, PromptSideValue, Side, SideValue } from "#runtime/execution/turn.ts"
import type { Registry } from "#runtime/registry/service.ts"
import { FlowEnded } from "#runtime/store/model.ts"
import type { ThreadNotFound } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import type { UpwardFacts } from "#runtime/store/RunStore.ts"
import type { Stores } from "#runtime/store/sqlite.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { describeCause } from "#runtime/untrusted.ts"

export interface ExecutionWork {
  readonly advance: Effect.Effect<End, { readonly message: string }, Registry | Stores | Scope.Scope>
  readonly report: (end: End, brief: boolean) => Effect.Effect<RunOutcome>
  readonly stepCap: number
  // Design note rule C42: a direct run's deadline, which bounds the read that decides whether to initialize.
  readonly deadline?: bigint | undefined
}

type Work = Effect.Effect<ExecutionWork, never, Registry | Stores | Scope.Scope>

export type RootAnswer = { readonly session: string } | { readonly replySeq: number }

export interface End extends Pick<RunOutcome, "status" | "reason" | "error" | "stopTool"> {
  // The exact row for this proposed end. A continuation discards the proposal.
  readonly replySeq?: number
  readonly continueIfQueued?: boolean
  // The human-backed side whose turn is next, when the end knows it better than its reason does.
  readonly due?: Side | null
}

// Sides and turns rule 15: these ends hand control to the agent's human side.
const toHuman = new Set(["stop_tool", "stop_on_response", "max_side_steps", "forced_human_turn", "awaiting_human"])

const settledAs = {
  terminated: { status: "idle", reason: "aborted" },
  stopped: { status: "idle", reason: "aborted_by_user" },
  superseded: { status: "failed", reason: "execution_lost" },
  capped: { status: "idle", reason: "max_total_steps" },
} as const satisfies Record<string, End>

const failure = (cause: Cause.Cause<{ readonly message: string }>, direct = false): End | FlowEnded => {
  const found = Cause.findError(cause)
  if (found._tag === "Failure") {
    const defect = Cause.squash(cause)
    return {
      status: "failed",
      reason: "fatal_error",
      error: { message: describeCause(defect) },
    }
  }
  const e = found.success
  if (e instanceof FlowEnded) {
    return e
  }
  const error =
    e instanceof ProviderFailure
      ? {
          message: e.message,
          code: e.code,
          ...(e.statusCode === undefined ? {} : { statusCode: e.statusCode }),
          ...(e.retryAfter === undefined ? {} : { retryAfter: e.retryAfter }),
          ...(e.origin === undefined ? {} : { origin: e.origin }),
          ...(e.upstream === undefined ? {} : { upstream: e.upstream }),
        }
      : { message: e.message }
  return { status: "failed", reason: direct || e instanceof SetupError ? "fatal_error" : "step_error", error }
}

class AgentGeneration {
  readonly retired = Latch.makeUnsafe()
  readonly drained = Latch.makeUnsafe(true)
  #prompts = 0

  trackPrompt() {
    this.#prompts++
    this.drained.closeUnsafe()
    return () => {
      if (--this.#prompts === 0) {
        this.drained.openUnsafe()
      }
    }
  }
}

// A scope is local to this execution and to the resolved side of its agent.
class TurnController {
  readonly transferLock = Semaphore.makeUnsafe(1)
  // Once a terminal binding starts, later siblings may finish but cannot replace the owner.
  sessionTerminal = false
  generation = new AgentGeneration()
  handoff:
    | {
        sides: ThreadScope["sides"]
        secrets: ThreadScope["secrets"]
        args: Record<string, unknown>
        entry: import("#runtime/execution/turn.ts").ToolEntry | undefined
        attachments: readonly AttachmentRef[]
        previous: AgentGeneration
      }
    | undefined
  agentName: string | undefined
  readonly agents = new Map<string, ThreadScope>()
  active: SideValue | undefined
  pending: Side | undefined
  readonly handlerScopes = new Map<HandlerSideValue, ToolScope<HandlerSideValue>>()
  readonly scopes = new Map<PromptSideValue, SideScope>()

  retire() {
    const previous = this.generation
    this.generation = new AgentGeneration()
    previous.retired.openUnsafe()
    return previous
  }

  takeTarget() {
    const target = this.pending
    this.pending = undefined
    return target
  }
}

type SessionReason = "session_stop" | "session_fail" | "state_stop_session"
// What a session action sends up with its close: a bound call's values, or stopSession's options (rule 42).
type SessionUpward = Pick<UpwardFacts, "result" | "attachments" | "notify" | "status">

export class Execution {
  readonly flowId: string
  // Sides-and-turns rule 6: one ThreadState.context per execution, shared by its initialization and everything after.
  readonly context: Record<string, unknown> = {}
  readonly #abort = new AbortController()
  readonly signal = this.#abort.signal
  readonly #pending = new Map<symbol, string>()
  readonly #stopRequested = Latch.makeUnsafe()
  readonly waitForStop = this.#stopRequested.await
  readonly #released = Latch.makeUnsafe()
  readonly #done = Deferred.makeUnsafe<RunOutcome, SqlError | ThreadNotFound>()
  readonly settlement = Object.freeze({
    await: Deferred.await(this.#done),
    isDone: () => Deferred.isDoneUnsafe(this.#done),
  })
  #phase: "running" | "waiting" | "holding" | "dropping" | "ended" = "running"
  #stop: Side | "user" | undefined
  // True when the stop is only the mark of a cancel. Such a run keeps its own rule for queued work at the cap.
  #stopFromCancel = false
  // Server rule 38: a run cancelled because its process is exiting starts no work when it settles. What it left stays
  // durable for the next poll.
  #exiting = false
  displaced?: FlowEnded["why"]
  directSide?: Side
  // Fix round 1, S3: the flows whose settlement depends on this run, the chain of the direct call that claimed it. A
  // blocking call the run makes names them as waiters, in its initialization too (rule C34).
  callers: readonly string[] = []
  get currentSide() {
    return this.directSide ?? this.turns.active?.side ?? "a"
  }
  readonly turns = new TurnController()
  readonly #steps = { a: 0, b: 0 }
  #fiber?: Fiber.Fiber<RunOutcome, SqlError | ThreadNotFound>
  #tookEntry = false
  #completedTurns = 0
  #stopSession: { side: Side; reason: SessionReason; upward: SessionUpward } | undefined
  #delivered: string | undefined
  readonly #served: { readonly threadId: string; readonly flowId: string }[] = []
  // Fix round 2: the names a direct run's prepared definitions declare secret. A turn-driven run reads its agent scope's.
  #declared: ReadonlySet<string> | undefined
  // Review finding 6: the sequence and text of the last reply that side A's own prompt wrote in this run.
  #reply: { readonly seq: number; readonly text: string } | undefined
  #sessionEnd: End | undefined
  #promptFailure: PromptError | undefined

  readonly #onTake: ((seq: number, run: Execution) => void) | undefined

  readonly directWatermark: number | undefined
  // Claimed for a start obligation (ownership decision 7), so a failure before its first take marks the start failed.
  #start: boolean
  // Design note rule 3: the human side a handler's last event handed the turn to, or null.
  handlerDue: Side | null = null
  // Design note rule C6: the one secret set that the execution, its initialization, and every callback in it redact
  // with.
  readonly secrets: Set<string>
  readonly callerSecrets: ReadonlySet<string>
  // Secrets added after admission whose durable classify write is still pending settlement/supervisor flush.
  readonly pendingClassifications = new Set<string>()
  constructor(
    flowId: string,
    onTake?: (seq: number, run: Execution) => void,
    directWatermark?: number,
    start = false,
    secrets = new Set<string>(),
  ) {
    this.directWatermark = directWatermark
    this.#onTake = onTake
    this.flowId = flowId
    this.#start = start
    this.secrets = secrets
    this.callerSecrets = callerSecretsOf(secrets)
  }
  // Decision 7: a run that initializes a child serves its start, even when a human send claimed it.
  servesStart() {
    this.#start = true
  }
  // Brief answer 5: a direct run's setup is done, so a failure of the dispatched tool is not a start failure.
  startServed() {
    this.#start = false
  }
  declare(names: ReadonlySet<string>) {
    this.#declared = names
  }
  recordReply(reply: { readonly seq: number; readonly text: string }) {
    this.#reply = reply
  }
  // Review R5: the parent this run's committed settlement enqueued an upward entry for, read after the settlement.
  get delivered() {
    return this.#delivered
  }
  // Ownership decision 2 and review R8: the child runs that served only this run's deleted waits, read after the commit.
  get served(): readonly { readonly threadId: string; readonly flowId: string }[] {
    return this.#served
  }
  recordTaken(seq: number) {
    this.#tookEntry = true
    this.#onTake?.(seq, this)
  }
  get sideASteps() {
    return this.#steps.a
  }
  get sideBSteps() {
    return this.#steps.b
  }
  get steps() {
    return this.sideASteps + this.sideBSteps
  }
  recordStep(side: Side) {
    this.#steps[side]++
  }
  completeTurn(threadId: string, view: SideScope["view"] | undefined, limit: number | undefined, turnCap: number) {
    return Effect.gen({ self: this }, function* () {
      const completed = yield* (yield* RunStore).completeTurn(threadId, this.flowId, view !== undefined)
      this.#completedTurns++
      if (view) {
        view.turnStartSeq = Math.max(view.turnStartSeq, completed.last_seq + 1)
      }
      if (limit !== undefined && completed.session_turns >= limit) {
        this.#sessionEnd = { status: "idle", reason: "max_session_turns", continueIfQueued: false }
      } else if (limit === undefined && this.#completedTurns >= turnCap) {
        this.#sessionEnd = { status: "idle", reason: "max_total_turns" }
      }
      return this.#sessionEnd
    }).pipe(Effect.uninterruptible)
  }
  get ended() {
    return this.#phase === "ended"
  }
  stopAtBoundary() {
    return this.#stop === undefined && !this.#stopSession ? undefined : this.abortEnd
  }
  get stoppedBy() {
    return this.#stop === "user" ? undefined : (this.#stop ?? this.#stopSession?.side)
  }
  // Brief answer 7: the last call of the run replaces the reason and the options whole.
  stopSession(reason: SessionReason = "state_stop_session", upward: SessionUpward = {}) {
    this.#stopSession = { side: this.currentSide, reason, upward }
    this.#stopRequested.openUnsafe()
  }
  get abortEnd() {
    if (this.#stop === undefined && this.#stopSession) {
      return {
        status: this.#stopSession.reason === "session_fail" ? ("failed" as const) : ("idle" as const),
        reason: this.#stopSession.reason,
      }
    }
    return { status: "idle", reason: this.#stop === "user" ? "aborted_by_user" : "aborted" } as const
  }
  requestStop(by: Side | "user" = "user") {
    // A stop taken while the run waits for its callbacks keeps the run's outcome and leaves queued work queued.
    if (this.#phase !== "running" && this.#phase !== "waiting") {
      return false
    }
    this.#stop ??= by
    this.#stopRequested.openUnsafe()
    return true
  }
  call<A>(callback: Callback, operation: string, invoke: () => PromiseLike<A> | A) {
    return callback.invoke(invoke, () => this.track(operation))
  }
  track(operation: string) {
    const token = Symbol(operation)
    this.#pending.set(token, operation)
    if (this.#phase !== "dropping") {
      this.#released.closeUnsafe()
    }
    return () => {
      this.#pending.delete(token)
      this.#releaseIfReady()
    }
  }
  #releaseIfReady() {
    if (this.#phase === "dropping" || !this.#pending.size) {
      this.#released.openUnsafe()
    }
  }
  get settledCallbacks() {
    return Effect.gen({ self: this }, function* () {
      while (this.#phase !== "dropping" && this.#pending.size) {
        yield* this.#released.await
      }
    })
  }
  get waitingOn() {
    return this.#phase === "holding" || this.#phase === "waiting" ? this.#pending.values().next().value : undefined
  }

  // invokeTool crosses a user Promise boundary. A tool can catch that rejection,
  // so the owning execution must also receive the storage or ownership failure.
  failPrompt(error: PromptError) {
    this.recordFailure(error)
    this.cancel("displace")
  }

  // Records the failure the settlement reports without changing how a stop already under way treats live callbacks.
  recordFailure(error: PromptError) {
    this.#promptFailure ??= error
  }

  get promptFailure() {
    return this.#promptFailure
  }

  cancel(mode: "hold" | "exit" | "displace") {
    if (!this.ended) {
      const waiting = this.#phase === "waiting"
      if (mode !== "displace" && this.#stop === undefined) {
        this.#stop = "user"
        this.#stopFromCancel = true
      }
      this.#phase = mode === "hold" && this.#phase !== "dropping" ? "holding" : "dropping"
      this.#exiting ||= mode === "exit"
      this.#releaseIfReady()
      if (waiting) {
        this.#abort.abort()
      }
    }
    this.#fiber?.interruptUnsafe()
    return this.settlement
  }

  #waitForCallbacks(notify: NonNullable<ExecutionOptions["onHold"]>) {
    return Effect.gen({ self: this }, function* () {
      let notificationError: Cause.Cause<never> | undefined
      const operation = this.#pending.values().next().value
      if (operation !== undefined && this.#phase === "running") {
        this.#phase = "waiting"
        const notified = yield* Effect.exit(Effect.interruptible(Effect.suspend(() => notify(operation))))
        if (Exit.isFailure(notified) && !Cause.hasInterruptsOnly(notified.cause)) {
          notificationError = notified.cause
        }
      }
      if (this.#phase === "holding" || this.#phase === "dropping") {
        this.#abort.abort()
        // Return control to the abort caller before publishing the outcome.
        yield* Effect.yieldNow
      }
      while (this.#phase !== "dropping" && this.#pending.size) {
        yield* this.#released.await
      }
      if (this.#phase === "waiting") {
        this.#phase = "running"
      }
      return notificationError
    })
  }

  // Design note rules 1 and 3: the session facts that only the run knows, read before its scopes are cleared.
  #sessionFacts(end: End) {
    const agent = this.turns.agents.get(this.turns.agentName ?? "")
    const sides = agent?.sides
    let human: "a" | "b" | null = null
    if (sides?.a.kind === "human") {
      human = "a"
    } else if (sides?.b.kind === "human") {
      human = "b"
    }
    const sessionAction =
      this.#stopSession?.reason ?? (this.#sessionEnd?.reason === "max_session_turns" ? "max_session_turns" : undefined)
    const fallbackDue = toHuman.has(end.reason) ? human : null
    const due = end.due === undefined ? fallbackDue : end.due
    return {
      sessionAction,
      due,
      startFailed: this.#start && end.status === "failed",
      delivered: (parentId: string) => {
        this.#delivered = parentId
      },
      upward: {
        secrets: { values: this.secrets, names: agent?.secrets.names ?? this.#declared ?? new Set<string>() },
        ...this.#stopSession?.upward,
        ...(this.#reply !== undefined && { reply: this.#reply }),
        ...(end.error && { error: end.error.message }),
      },
    } as const
  }

  #settle(store: RunStore["Service"], threadId: string, end: End | FlowEnded, stepCap: number) {
    // Ownership decision 2 and review R8: the served child runs publish only once the settlement has committed, so a
    // rolled-back settlement cancels none.
    const served: { readonly threadId: string; readonly flowId: string }[] = []
    const pending = this.pendingClassifications.size > 0 ? new Set(this.pendingClassifications) : undefined
    const clearPending = () => {
      if (pending !== undefined) {
        for (const value of pending) {
          this.pendingClassifications.delete(value)
        }
      }
    }
    const settle = Effect.gen({ self: this }, function* () {
      if (end instanceof FlowEnded) {
        const settlement = yield* store.endedAs(threadId, this.flowId, end.why)
        if (pending !== undefined) {
          yield* ThreadStore.use((threads) => threads.classify(threadId, pending)).pipe(
            Effect.tap(() => Effect.sync(clearPending)),
            Effect.catchTag("SqlError", () => Effect.void),
          )
        }
        return settlement
      }
      const settlement = yield* store.settle(
        threadId,
        { flowId: this.flowId },
        { state: end.status, reason: end.reason },
        {
          direct:
            this.directWatermark === undefined
              ? undefined
              : {
                  watermark: this.directWatermark,
                  wakeSenders: this.#shouldRestart(this.#phase, end),
                },
          tookEntry: this.#tookEntry,
          continueIfQueued: !!end.continueIfQueued && (this.#stop === undefined || this.#stopFromCancel),
          // A cancelled run never takes queued work itself. At the cap it still ends as the cap ends a run.
          settleOnly: this.#phase === "holding" || this.#phase === "dropping",
          atCap: this.steps >= stepCap,
          closing: end.status === "failed" ? CLOSING.failed : CLOSING.aborted,
          ...(pending === undefined ? {} : { classified: pending }),
          ...this.#sessionFacts(end),
          served: (childId, flowId) => {
            served.push({ threadId: childId, flowId })
          },
        },
      )
      clearPending()
      return settlement
    })
    // A poll must not observe the released claim between SQLite commit and this local transition.
    return settle.pipe(
      Effect.map((settlement) => {
        this.#served.push(...served)
        if (settlement === "terminated" || settlement === "superseded") {
          this.displaced = settlement
        }
        return { settlement, phase: this.#phase }
      }),
      Effect.onExit((exit) =>
        Effect.sync(() => {
          if (Exit.isFailure(exit) || exit.value.settlement !== "continue") {
            this.#phase = "ended"
          }
        }),
      ),
      Effect.provideService(Scheduler.PreventSchedulerYield, true),
    )
  }

  #proposeEnd(
    exit: Exit.Exit<End, { readonly message: string }>,
    interrupted: boolean,
    notify: NonNullable<ExecutionOptions["onHold"]>,
  ) {
    return Effect.gen({ self: this }, function* () {
      let proposed: End | FlowEnded
      if (Exit.isSuccess(exit)) {
        proposed = exit.value
      } else if (interrupted) {
        proposed = this.abortEnd
      } else {
        proposed = failure(exit.cause, this.directWatermark !== undefined)
      }
      if (proposed instanceof FlowEnded) {
        this.#abort.abort()
        return proposed
      }
      const notificationError = yield* this.#waitForCallbacks(notify)
      if (interrupted && this.#sessionEnd) {
        return this.#sessionEnd
      }
      if ((this.directSide && this.#stop && proposed.status === "idle") || this.#stopSession) {
        return this.abortEnd
      }
      return notificationError ? failure(notificationError) : proposed
    })
  }

  #shouldRestart(phase: string, end: End) {
    if (phase === "dropping" || end.status !== "idle" || atRuntimeCap(end.reason)) {
      return false
    }
    return phase === "holding" || this.directWatermark !== undefined
  }

  #finish(threadId: string, steps: Work, onHold?: ExecutionOptions["onHold"]) {
    return Effect.gen({ self: this }, function* () {
      const store = yield* RunStore
      const { advance, report, stepCap } = yield* steps
      let pendingHold = onHold
      const notify = (operation: string) => {
        const once = pendingHold
        pendingHold = undefined
        return once?.(operation) ?? Effect.void
      }
      while (true) {
        const exit = yield* Effect.exit(Effect.interruptible(advance))
        const interrupted = Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
        const boundary = yield* this.#proposeEnd(exit, interrupted, notify)
        const proposed = this.#promptFailure ? failure(Cause.fail(this.#promptFailure), true) : boundary
        const end: End = proposed instanceof FlowEnded ? settledAs[proposed.why] : proposed
        const { settlement, phase } = yield* this.#settle(store, threadId, proposed, stepCap)
        if (settlement === "continue") {
          continue
        }
        yield* flushEvents(threadId)
        const result: End = settlement === "settled" ? end : settledAs[settlement]
        // A run that ended at the step cap leaves queued work for the next trigger, whatever ended its wait.
        const restart = settlement === "settled" && this.#shouldRestart(phase, end)
        const brief = interrupted || phase === "holding" || phase === "dropping"
        const details = report(result, brief)
        const outcome =
          Exit.isFailure(exit) || brief
            ? yield* details
            : yield* Effect.interruptible(details).pipe(
                Effect.catchCauseIf(Cause.hasInterruptsOnly, () => {
                  this.#abort.abort()
                  return report(result, true)
                }),
              )
        const session = result.reason === "state_stop_session" ? this.#stopSession?.upward.result : undefined
        return { outcome, restart, settlement, session, replySeq: result.replySeq }
      }
    })
  }

  start<R>(
    threadId: string,
    scope: Scope.Scope,
    steps: Work,
    resume: Effect.Effect<unknown, never, R>,
    remove: () => void,
    onHold?: ExecutionOptions["onHold"],
    reclaim: Effect.Effect<void, never, R> = Effect.void,
    capture?: (answer: RootAnswer) => void,
  ) {
    // Mask the driver before its first turn. Only the work between settlement boundaries is interruptible.
    const publish = Effect.gen({ self: this }, function* () {
      const { outcome, restart, settlement, session, replySeq } = yield* this.#finish(threadId, steps, onHold)
      if (capture && settlement === "settled" && outcome.status === "idle") {
        if (session !== undefined) {
          capture({ session })
        } else if (replySeq !== undefined) {
          capture({ replySeq })
        }
      }
      // Ownership decision 6: work left behind with a wake starts the thread again.
      if (restart) {
        yield* resume
      } else if (!this.#exiting && (settlement === "settled" || settlement === "capped")) {
        yield* reclaim
      }
      return outcome
    }).pipe(
      Effect.onExit((exit) => {
        this.turns.agents.clear()
        this.turns.scopes.clear()
        this.turns.handlerScopes.clear()
        remove()
        return Deferred.done(this.#done, exit)
      }),
    )
    return Effect.map(Effect.forkIn(Effect.scoped(publish), scope, { uninterruptible: true }), (fiber) => {
      this.#fiber = fiber
      if (this.#phase === "holding" || this.#phase === "dropping") {
        fiber.interruptUnsafe()
      }
    })
  }
}
