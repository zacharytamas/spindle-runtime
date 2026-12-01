import type { AttachmentRef, QueueMessageInput, ThreadStatus } from "@standardagents/spec"
import { Context, Data, Duration, Effect, Layer, Option, Predicate, Scope } from "effect"
import type { SqlError } from "effect/sql/SqlError"
import { processId } from "#platform"
import { type Admission, admissionPolicy } from "#runtime/execution/admission.ts"
import { childOutput, withInitialization } from "#runtime/execution/child-start.ts"
import { directExecution } from "#runtime/execution/direct.ts"
import { Execution, type ExecutionWork } from "#runtime/execution/Execution.ts"
import { CLOSING } from "#runtime/execution/run-status.ts"
import { type ExecutionOptions, prepareSteps, type RunOutcome } from "#runtime/execution/step.ts"
import type { AdmissionError, ThreadControl } from "#runtime/execution/thread-state.ts"
import { projectAttachment } from "#runtime/execution/tools.ts"
import { loadAgent, roleOf, type SetupError, senderSide } from "#runtime/execution/turn.ts"
import { Registry } from "#runtime/registry/Registry.ts"
import {
  type Chain,
  type Claim,
  external,
  originFlow,
  type ThreadNotFound,
  ThreadTerminated,
  type WriteOrigin,
} from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import type { Stores } from "#runtime/store/sqlite.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { everyIndex } from "#runtime/untrusted.ts"

const CONTROL_POLL = Duration.millis(250)

export class InvalidOption extends Data.TaggedError("InvalidOption")<{ readonly message: string }> {}

export interface Delivery {
  readonly failedDelivery?: true
  readonly stillQueued?: boolean
  // The outcome of the execution that took the message, when this process ran it.
  readonly outcome?: RunOutcome
  // The run status once no execution holds the thread.
  readonly status: ThreadStatus
}

export type WaitingHolder = { kind: "remote"; pid: number } | { kind: "local"; pid: number; operation?: string }

interface SendOptions extends ExecutionOptions {
  // References to files the thread already holds, which the human's message carries.
  readonly attachments?: ReadonlyArray<AttachmentRef>
  readonly interruptedWhileQueued?: Effect.Effect<void>
  readonly onAdmitted?: (seq: number) => void
  readonly onWaiting?: (holder: WaitingHolder) => Effect.Effect<void>
}

export class ThreadSupervisor extends Context.Service<
  ThreadSupervisor,
  {
    readonly holderId: string
    // Runtime section 2: delivers a message from the human side and resolves once the run that takes it has settled.
    readonly send: (
      threadId: string,
      content: string,
      options?: SendOptions,
    ) => Effect.Effect<Delivery, AdmissionError | InvalidOption | SetupError, Registry | Stores>
    // Opens the thread's tree for this process. Settings are those of the execution the control serves.
    readonly control: (threadId: string, settings?: ExecutionOptions) => ThreadControl
    // Asks the execution that this process runs for the thread to stop at its next boundary, for the human side.
    readonly stop: (threadId: string) => Effect.Effect<boolean>
    // Interrupts that execution. The run settles idle, and the thread stays open.
    readonly abort: (threadId: string, exiting?: boolean) => Effect.Effect<Execution["settlement"] | undefined>
    // The outcome of the execution that this process runs for the thread, once it settles.
    readonly settled: (threadId: string) => Effect.Effect<RunOutcome | undefined, SqlError | ThreadNotFound>
    readonly status: (threadId: string) => Effect.Effect<ThreadStatus, ThreadNotFound | SqlError>
    // Ownership decision 5: resolves once the thread's subtree is quiet, with the number of its threads whose queued
    // work a stop left for the next command.
    readonly awaitQuiet: (threadId: string) => Effect.Effect<number, SqlError>
    // Ctrl-C applied to every live execution: the first asks each to stop, and the second aborts each.
    readonly stopAll: Effect.Effect<boolean>
    readonly abortAll: (exiting: boolean) => Effect.Effect<boolean>
  }
