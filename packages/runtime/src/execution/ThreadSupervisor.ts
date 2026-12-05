import type { AttachmentRef, QueueMessageInput, ThreadStatus } from "@standardagents/spec"
import { Console, Context, Data, Effect, Layer, Logger, Option, Predicate, Scope, Semaphore } from "effect"
import type { SqlError } from "effect/sql/SqlError"
import { processId } from "#platform"
import { announceTerminated, CONTROL_POLL, onChainAbort, pendingOn } from "#runtime/execution/abort-link.ts"
import { type Admission, admissionPolicy } from "#runtime/execution/admission.ts"
import type { Authority } from "#runtime/execution/authority.ts"
import { awaitedStart, localWaits, wakeWaits } from "#runtime/execution/blocking.ts"
import { callOrigin, originOf, ownCall } from "#runtime/execution/call-context.ts"
import { outputLabel, withInitialization } from "#runtime/execution/child-start.ts"
import { writerOf } from "#runtime/execution/crossing-files.ts"
import { directExecution } from "#runtime/execution/direct.ts"
import { Execution, type ExecutionWork } from "#runtime/execution/Execution.ts"
import { LinkedSecrets } from "#runtime/execution/env.ts"
import { redactor } from "#runtime/execution/redact.ts"
import {
  crossedLabel,
  crossingCall,
  relayedInject,
  relayedInvoke,
  relayedUpdate,
} from "#runtime/execution/relayed-code.ts"
import { CLOSING } from "#runtime/execution/run-status.ts"
import { type ExecutionOptions, prepareSteps, type RunOutcome } from "#runtime/execution/step.ts"
import type { AdmissionError, RelayedControl, ThreadControl } from "#runtime/execution/thread-state.ts"
import { projectAttachment, QueueRefused } from "#runtime/execution/tools.ts"
import { loadAgent, roleOf, type SetupError, senderSide } from "#runtime/execution/turn.ts"
import { Registry } from "#runtime/registry/Registry.ts"
import { unyielding } from "#runtime/store/database.ts"
import {
  type Claim,
  external,
  originFlow,
  type ThreadNotFound,
  ThreadTerminated,
  type WriteOrigin,
} from "#runtime/store/model.ts"
import { type Admitted, RunStore } from "#runtime/store/RunStore.ts"
import type { Stores } from "#runtime/store/sqlite.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { describeCause, everyIndex } from "#runtime/untrusted.ts"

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
  // Review R10: read in the admission's transaction. False refuses the send with QueueRefused and admits nothing.
  readonly admitIf?: Effect.Effect<boolean, SqlError>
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
    // Opens the thread's tree for this process. A run it starts reports with its tree's settings (design note rule C2).
    readonly control: (threadId: string) => ThreadControl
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

const orFalse = <A, E, R>(claim: Effect.Effect<A, E, R>) => Effect.orElseSucceed(claim, () => false as const)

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

const sendOnly = ["interruptedWhileQueued", "onAdmitted", "onWaiting", "admitIf"] as const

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
  // Review finding 5: every flow this process holds or reserved, with its execution until that run has published, so
  // a run whose thread already has a successor still counts until it has woken its parent.
  readonly flows: ReadonlyMap<string, Execution | undefined>
  // Review R11: held by the whole control poll and by the quiet check, so no check falls inside a poll.
  readonly poll: Semaphore.Semaphore
  readonly isClosing: () => boolean
  readonly claimStart: (threadId: string) => Effect.Effect<unknown, never, Registry | Stores>
  // The services the control poll starts a run with. A supervisor built without a registry cannot take over a tree.
  readonly ambient: Option.Option<Context.Context<Registry | Stores>>
  readonly defaults: ExecutionOptions
}

const settledQuietly = (run: Execution) => Effect.exit(run.settlement.await)

// Ownership decision 5: resolves once no execution of this process is live and the subtree is idle in the store. Review
// N2: an execution counts until its settlement completes, after it claimed any parent its close woke.
const quietWait =
  (
    runStore: RunStore["Service"],
    running: () => Execution | undefined,
    stopped: () => boolean,
    poll: Semaphore.Semaphore,
  ) =>
  (threadId: string) =>
    Effect.gen(function* () {
      const quiet = poll.withPermits(1)(
        Effect.map(runStore.subtreeBusy(threadId), (busy) =>
          busy.running === 0 && (stopped() || busy.waiting === 0) && running() === undefined ? busy.waiting : undefined,
        ),
      )
      while (true) {
        const local = running()
        if (local) {
          yield* settledQuietly(local)
          continue
        }
        const waiting = yield* quiet
        if (waiting !== undefined) return waiting
        yield* Effect.sleep(CONTROL_POLL)
      }
    })

// What a claim adds to its run: a direct run's watermark, a start obligation, and, for a direct run at rest, the call's
// secret set, which the execution redacts with (design note rule C6).
interface Attachment {
  readonly watermark?: number | undefined
  readonly start?: boolean
  readonly secrets?: Set<string>
}

// Ownership decisions 5 to 7 across the trees this process opened: the durable wake, the takeover of an opened tree's
// obligations, the command's quiet wait, and Ctrl-C applied to every live execution.
// Design note rule C2: the settings a run reports with are a fact of its tree, keyed by the tree's root. A tree with no
// entry reports with the supervisor's defaults. A thread's root never changes, so it is read once.
const treeSettings = (runStore: RunStore["Service"], defaults: ExecutionOptions) => {
  const trees = new Map<string, { readonly settings: ExecutionOptions; readonly seq: number }>()
  const roots = new Map<string, string>()
  const rootOf = (threadId: string) =>
    Effect.suspend(() => {
      const known = roots.get(threadId)
      if (known !== undefined) return Effect.succeed(known)
      return Effect.tap(runStore.rootOf(threadId), (root) => Effect.sync(() => roots.set(threadId, root)))
    })
  return {
    rootOf,
    // Rule C3 and review finding 7: an entry is keyed by the queue sequence of the send that installed it, so an older
    // commit never replaces a newer one.
    install: (root: string, settings: ExecutionOptions, seq: number) => {
      if ((trees.get(root)?.seq ?? 0) < seq) trees.set(root, { settings, seq })
    },
    // Review finding 7: reads the root and the run's label, which need the store, and returns the selection that a
    // claim makes as it commits, so it reads the entry as it is then, labelled for the run's own thread.
    selector: (threadId: string) =>
      Effect.gen(function* () {
        const root = yield* Effect.orElseSucceed(rootOf(threadId), () => threadId)
        const label = yield* outputLabel(threadId)
        return () => label({ ...defaults, ...trees.get(root)?.settings })
      }),
  }
}

// Rule C2 and review finding 7: a claim selects its settings as its transaction commits, with no yield between them, so
// the entry it reads is the one an install that committed before it left.
const selectAtCommit =
  <A, E>(take: (flowId: string) => Effect.Effect<A, E>, select: () => ExecutionOptions) =>
  (flowId: string) =>
    unyielding(Effect.map(take(flowId), (value) => ({ value, settings: select() })))

// Review finding 9 and its recheck: a run reports its warnings through the loggers of the settings its claim selected,
// to the console those loggers write to.
const withLoggers =
  (settings: ExecutionOptions) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) => {
    const logged = settings.loggers ? Effect.provideService(effect, Logger.CurrentLoggers, settings.loggers) : effect
    return settings.console ? Effect.provideService(logged, Console.Console, settings.console) : logged
  }

// The loggers of the command that runs this, and the console they write to.
const commandLogging = Effect.gen(function* () {
  return { loggers: yield* Effect.service(Logger.CurrentLoggers), console: yield* Effect.service(Console.Console) }
})