>()("spindle/ThreadSupervisor") {}

const orFalse = <E, R>(claim: Effect.Effect<boolean, E, R>) => Effect.orElseSucceed(claim, () => false)

const isCount = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0

// A caller of the runtime's API passes these numbers as plain values, so NaN, Infinity, or a fraction can arrive.
const checkOptions = (options: ExecutionOptions) => {
  if (options.retries !== undefined && !isCount(options.retries))
    return new InvalidOption({ message: `retries must be a whole number of 0 or more, got ${options.retries}` })
  if (options.turnCap !== undefined && !(isCount(options.turnCap) && options.turnCap > 0))
    return new InvalidOption({ message: `turnCap must be a whole number above 0, got ${options.turnCap}` })
  if (options.stepCap !== undefined && !(isCount(options.stepCap) && options.stepCap > 0))
    return new InvalidOption({ message: `stepCap must be a whole number above 0, got ${options.stepCap}` })
  return undefined
}

const sendOnly = ["interruptedWhileQueued", "onAdmitted", "onWaiting"] as const

// Admission and startup spread the options, so attachments leaves them first. Object rest syntax would not do, because
// V8 reads an excluded getter too. Send reads its own options by name, so one on a prototype still counts. A callback
// keeps the caller's options as its this.
const withoutAttachments = (options: SendOptions) => {
  const attachments: unknown = options.attachments
  const rest: Record<string, unknown> = {}
  const keep = (key: string) => {
    const value: unknown = Reflect.get(options, key)
    rest[key] = typeof value === "function" ? value.bind(options) : value
  }
  for (const key of Object.keys(options)) if (key !== "attachments") keep(key)
  for (const key of sendOnly) if (!Object.hasOwn(rest, key) && key in options) keep(key)
  return { attachments, options: rest as Omit<SendOptions, "attachments"> }
}

// The caller's attachments are read once, each entry into a snapshot of its reference fields, and only the snapshots
// are checked and stored. The human's message is stored as written, so nothing is redacted.
const humanMessage = (role: QueueMessageInput["role"], content: string, attachments: unknown) => {
  if (attachments === undefined) return Effect.succeed<QueueMessageInput>({ role, content })
  const refs = Array.isArray(attachments)
    ? Array.from({ length: attachments.length }, (_, index) => projectAttachment(attachments[index], (text) => text))
    : undefined
  return refs !== undefined && everyIndex(refs, Predicate.isNotUndefined)
    ? Effect.succeed<QueueMessageInput>({ role, content, ...(refs.length > 0 && { attachments: refs }) })
    : Effect.fail(new InvalidOption({ message: "attachments must be an array of file references" }))
}

type SenderState = Effect.Success<ReturnType<RunStore["Service"]["senderState"]>>

function waitingForRun({ status, disposition, settlement }: SenderState) {
  return (
    status.state === "running" &&
    !settlement?.finished &&
    !(disposition === "pending" && settlement?.tookEntry === false)
  )
}

function senderMayResume(settlement: { tookEntry: boolean; status: ThreadStatus }) {
  return (
    settlement.tookEntry &&
    settlement.status.reason !== "aborted_by_user" &&
    settlement.status.reason !== "execution_lost"
  )
}

interface TreeDeps {
  readonly runStore: RunStore["Service"]
  readonly live: ReadonlyMap<string, Execution>
  readonly isClosing: () => boolean
  readonly claimStart: (
    threadId: string,
    settings: ExecutionOptions,
  ) => Effect.Effect<unknown, never, Registry | Stores>
  // The services the control poll starts a run with. A supervisor built without a registry cannot take over a tree.
  readonly ambient: Option.Option<Context.Context<Registry | Stores>>
}

const settledQuietly = (run: Execution) => Effect.exit(run.settlement.await)