const treeMethods = ({ runStore, flows, poll, isClosing, claimStart, ambient, defaults }: TreeDeps) => {
  const runs = () => [...flows.values()].filter((run) => run !== undefined)
  // Ownership decision 5: set by the first Ctrl-C and cleared only by a human's new send. Every claim for a start
  // obligation reads it under the write lock (startClaim), so a stop that arrives before the claim commits keeps the
  // obligation for the next command. The read in wake only skips a claim that would be withdrawn.
  let startsStopped = false
  // Recheck blocker 2: after the first Ctrl-C, a child that a live local blocking wait observes may still start, because
  // the waiting call is part of the operation the stop lets finish. After the second, nothing starts.
  let startsAborted = false
  const withheld = (threadId: string) => startsStopped && (startsAborted || !localWaits().has(threadId))
  // Fix round 3, item 2: the claim starts it only while one of those waits has no answer, read under the write lock.
  const withdrawn = (threadId: string) =>
    !startsStopped || withheld(threadId)
      ? Effect.succeed(startsStopped)
      : Effect.map(awaitedStart(threadId), (awaited) => !awaited)
  // The threads this process opened, whose trees the control poll scans.
  const opened = new Set<string>()
  const settings = treeSettings(runStore, defaults)
  const wake = (threadId: string) =>
    Effect.suspend(() => (isClosing() || withheld(threadId) ? Effect.void : Effect.asVoid(claimStart(threadId))))
  const running = () => runs().find((run) => !run.settlement.isDone())
  return {
    wake,
    rootOf: settings.rootOf,
    selector: settings.selector,
    withdrawn,
    open: (threadId: string) => opened.add(threadId),
    // Rule C3: an admitted human send installs its settings as its tree's entry at its commit, and starts the tree's
    // work again after a Ctrl-C stopped it.
    install: (root: string, entry: ExecutionOptions, seq: number) => {
      settings.install(root, entry, seq)
      startsStopped = false
      startsAborted = false
    },
    // Every poll, after recoverLost, claims each obligation of every opened tree that no live run holds, so work whose
    // holder died after an earlier poll still starts.
    takeover: Effect.gen(function* () {
      if (Option.isNone(ambient)) return
      for (const threadId of [...opened])
        for (const id of yield* runStore.treeObligations(threadId))
          yield* Effect.provideContext(wake(id), ambient.value)
    }),
    awaitQuiet: quietWait(runStore, running, () => startsStopped, poll),
    stopAll: Effect.sync(() => {
      startsStopped = true
      let accepted = false
      for (const run of runs()) if (run.requestStop()) accepted = true
      return accepted
    }),
    abortAll: (exiting: boolean) =>
      Effect.sync(() => {
        startsStopped = true
        startsAborted = true
        const active = runs().filter((run) => !run.ended)
        for (const run of active) run.cancel(exiting ? "exit" : "hold")
        return active.length > 0
      }),
  }
}

// Review finding 3: a command's recovery wakes each parent that its fixed-text delivery enqueued for, after the commit,
// so no command waits for quiet between that delivery and its parent's claim. A status read wakes nothing.
// Fix round 2: it returns those wakes, so a send runs them after its admission, which may clear an earlier stop.
const recoverWaking =
  (runStore: RunStore["Service"], wake: (threadId: string) => Effect.Effect<void, never, Registry | Stores>) =>
  (threadId: string) =>
    Effect.suspend(() => {
      const parents: Array<string> = []
      return runStore
        .recoverLost(threadId, (parentId) => parents.push(parentId))
        .pipe(Effect.as(Effect.suspend(() => Effect.forEach(parents, wake, { concurrency: 1, discard: true }))))
    })

// Each poll settles this holder's claims with no execution behind them before its takeover (review R11), settles runs
// whose holders died, and interrupts a run here that another process settled. The quiet check shares its permit.
const controlPoll = (deps: {
  readonly runStore: RunStore["Service"]
  readonly live: ReadonlyMap<string, Execution>
  readonly flows: ReadonlyMap<string, Execution | undefined>
  readonly holderId: string
  readonly takeover: ReturnType<typeof treeMethods>["takeover"]
  readonly poll: Semaphore.Semaphore
}) =>
  Effect.gen(function* () {
    const { runStore, flows } = deps
    const running = [...deps.live]
    const owned = yield* runStore.owned(deps.holderId)
    for (const [threadId, flowId] of owned)
      if (!flows.has(flowId))
        yield* runStore.settle(
          threadId,
          { flowId },
          { state: "failed", reason: "execution_lost" },
          { continueIfQueued: false, closing: CLOSING.lost },
        )
    yield* runStore.recoverLost()
    yield* deps.takeover
    yield* runStore.pruneHolders()
    for (const [threadId, run] of running)
      if (!run.ended && owned.get(threadId) !== run.flowId) yield* Effect.exit(run.cancel("displace").await)
    // Rule 34: each tick wakes the observers after its poll, so they read what it and other processes committed.
  }).pipe(deps.poll.withPermits(1), Effect.ensuring(Effect.sync(wakeWaits)))

// Ownership decision 2 and review R8: after a local run's settlement commits, it cancels each child run that served only
// its deleted waits, while that run still holds its flow. Rule 34: it wakes the observers, upward entry or not (R5).
const afterSettlement = (live: ReadonlyMap<string, Execution>, run: Execution) => {
  for (const served of run.served) {
    const local = live.get(served.threadId)
    if (local?.flowId === served.flowId) local.cancel("hold")
  }
  wakeWaits()
}

// Runtime section 10 and ownership decision 3: the subtree is marked and its runs settled in one transaction. The
// executions that ran them here are interrupted after the commit, all before any is awaited, and one in another process
// stops at its next write or its next control poll.
const terminateTree =
  (runStore: RunStore["Service"], live: ReadonlyMap<string, Execution>) => (threadId: string, origin: WriteOrigin) =>
    Effect.gen(function* () {
      const settled = new Set([threadId])
      const ended = new Map<string, number>()
      const time = yield* runStore.terminate(
        threadId,
        origin,
        (id) => settled.add(id),
        (id, at) => ended.set(id, at),
      )
      // Fix round 1, S2: after the commit, a target hook that a termination governs ends at once, in this database (T1).
      for (const [id, at] of ended) announceTerminated(runStore, id, at)
      const cancelled = [...settled].flatMap((id) => live.get(id)?.cancel("displace") ?? [])
      wakeWaits()
      for (const settlement of cancelled) yield* Effect.exit(settlement.await)
      return time
    })

// Review finding 9: a relayed handle's control. The target, the fence, and the secret set all come from the authority,
// bound once, and an admission wakes the target.
const relayedControl = (
  authority: Authority,
  admit: (
    threadId: string,
    admission: Admission,
    secrets: ReadonlySet<string>,
    origin: WriteOrigin,
    send: undefined,
    wake: boolean,
  ) => Effect.Effect<unknown, AdmissionError | InvalidOption, Registry | Stores>,
  terminate: (threadId: string, origin: WriteOrigin) => ReturnType<ThreadControl["terminate"]>,
  statusOf: (threadId: string) => ThreadControl["status"],
  // The target's own control, whose direct run a relayed invokeTool claims and whose hooks a message write runs.
  control: ThreadControl,
): RelayedControl => {
  const target = authority.target.id
  const origin = originOf(authority)
  const admitted = (admission: Admission) =>
    ownCall(authority, Effect.asVoid(admit(target, admission, authority.secrets, origin, undefined, true)))
  return {
    // Rule 50: every message through a relayed handle crosses, so its attachments come from the writer's tree.
    queueMessage: (input, provenance, identifiers) =>
      admitted({
        kind: "message",
        author: "code",
        input,
        provenance,
        crossing: { ...writerOf(authority), identifiers },
      }),
    queueTool: (tool, args, toolName) => admitted({ kind: "tool", target: tool, args, side: null, toolName }),
    runAgent: (agentName) => admitted({ kind: "agent", agentName }),
    injectMessage: (input) => relayedInject(authority, control, input),
    updateMessage: (id, updates) => relayedUpdate(authority, control, id, updates),
    // Rule C24: the direct run claims the target with the authority's origin and takes the authority whole.
    invokeTool: (name, input, run) =>
      relayedInvoke(
        authority,
        (call, tool, args) => control.direct(crossingCall(call, tool, args), callOrigin(call)),
        name,
        input,
        run,
      ),
    terminate: terminate(target, origin),
    status: statusOf(target),
  }
}