// Ownership decisions 5 to 7 across the trees this process opened: the durable wake, the takeover of an opened tree's
// obligations, the command's quiet wait, and Ctrl-C applied to every live execution.
const treeMethods = ({ runStore, live, isClosing, claimStart, ambient }: TreeDeps) => {
  // Ownership decision 5: set by the first Ctrl-C and cleared only by a human's new send. Every claim for a start
  // obligation reads it under the write lock (startClaim), so a stop that arrives before the claim commits keeps the
  // obligation for the next command. The read in wake only skips a claim that would be withdrawn.
  let startsStopped = false
  // The threads this process opened, each with the settings a takeover in its tree starts runs with.
  const opened = new Map<string, ExecutionOptions>()
  const wake = (threadId: string, settings: ExecutionOptions) =>
    Effect.suspend(() => (isClosing() || startsStopped ? Effect.void : Effect.asVoid(claimStart(threadId, settings))))
  const running = () => [...live.values()].find((run) => !run.ended)
  return {
    wake,
    startsStopped: () => startsStopped,
    // A human's new send starts the tree's work again after a Ctrl-C stopped it.
    open: (threadId: string, settings: ExecutionOptions, sending = false) => {
      if (sending) startsStopped = false
      // A human send carries the conversation's current observer and options, so the tree takes them over.
      if (sending || !opened.has(threadId)) opened.set(threadId, settings)
    },
    // Every poll, after recoverLost, claims each obligation of every opened tree that no live run holds, so work whose
    // holder died after an earlier poll still starts.
    takeover: Effect.gen(function* () {
      if (Option.isNone(ambient)) return
      for (const [threadId, settings] of [...opened])
        for (const id of yield* runStore.treeObligations(threadId))
          yield* Effect.provideContext(wake(id, settings), ambient.value)
    }),
    awaitQuiet: (threadId: string) =>
      Effect.gen(function* () {
        while (true) {
          const local = running()
          if (local) {
            yield* settledQuietly(local)
            continue
          }
          const busy = yield* runStore.subtreeBusy(threadId)
          if (busy.running === 0 && (startsStopped || busy.waiting === 0) && running() === undefined)
            return busy.waiting
          yield* Effect.sleep(CONTROL_POLL)
        }
      }),
    stopAll: Effect.sync(() => {
      startsStopped = true
      let accepted = false
      for (const run of live.values()) if (run.requestStop()) accepted = true
      return accepted
    }),
    abortAll: (exiting: boolean) =>
      Effect.sync(() => {
        startsStopped = true
        const runs = [...live.values()].filter((run) => !run.ended)
        for (const run of runs) run.cancel(exiting ? "exit" : "hold")
        return runs.length > 0
      }),
  }
}