// Review R10: the admission's transaction runs a send's check before its policy, so a refused send commits nothing.
const guarded =
  <E>(policy: (full?: ReadonlySet<string>) => Effect.Effect<Admitted, E>, check: SendOptions["admitIf"]) =>
  (full?: ReadonlySet<string>): Effect.Effect<Admitted, E | SqlError | QueueRefused> =>
    Effect.gen(function* () {
      if (check !== undefined && !(yield* check))
        return yield* new QueueRefused({ message: "The thread moved on, so Spindle did not send the message." })
      return yield* policy(full)
    })

// Rule C3: a send's onAdmitted runs after its run is attached. A throw is logged and changes nothing, because the entry
// and the claim are durable and the run is attached. Review finding 9: the text is redacted with the send's printing set.
const admitted = (send: SendOptions, seq: number, printing: ReadonlySet<string> = new Set()) =>
  Effect.suspend(() => {
    try {
      send.onAdmitted?.(seq)
      return Effect.void
    } catch (cause) {
      return Effect.logWarning(`A send's onAdmitted threw: ${redactor(printing)(describeCause(cause))}`)
    }
  })

// What a send reports once its entry's run settled, or undefined when the sender should claim the thread again.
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
      const flows = new Map<string, Execution | undefined>()
      const senders = new Map<number, Execution | undefined>()
      const stores = yield* Effect.context<Stores>()
      const poll = yield* Semaphore.make(1)
      const tree = treeMethods({
        runStore,
        flows,
        poll,
        ambient: Option.map(yield* Effect.serviceOption(Registry), (registry) =>
          Context.add(stores, Registry, registry),
        ),
        isClosing: () => closing,
        defaults,
        claimStart: (threadId) =>
          claimWith(threadId, (flowId) => orFalse(runStore.claimStart(threadId, startClaim(flowId)))),
      })
      // A claim for a start obligation: a takeover, a settlement's re-claim, a restart, or a wake entry's admission.
      const startClaim = (flowId: string): Claim => ({
        holder: holder.id,
        flowId,
        withdrawn: (threadId) => Effect.provideContext(tree.withdrawn(threadId), stores),
      })
      const recover = recoverWaking(runStore, tree.wake)

      const statusOf = (threadId: string) =>
        Effect.andThen(
          runStore.recoverLost(threadId),
          Effect.map(threadStore.getThread(threadId), (thread) => thread.status),
        )

      // Reserve before the transaction. A poll can see the committed claim before attach publishes it.
      const reserve = <A, E>(take: (flowId: string) => Effect.Effect<A, E>) =>
        Effect.gen(function* () {
          const flowId = crypto.randomUUID()
          flows.set(flowId, undefined)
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
        { watermark, start = false, secrets }: Attachment = {},
      ): Effect.Effect<Execution, never, Registry | Stores> =>
        Effect.gen(function* () {
          const settings = { ...defaults, ...options }
          const run = new Execution(
            flowId,
            (seq, takingRun) => {
              if (senders.has(seq)) senders.set(seq, takingRun)
            },
            watermark,
            start,
            secrets && settings.secrets && secrets !== settings.secrets
              ? new LinkedSecrets(secrets, settings.secrets)
              : (secrets ?? settings.secrets ?? new Set()),
          )
          const prior = live.get(threadId)
          if (prior && !prior.ended) prior.cancel("displace")
          live.set(threadId, run)
          flows.set(flowId, run)
          const wakeDelivered = Effect.suspend(() => (run.delivered ? tree.wake(run.delivered) : Effect.void))
          const resume = Effect.suspend(() =>
            closing
              ? Effect.undefined
              : claimWith(threadId, (nextId) =>
                  runStore
                    .claim(threadId, startClaim(nextId), watermark === undefined ? undefined : { watermark })
                    .pipe(orFalse),
                ),
          ).pipe(Effect.tap(() => wakeDelivered))
          yield* run
            .start(
              threadId,
              scope,
              withInitialization(prepare)(threadId, run, threadControl(threadId), settings),
              resume,
              () => {
                flows.delete(flowId)
                if (live.get(threadId) === run) live.delete(threadId)
                afterSettlement(live, run)
              },
              settings.onHold,
              Effect.andThen(tree.wake(threadId), wakeDelivered),
            )
            .pipe(withLoggers(settings))
          return run
        })

      // A claim reports with its tree's settings as they are when it claims, unless it is a send's own (rule C3).
      const claimWith = <E>(
        threadId: string,
        take: (flowId: string) => Effect.Effect<boolean | "start", E>,
        options?: ExecutionOptions,
      ): Effect.Effect<Execution | undefined, E, Registry | Stores> =>
        Effect.gen(function* () {
          const select = options ? () => options : yield* tree.selector(threadId)
          const { flowId, value } = yield* reserve(selectAtCommit(take, select))
          if (value.value)
            return yield* attach(threadId, flowId, value.settings, prepareSteps, { start: value.value === "start" })
          flows.delete(flowId)
        }).pipe(Effect.uninterruptible)

      // Runtime sections 2 and 9: the entry is durable when admission returns. An idle thread starts an execution in
      // this process, and an active one takes the entry before its next model call. Rule C9 and review finding 1: the
      // payload is read once here, and its policy runs in the queue's transaction. A send's settings install (rule C3).
      const admit = (
        threadId: string,
        admission: Admission,
        secrets: ReadonlySet<string>,
        origin: WriteOrigin,
        send?: SendOptions,
        wake = false,
      ) =>
        Effect.gen(function* () {
          const policy = guarded(yield* admissionPolicy(admission, secrets), send?.admitIf)
          const invalid = checkOptions({ ...defaults, ...send })
          if (invalid) return yield* invalid
          const wakeRecovered = originFlow(origin) === null ? yield* recover(threadId) : Effect.void
          const root = send && (yield* Effect.orElseSucceed(tree.rootOf(threadId), () => threadId))
          let seq = 0
          // A wake entry is a start obligation, so its immediate claim is a start claim.
          const claim = (flowId: string) => (wake ? startClaim(flowId) : { holder: holder.id, flowId })
          const take = (flowId: string) =>
            Effect.map(
              runStore.admit(threadId, policy, claim(flowId), origin, send !== undefined, [], wake),
              (admitted) => {
                seq = admitted.queued.seq
                // Rule C3: the install follows the commit with no yield between them, so installs keep commit order.
                if (send && root !== undefined) tree.install(root, send, seq)
                if (send) senders.set(seq, undefined)
                return admitted.claimed
              },
            )
          // A send's own claim reports with the send's settings, and prints the addressed thread as itself.
          const started = yield* claimWith(threadId, take, send).pipe(Effect.ensuring(wakeRecovered))
          if (send?.onAdmitted) yield* admitted(send, seq, send.secrets ?? defaults.secrets)
          return { seq, started }
        })

      const terminate = terminateTree(runStore, live)

      const control = (threadId: string): ThreadControl => {
        tree.open(threadId)
        return threadControl(threadId)
      }
      const threadControl = (threadId: string): ThreadControl => ({
        // A thread reached from an opened control is in an opened tree, so it adds no tree for the poll to scan.
        of: (id) => threadControl(id),
        wake: tree.wake(threadId),
        // Fix round 1, S4: a direct call that carries a chain is pending on every flow of it from the call to its
        // settlement, a call a target hook starts on its own local state included.
        direct: (call, origin) =>
          Effect.acquireUseRelease(
            Effect.sync(() =>
              pendingOn(
                call.chain ?? [],
                call.crossing ? crossedLabel(threadId) : `tool ${call.name} on thread ${threadId}`,
              ),
            ),
            () =>
              Effect.gen(function* () {
                const direct = directExecution(call)
                yield* Effect.flatten(recover(threadId))
                const run = yield* Effect.uninterruptible(
                  Effect.gen(function* () {
                    const claim = (id: string) =>
                      runStore.claimDirect(threadId, { holder: holder.id, flowId: id }, origin)
                    const { flowId, value } = yield* reserve(selectAtCommit(claim, yield* tree.selector(threadId)))
                    const { secrets } = call
                    const attachment = { watermark: value.value, ...(secrets && { secrets: secrets.values }) }
                    return yield* attach(threadId, flowId, value.settings, direct.prepare, attachment)
                  }),
                )
                // Design note rule C29: an abort of any flow of the chain aborts the run, which settles as any aborted
                // run.
                const unlink = onChainAbort(call.chain ?? [], () => run.cancel("hold"))
                const outcome = yield* Effect.ensuring(run.settlement.await, Effect.sync(unlink))
                return yield* direct.finish(run, outcome)
              }),
            (release) => Effect.sync(release),
          ),
        runAgent: (agentName, origin) =>
          Effect.asVoid(admit(threadId, { kind: "agent", agentName }, new Set(), origin)),
        queueMessage: (input, secrets, origin, wake = false, provenance) =>
          Effect.asVoid(
            admit(
              threadId,
              { kind: "message", author: "code", input, provenance },
              secrets.values,
              origin,
              undefined,
              wake,
            ),
          ),
        queueTool: (target, args, origin, side = null, wake = false, secrets = new Set()) =>
          Effect.asVoid(admit(threadId, { kind: "tool", target, args, side }, secrets, origin, undefined, wake)),
        status: statusOf(threadId),
        terminate: (origin) => terminate(threadId, origin),
        relayed: (authority) =>
          relayedControl(authority, admit, terminate, statusOf, threadControl(authority.target.id)),
      })

      const tick = controlPoll({ runStore, live, flows, holderId: holder.id, takeover: tree.takeover, poll })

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
            yield* Effect.flatten(recover(threadId))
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

            // Review finding 8: a reclaim is not the send's own claim, so it reports with its tree's current settings.
            started = yield* claimWith(threadId, (flowId) =>
              runStore.claim(
                threadId,
                { holder: holder.id, flowId },
                { seq: admitted.seq, flowId: snapshot.settlement?.flowId ?? null },
              ),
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
            // Review finding 9: the send's settings carry its command's logging, so its tree's runs report there.
            const settings = { ...(yield* commandLogging), ...options }
            tree.open(threadId)
            const thread = yield* threadStore.getThread(threadId)
            const agent = yield* loadAgent(thread.agentId, true)
            const message = yield* humanMessage(roleOf(senderSide(agent)), content, attachments)
            // Fix rules F2 and F5: the writer's live set is the send's effective set, the supervisor's defaults included,
            // so what the store takes from a file row is redacted.
            const secrets = options.secrets ?? defaults.secrets ?? new Set<string>()
            return yield* Effect.acquireUseRelease(
              admit(threadId, { kind: "message", author: "human", message }, secrets, external, settings),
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