export const layer = (defaults: ExecutionOptions = {}) =>
  Layer.effect(
    ThreadSupervisor,
    Effect.gen(function* () {
      const runStore = yield* RunStore
      const threadStore = yield* ThreadStore
      let closing = false
      const holder = { id: crypto.randomUUID(), pid: processId }
      yield* runStore.acquireHolder(holder)
      const scope = yield* Scope.fork(yield* Effect.scope, "sequential")
      // The threads that this process runs, and the flows it holds or is about to hold. A claim of this holder whose
      // flow is in neither has no execution behind it.
      const live = new Map<string, Execution>()
      const flows = new Set<string>()
      const senders = new Map<number, Execution | undefined>()
      const stores = yield* Effect.context<Stores>()
      const tree = treeMethods({
        runStore,
        live,
        ambient: Option.map(yield* Effect.serviceOption(Registry), (registry) =>
          Context.add(stores, Registry, registry),
        ),
        isClosing: () => closing,
        claimStart: (threadId, settings) =>
          Effect.flatMap(childOutput(threadId, settings), (labelled) =>
            claimWith(threadId, (flowId) => orFalse(runStore.claimStart(threadId, startClaim(flowId))), labelled, true),
          ),
      })
      // A claim for a start obligation: a takeover, a settlement's re-claim, a restart, or a wake entry's admission.
      const startClaim = (flowId: string): Claim => ({ holder: holder.id, flowId, withdrawn: tree.startsStopped })

      const statusOf = (threadId: string) =>
        Effect.andThen(
          runStore.recoverLost(threadId),
          Effect.map(threadStore.getThread(threadId), (thread) => thread.status),
        )

      // Reserve before the transaction. A poll can see the committed claim before attach publishes it.
      const reserve = <A, E>(take: (flowId: string) => Effect.Effect<A, E>) =>
        Effect.gen(function* () {
          const flowId = crypto.randomUUID()
          flows.add(flowId)
          const value = yield* take(flowId).pipe(Effect.onError(() => Effect.sync(() => flows.delete(flowId))))
          return { flowId, value }
        })

      const attach = (
        threadId: string,
        flowId: string,
        options: ExecutionOptions,
        prepare: (
          threadId: string,
          run: Execution,
          control: ThreadControl,
          options: ExecutionOptions,
        ) => Effect.Effect<ExecutionWork>,
        watermark?: number,
        start = false,
        chain?: Chain,
      ): Effect.Effect<Execution, never, Registry | Stores> =>
        Effect.gen(function* () {
          const run = new Execution(
            flowId,
            (seq, takingRun) => {
              if (senders.has(seq)) senders.set(seq, takingRun)
            },
            watermark,
            start,
          )
          const prior = live.get(threadId)
          if (prior && !prior.ended) prior.cancel("displace")
          live.set(threadId, run)
          const settings = { ...defaults, ...options }
          const resume = Effect.suspend(() =>
            closing
              ? Effect.undefined
              : claimWith(
                  threadId,
                  (nextId) =>
                    runStore
                      .claim(threadId, startClaim(nextId), watermark === undefined ? undefined : { watermark })
                      .pipe(Effect.orElseSucceed(() => false)),
                  options,
                ),
          )
          yield* run.start(
            threadId,
            scope,
            withInitialization(prepare, chain)(threadId, run, threadControl(threadId, settings), settings),
            resume,
            () => {
              flows.delete(flowId)
              if (live.get(threadId) === run) live.delete(threadId)
            },
            settings.onHold,
            tree.wake(threadId, options),
          )
          return run
        })

      const claimWith = <E>(
        threadId: string,
        take: (flowId: string) => Effect.Effect<boolean, E>,
        options: ExecutionOptions,
        start = false,
      ): Effect.Effect<Execution | undefined, E, Registry | Stores> =>
        Effect.gen(function* () {
          const { flowId, value: claimed } = yield* reserve(take)
          if (claimed) return yield* attach(threadId, flowId, options, prepareSteps, undefined, start)
          flows.delete(flowId)
        }).pipe(Effect.uninterruptible)

      // Runtime sections 2 and 9: the entry is durable when admission returns. An idle thread starts an execution in
      // this process, and an active one takes the entry before its next model call. Design note rule C9: the policy of
      // the entry's kind applies here, below every method that admits, with the source's live set.
      const admit = (
        threadId: string,
        admission: Admission,
        secrets: ReadonlySet<string>,
        options: SendOptions,
        origin: WriteOrigin,
        waitForDelivery = false,
        wake = false,
      ) =>
        Effect.gen(function* () {
          const { entry, files } = yield* admissionPolicy(admission, secrets)
          const invalid = checkOptions({ ...defaults, ...options })
          if (invalid) return yield* invalid
          if (originFlow(origin) === null) yield* runStore.recoverLost(threadId)
          let seq = 0
          // A wake entry is a start obligation, so its immediate claim is a start claim.
          const claim = (flowId: string) => (wake ? startClaim(flowId) : { holder: holder.id, flowId })
          const started = yield* claimWith(
            threadId,
            (flowId) =>
              Effect.map(
                runStore.admit(threadId, entry, claim(flowId), origin, waitForDelivery, files, wake),
                (admitted) => {
                  seq = admitted.queued.seq
                  options.onAdmitted?.(seq)
                  if (waitForDelivery) senders.set(seq, undefined)
                  return admitted.claimed
                },
              ),
            // A human's send prints the addressed thread as itself, and every other admission names a child's output.
            waitForDelivery ? options : yield* childOutput(threadId, options),
          )
          return { seq, started }
        })

      // Runtime section 10: the thread is marked and its run settled in one transaction. The execution that ran it
      // here is interrupted, and one in another process stops at its next write or its next control poll.
      const terminate = (threadId: string, origin: WriteOrigin) =>
        Effect.gen(function* () {
          const time = yield* runStore.terminate(threadId, origin)
          const local = live.get(threadId)
          if (local) yield* Effect.exit(local.cancel("displace").await)
          return time
        })

      const control = (threadId: string, settings: ExecutionOptions = {}): ThreadControl => {
        tree.open(threadId, settings)
        return threadControl(threadId, settings)
      }
      const threadControl = (threadId: string, settings: ExecutionOptions): ThreadControl => ({
        // A thread reached from an opened control is in an opened tree, so it adds no tree for the poll to scan.
        of: (id) => threadControl(id, settings),
        wake: tree.wake(threadId, settings),
        direct: (call, origin) =>
          Effect.gen(function* () {
            const direct = directExecution(call)
            yield* runStore.recoverLost(threadId)
            const run = yield* Effect.uninterruptible(
              Effect.gen(function* () {
                const { flowId, value: watermark } = yield* reserve((id) =>
                  runStore.claimDirect(threadId, { holder: holder.id, flowId: id }, origin),
                )
                return yield* attach(threadId, flowId, {}, direct.prepare, watermark, false, call.chain)
              }),
            )
            return yield* direct.finish(run, yield* run.settlement.await)
          }),
        runAgent: (agentName, origin) =>
          Effect.asVoid(admit(threadId, { kind: "agent", agentName }, new Set(), settings, origin)),
        queueMessage: (input, secrets, origin, wake = false, subagentId) =>
          Effect.asVoid(
            admit(
              threadId,
              { kind: "message", author: "code", input, ...(subagentId && { subagentId }) },
              secrets.values,
              settings,
              origin,
              false,
              wake,
            ),
          ),
        queueTool: (target, args, origin, side = null, wake = false, secrets = new Set()) =>
          Effect.asVoid(admit(threadId, { kind: "tool", target, args, side }, secrets, settings, origin, false, wake)),
        status: statusOf(threadId),
        terminate: (origin) => terminate(threadId, origin),
      })

      // Each poll also settles the runs whose holders died, settles a claim of this holder that has no execution
      // behind it, and interrupts an execution here whose run another process settled, by terminate or as lost.
      const tick = Effect.gen(function* () {
        yield* runStore.recoverLost()
        yield* tree.takeover
        yield* runStore.pruneHolders()
        const running = [...live]
        const owned = yield* runStore.owned(holder.id)
        for (const [threadId, flowId] of owned)
          if (!flows.has(flowId))
            yield* runStore.settle(
              threadId,
              { flowId },
              { state: "failed", reason: "execution_lost" },
              { continueIfQueued: false, closing: CLOSING.lost },
            )
        for (const [threadId, run] of running)
          if (!run.ended && owned.get(threadId) !== run.flowId) yield* Effect.exit(run.cancel("displace").await)
      })

      yield* Effect.addFinalizer(() => {
        closing = true
        const settlements = [...live.values()].map((run) => run.cancel("displace").await)
        return Effect.forEach(settlements, Effect.exit, { concurrency: 1, discard: true })
      })
      yield* Effect.forkScoped(Effect.forever(Effect.andThen(Effect.sleep(CONTROL_POLL), Effect.ignoreCause(tick))))

      const notifyWaiting = Effect.fnUntraced(function* (
        threadId: string,
        local: Execution | undefined,
        options: SendOptions,
      ) {
        if (!options.onWaiting) return
        if (local) {
          const operation = local.waitingOn
          yield* options.onWaiting({ kind: "local", pid: holder.pid, ...(operation && { operation }) })
        } else {
          const remote = yield* runStore.holderOf(threadId)
          if (remote) yield* options.onWaiting({ kind: "remote", pid: remote.pid })
        }
      })

      const deliveryResult = Effect.fnUntraced(function* (
        threadId: string,
        snapshot: SenderState,
        reportingRun: Execution | undefined,
      ) {
        const { disposition, settlement, status, terminated } = snapshot
        const outcome =
          reportingRun && reportingRun.flowId === settlement?.flowId ? yield* reportingRun.settlement.await : undefined
        const result = { status: settlement?.status ?? status, ...(outcome && { outcome }) }
        if (disposition === undefined) return result
        if (disposition === "failed_delivery") return { ...result, failedDelivery: true as const, stillQueued: false }
        if (terminated !== null) return yield* new ThreadTerminated({ threadId, terminated })
        if (settlement && !senderMayResume(settlement)) return { ...result, stillQueued: true }
      })

      const waitForDelivery = (
        threadId: string,
        admitted: { seq: number; started: Execution | undefined },
        options: SendOptions,
      ) =>
        Effect.gen(function* () {
          let started = admitted.started
          let waited: Execution | undefined
          let notified = false
          while (true) {
            const local = started ?? senders.get(admitted.seq)
            if (local) yield* local.settlement.await
            yield* runStore.recoverLost(threadId)
            const snapshot = yield* runStore.senderState(threadId, admitted.seq)
            // No progress ends this send while its entry is still pending, even if cleanup launched a successor.
            // After progress a sender can wait on a running successor without reclaiming the thread itself.
            if (waitingForRun(snapshot)) {
              started = undefined
              const running = live.get(threadId)
              const active = senders.get(admitted.seq) ?? (running?.flowId === snapshot.flowId ? running : undefined)
              if (!notified) {
                yield* notifyWaiting(threadId, active, options)
                notified = true
                if (!active) continue
              }
              waited = active
              if (active) yield* active.settlement.await
              else yield* Effect.sleep("50 millis")
              continue
            }

            const result = yield* deliveryResult(threadId, snapshot, senders.get(admitted.seq) ?? local ?? waited)
            if (result) return result

            started = yield* claimWith(
              threadId,
              (flowId) =>
                runStore.claim(
                  threadId,
                  { holder: holder.id, flowId },
                  { seq: admitted.seq, flowId: snapshot.settlement?.flowId ?? null },
                ),
              options,
            )
          }
        }).pipe(
          Effect.onInterrupt(() =>
            Effect.gen(function* () {
              if (options.interruptedWhileQueued && (yield* runStore.isQueued(threadId, admitted.seq)))
                yield* options.interruptedWhileQueued
            }),
          ),
        )

      return ThreadSupervisor.of({
        holderId: holder.id,
        send: (threadId, content, sendOptions = {}) =>
          Effect.gen(function* () {
            const { attachments, options } = withoutAttachments(sendOptions)
            tree.open(threadId, options, true)
            const thread = yield* threadStore.getThread(threadId)
            const agent = yield* loadAgent(thread.agentId, true)
            const message = yield* humanMessage(roleOf(senderSide(agent)), content, attachments)
            return yield* Effect.acquireUseRelease(
              admit(threadId, { kind: "message", author: "human", message }, new Set(), options, external, true),
              (admitted) => waitForDelivery(threadId, admitted, options),
              (admitted) => {
                senders.delete(admitted.seq)
                return Effect.asVoid(runStore.releaseSender(admitted.seq, holder.id))
              },
            )
          }),
        control,
        stop: (threadId) => Effect.sync(() => live.get(threadId)?.requestStop() ?? false),
        abort: (threadId, exiting) => Effect.sync(() => live.get(threadId)?.cancel(exiting ? "exit" : "hold")),
        settled: (threadId) => Effect.suspend(() => live.get(threadId)?.settlement.await ?? Effect.undefined),
        status: statusOf,
        awaitQuiet: tree.awaitQuiet,
        stopAll: tree.stopAll,
        abortAll: tree.abortAll,
      })
    }),
  )
