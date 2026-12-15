import type { AttachmentRef, QueueMessageInput, ThreadStatus } from "@standardagents/spec"
import { Clock, Context, Data, Effect, Function, Layer, Option, Predicate, Result, Scope, Semaphore } from "effect"
import type { SqlError } from "effect/sql/SqlError"
import { processId } from "#platform"
import { announceTerminated, CONTROL_POLL, onChainAbort, pendingOn } from "#runtime/execution/abort-link.ts"
import { admissionPolicy } from "#runtime/execution/admission.ts"
import type { Admission, ClientAdmission } from "#runtime/execution/admission.ts"
import type { Authority } from "#runtime/execution/authority.ts"
import { wakeWaits } from "#runtime/execution/blocking.ts"
import { callOrigin, originOf, ownCall } from "#runtime/execution/call-context.ts"
import { outputLabel, withInitialization } from "#runtime/execution/child-start.ts"
import { makeCodeRuns } from "#runtime/execution/code-execution.ts"
import { writerOf } from "#runtime/execution/crossing-files.ts"
import { declarationsOf } from "#runtime/execution/definition-facts.ts"
import { deleteTree } from "#runtime/execution/deletion.ts"
import type { Deletion, DeletionError } from "#runtime/execution/deletion.ts"
import { directExecution } from "#runtime/execution/direct.ts"
import { effectExecution } from "#runtime/execution/effects.ts"
import { newSecrets } from "#runtime/execution/env.ts"
import { Execution } from "#runtime/execution/Execution.ts"
import type { ExecutionWork, RootAnswer } from "#runtime/execution/Execution.ts"
import { redactor } from "#runtime/execution/redact.ts"
import { learnRegistrySecrets } from "#runtime/execution/registry-secrets.ts"
import {
  crossedLabel,
  crossingCall,
  relayedInject,
  relayedInvoke,
  relayedUpdate,
} from "#runtime/execution/relayed-code.ts"
import { makeRuntimeStreams } from "#runtime/execution/runtime-streams.ts"
import type { RuntimeStreamHost, RuntimeStreamRegistry } from "#runtime/execution/runtime-streams.ts"
import { prepareSteps } from "#runtime/execution/step.ts"
import type { ExecutionOptions, RunOutcome } from "#runtime/execution/step.ts"
import type { AdmissionError, RelayedControl, ThreadControl } from "#runtime/execution/thread-state.ts"
import { projectAttachment, QueueRefused } from "#runtime/execution/tools.ts"
import {
  claimSelection,
  commandLogging,
  runSecrets,
  runSettings,
  validateRequestOptions,
  withRunContext,
} from "#runtime/execution/tree-settings.ts"
import { claimedClassifications, dropFlow, settleOrphan, treeMethods } from "#runtime/execution/tree-work.ts"
import type { Flow, HoldFailed, ScanScope } from "#runtime/execution/tree-work.ts"
import { loadAgent, roleOf, senderSide } from "#runtime/execution/turn.ts"
import type { SetupError } from "#runtime/execution/turn.ts"
import { Registry } from "#runtime/registry/service.ts"
import { ThreadDeleting } from "#runtime/store/database.ts"
import type { Deadline } from "#runtime/store/database.ts"
import { external, originFlow, ThreadTerminated, tookThread } from "#runtime/store/model.ts"
import type { Claim, Claimed, Holder, Refusal, RootFacts, ThreadNotFound, WriteOrigin } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import type { Admitted } from "#runtime/store/RunStore.ts"
import type { Stores } from "#runtime/store/sqlite.ts"
import { SubagentStore } from "#runtime/store/SubagentStore.ts"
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

/** @internal */
export interface SendOptions extends ExecutionOptions {
  // References to files the thread already holds, which the human's message carries.
  readonly attachments?: readonly AttachmentRef[]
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
    // Client API section 12 and design note rule 23: one transaction stores a client send's files, writes its woken
    // entry with its reserved id, and clears its tree's hold. It returns once that commits, and never waits for a run.
    // Fix round 1, findings 2, 3 and 5: the request's deadline bounds recovery and the write lock, and admitIf is read
    // under that lock.
    readonly sendClient: <L>(
      threadId: string,
      admission: ClientAdmission,
      options: { readonly deadline: Deadline<L>; readonly admitIf: Effect.Effect<boolean, SqlError> },
    ) => Effect.Effect<void, AdmissionError | InvalidOption | L, Registry | Stores>
    // Opens the thread's tree for this process. A run it starts reports with its tree's settings (design note rule C2).
    readonly control: (threadId: string) => ThreadControl
    // Asks the execution that this process runs for the thread to stop at its next boundary, for the human side.
    readonly stop: (threadId: string) => Effect.Effect<boolean>
    // Interrupts that execution. The run settles idle, and the thread stays open.
    readonly abort: (threadId: string, exiting?: boolean) => Effect.Effect<Execution["settlement"] | undefined>
    // Client API design note rule 25: interrupts the execution of that flow alone, never a successor that holds the
    // thread by then, and does not wait for its settlement.
    readonly cancelFlow: (threadId: string, flowId: string) => Effect.Effect<void>
    // The outcome of the execution that this process runs for the thread, once it settles.
    readonly settled: (threadId: string) => Effect.Effect<RunOutcome | undefined, SqlError | ThreadNotFound>
    readonly status: (threadId: string) => Effect.Effect<ThreadStatus, ThreadNotFound | SqlError>
    // Ownership decision 5: resolves once the thread's subtree is quiet, with the number of its threads whose queued
    // work a stop left for the next command.
    readonly awaitQuiet: (threadId: string) => Effect.Effect<number, SqlError>
    // Ctrl-C applied to every live execution: the first asks each to stop, and the second aborts each.
    // Fix round 1, item 6: it fails with HoldFailed when the stop's hold could not be written.
    readonly stopAll: Effect.Effect<boolean, HoldFailed>
    readonly abortAll: (exiting: boolean) => Effect.Effect<boolean>
    // Client API design note rule 26: marks the thread's deletion set, then cancels the set's local runs and quiesces its
    // streams, and returns the recorded members once every run settled and every socket closed. Past the deadline it
    // fails with the deadline's error and keeps every mark. Deletions whose trees share a root run one at a time.
    readonly markForDeletion: Deletion<DeletionError>
    // Rule 27: then purges the set under the same lock, and keeps every mark when a batch fails or the deadline passes.
    readonly deleteThread: Deletion<DeletionError>
    // Server design note rule 46: work that outlives the request that started it, such as a bootstrap child's start and
    // its parent's hooks, in this supervisor's scope with the settings of the thread's tree.
    readonly background: <R>(threadId: string, work: Effect.Effect<void, never, R>) => Effect.Effect<void, never, R>
  }
>()("spindle/ThreadSupervisor") {}

const orFalse = <A, E, R>(claim: Effect.Effect<A, E, R>) => Effect.orElseSucceed(claim, () => false as const)

// Rule 22 and M4-4 fix round 1, F1: an admission of the direct run that holds its thread in this process. A direct run, an
// effect's included, takes no model step and starts what it queued when it settles, so its own admission wakes too, and
// that start outlives this process.
const directOwn = (run: Execution | undefined, origin: WriteOrigin) =>
  run?.directWatermark !== undefined && run.flowId === originFlow(origin)

const isCount = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0

// A caller of the runtime's API passes these numbers as plain values, so NaN, Infinity, or a fraction can arrive.
const checkOptions = (options: ExecutionOptions) => {
  if (options.retries !== undefined && !isCount(options.retries)) {
    return new InvalidOption({ message: `retries must be a whole number of 0 or more, got ${options.retries}` })
  }
  if (options.turnCap !== undefined && !(isCount(options.turnCap) && options.turnCap > 0)) {
    return new InvalidOption({ message: `turnCap must be a whole number above 0, got ${options.turnCap}` })
  }
  if (options.stepCap !== undefined && !(isCount(options.stepCap) && options.stepCap > 0)) {
    return new InvalidOption({ message: `stepCap must be a whole number above 0, got ${options.stepCap}` })
  }
  const validated = validateRequestOptions(options)
  return Result.isFailure(validated) ? new InvalidOption({ message: validated.failure }) : validated.success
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
  for (const key of Object.keys(options)) {
    if (key !== "attachments") {
      keep(key)
    }
  }
  for (const key of sendOnly) {
    if (!Object.hasOwn(rest, key) && key in options) {
      keep(key)
    }
  }
  return { attachments, options: rest as Omit<SendOptions, "attachments"> }
}

// The caller's attachments are read once, each entry into a snapshot of its reference fields, and only the snapshots
// are checked and stored. The human's message is stored as written, so nothing is redacted.
const humanMessage = (role: QueueMessageInput["role"], content: string, attachments: unknown) => {
  if (attachments === undefined) {
    return Effect.succeed<QueueMessageInput>({ role, content })
  }
  const refs = Array.isArray(attachments)
    ? Array.from({ length: attachments.length }, (_, index) => projectAttachment(attachments[index], (text) => text))
    : undefined
  return refs !== undefined && everyIndex(refs, Predicate.isNotUndefined)
    ? Effect.succeed<QueueMessageInput>({ role, content, ...(refs.length > 0 && { attachments: refs }) })
    : Effect.fail(new InvalidOption({ message: "attachments must be an array of file references" }))
}

type SenderState = Effect.Success<ReturnType<RunStore["Service"]["senderState"]>>

const waitingForRun = ({ status, disposition, settlement }: SenderState) =>
  status.state === "running" && !settlement?.finished && !(disposition === "pending" && settlement?.tookEntry === false)

const senderMayResume = (settlement: { tookEntry: boolean; status: ThreadStatus }) =>
  settlement.tookEntry &&
  settlement.status.reason !== "aborted_by_user" &&
  settlement.status.reason !== "execution_lost"

// What a claim adds to its run: a direct run's watermark, a start obligation, and, for a direct run at rest, the call's
// secret set, which the execution redacts with (design note rule C6).
interface Attachment {
  readonly watermark?: number | undefined
  readonly start?: boolean
  readonly secrets?: Set<string>
  // Follow-up items 10 and 16: what the tree's admissions classified, read after the claim committed.
  readonly classified?: readonly string[]
}

// Reserve before the transaction. A poll can see the committed claim before attach publishes it. Server rule 23: a
// claim runs with what its selection reads of its tree's root as it commits, unless it is a send's own claim (rule C3),
// which runs with the send's settings and prints the addressed thread as itself. Fix round 2, item E: that claim
// commits before its send installs the tree's printing set, so its run leases the entry once the send installed it.
// Quality review, finding 6: the flow holds the run's lease, which ends with the flow.
const reserving =
  (flows: Map<string, Flow>, holderId: string, selection: ReturnType<typeof claimSelection>) =>
  <A, E>(threadId: string, take: (claim: Claim) => Effect.Effect<A, E>, send?: ExecutionOptions) =>
    Effect.gen(function* () {
      const label = send ? undefined : yield* outputLabel(threadId)
      const flow: Flow = { id: crypto.randomUUID(), threadId }
      let settings = send ?? {}
      let root: string | undefined
      flows.set(flow.id, flow)
      const selected = (facts: RootFacts) => {
        root = facts.id
        flow.rootId = facts.id
        if (send) {
          return
        }
        const chosen = selection.select(facts)
        settings = chosen.settings
        flow.lease = chosen.release
      }
      const claim: Claim = { holder: holderId, flowId: flow.id, selected }
      const value = yield* take(claim).pipe(Effect.onError(() => Effect.sync(() => dropFlow(flows, flow.id))))
      if (send && root !== undefined) {
        flow.lease = selection.lease(root)
      }
      return { flow, value, settings: label ? label(settings) : settings }
    })

// Review finding 3: a command's recovery wakes each parent that its fixed-text delivery enqueued for, after the commit,
// so no command waits for quiet between that delivery and its parent's claim. A status read wakes nothing.
// Fix round 2: it returns those wakes, so a send runs them after its admission, which may clear an earlier stop.
const recoverWaking =
  (runStore: RunStore["Service"], wake: (threadId: string) => Effect.Effect<void, never, Registry | Stores>) =>
  <L = never>(threadId: string, deadline?: Deadline<L>) =>
    Effect.suspend(() => {
      const parents: string[] = []
      return runStore
        .recoverLost(threadId, (parentId) => parents.push(parentId), deadline)
        .pipe(Effect.as(Effect.suspend(() => Effect.forEach(parents, wake, { concurrency: 1, discard: true }))))
    })

// Each poll settles this holder's claims with no execution behind them before its takeover (review R11), settles runs
// whose holders died, and interrupts a run here that another process settled. The quiet check shares its permit.
const controlPoll = (deps: {
  readonly runStore: RunStore["Service"]
  readonly live: ReadonlyMap<string, Execution>
  readonly flows: ReadonlyMap<string, Flow>
  readonly holderId: string
  readonly takeover: ReturnType<typeof treeMethods>["takeover"]
  readonly poll: Semaphore.Semaphore
  readonly expireRequests: SubagentStore["Service"]["expireRequests"]
  readonly flushClassifications: Effect.Effect<void>
}) =>
  Effect.gen(function* () {
    const { runStore, flows } = deps
    yield* deps.flushClassifications
    const running = [...deps.live]
    const owned = yield* runStore.owned(deps.holderId)
    for (const [threadId, flowId] of owned) {
      if (!flows.has(flowId)) {
        yield* settleOrphan(runStore, threadId, flowId)
      }
    }
    yield* runStore.recoverLost()
    yield* deps.takeover
    yield* runStore.pruneHolders()
    // Server design note defect 19: a bootstrap request past its stored deadline ends here, with no client poll.
    yield* deps.expireRequests()
    for (const [threadId, run] of running) {
      if (!(run.ended || flows.get(run.flowId)?.deletion) && owned.get(threadId) !== run.flowId) {
        yield* Effect.exit(run.cancel("displace").await)
      }
    }
    // Rule 34: each tick wakes the observers after its poll, so they read what it and other processes committed.
  }).pipe(deps.poll.withPermits(1), Effect.ensuring(Effect.sync(wakeWaits)))

// Ownership decision 2 and review R8: after a local run's settlement commits, it cancels each child run that served only
// its deleted waits, while that run still holds its flow. Rule 34: it wakes the observers, upward entry or not (R5).
const afterSettlement = (live: ReadonlyMap<string, Execution>, run: Execution) => {
  for (const served of run.served) {
    const local = live.get(served.threadId)
    if (local?.flowId === served.flowId) {
      local.cancel("hold")
    }
  }
  wakeWaits()
}

// Client API design note rule 26: a mark terminates its set, so in-process code and the human side see a marked thread
// as the terminated thread it is.
const asTerminated = <A, E, R>(
  effect: Effect.Effect<A, E | ThreadDeleting, R>,
): Effect.Effect<A, E | ThreadTerminated, R> =>
  Effect.catchIf(
    effect,
    (error): error is ThreadDeleting => error instanceof ThreadDeleting,
    ({ threadId, deletingAt }) => Effect.fail(new ThreadTerminated({ threadId, terminated: deletingAt })),
  )

// Runtime section 10 and ownership decision 3: the subtree is marked and its runs settled in one transaction. The
// executions that ran them here are interrupted after the commit, all before any is awaited, and one in another process
// stops at its next write or its next control poll.
const terminateTree =
  (runStore: RunStore["Service"], live: ReadonlyMap<string, Execution>, streams?: RuntimeStreamRegistry) =>
  (threadId: string, origin: WriteOrigin) =>
    Effect.gen(function* () {
      const settled = new Set([threadId])
      const ended = new Map<string, number>()
      const time = yield* asTerminated(
        runStore.terminate(
          threadId,
          origin,
          (id) => settled.add(id),
          (id, at) => ended.set(id, at),
        ),
      )
      // Fix round 1, S2: after the commit, a target hook that a termination governs ends at once, in this database (T1).
      for (const [id, at] of ended) {
        announceTerminated(runStore, id, at)
      }
      // M7 design note rule 23: a terminated thread's runtime streams and pending opens end with it. Fix round 1, finding
      // 2: a repeat ends the target's too, which another process's termination left open.
      streams?.end(new Set([threadId, ...ended.keys()]), "The thread was terminated")
      const cancelled = [...settled].flatMap((id) => live.get(id)?.cancel("displace") ?? [])
      wakeWaits()
      for (const settlement of cancelled) {
        yield* Effect.exit(settlement.await)
      }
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
// Follow-up items 10 and 16: an admitted entry's classifications join its tree's sealed set in that transaction. M4-3b
// fix round 1, F2: they are the set the transaction redacts with, a crossing's full set when it read one.
const guarded =
  <E>(
    policy: (full?: ReadonlySet<string>) => Effect.Effect<Admitted, E>,
    check: SendOptions["admitIf"],
    classify: (values: ReadonlySet<string>) => Effect.Effect<void, SqlError>,
    secrets: ReadonlySet<string>,
  ) =>
  (full?: ReadonlySet<string>): Effect.Effect<Admitted, E | SqlError | QueueRefused> =>
    Effect.gen(function* () {
      if (check !== undefined && !(yield* check)) {
        return yield* new QueueRefused({ message: "The thread moved on, so Spindle did not send the message." })
      }
      return yield* Effect.tap(policy(full), () => classify(full ?? secrets))
    })

// Rule C3: a send's onAdmitted runs after its run is attached. A throw is logged and changes nothing, because the entry
// and the claim are durable and the run is attached. Review finding 9: the text is redacted with the send's printing set.
const notifyAdmitted = (send: SendOptions, seq: number, printing: ReadonlySet<string> = new Set()) =>
  Effect.suspend(() => {
    try {
      send.onAdmitted?.(seq)
      return Effect.void
    } catch (error) {
      return Effect.logWarning(`A send's onAdmitted threw: ${redactor(printing)(describeCause(error))}`)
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
  if (disposition === undefined) {
    return result
  }
  if (disposition === "failed_delivery") {
    return { ...result, failedDelivery: true as const, stillQueued: false }
  }
  if (terminated !== null) {
    return yield* new ThreadTerminated({ threadId, terminated })
  }
  if (settlement && !senderMayResume(settlement)) {
    return { ...result, stillQueued: true }
  }
})

// Server design note rule 46 and bootstrap fix round 2, F6: work outside a claim runs in the supervisor's scope with
// what a claim of its thread's tree would select (rule 23), so a hook it runs keeps the configured time limit. A root
// that cannot be read leaves the defaults.
// Bugbot on 60262d8d: the root is read inside the fork, so a caller interrupted after its commit cannot skip the work,
// and a root that cannot be read runs it with this process's defaults, its hook limit included.
const backgroundIn =
  (
    scope: Scope.Scope,
    runStore: RunStore["Service"],
    selection: ReturnType<typeof claimSelection>,
    defaults: ExecutionOptions,
  ) =>
  <R>(threadId: string, work: Effect.Effect<void, never, R>) =>
    Effect.asVoid(
      Effect.forkIn(
        Effect.gen(function* () {
          const root = yield* Effect.orElseSucceed(runStore.treeRoot(threadId), () => undefined)
          const chosen = root && selection.select(root)
          yield* work.pipe(
            withRunContext(chosen?.settings ?? defaults),
            Effect.ensuring(Effect.sync(() => chosen?.release())),
          )
        }),
        scope,
      ),
    )

// Server rules 22 and 24: a server scans the whole file, and its sends store only their own options (follow-up item 11).
interface LayerOptions {
  // An invocation owns one result slot per root flow. Raw text stays out of RunOutcome and observers.
  readonly onRootRun?: (threadId: string, flowId: string) => (answer: RootAnswer) => void
  readonly scanScope?: ScanScope
  readonly persistDefaultSettings?: boolean
  readonly admittedHolder?: Holder
  readonly onCloseFailure?: () => void
  // M7 design note rule 21: the execution host behind ThreadState.runtimeStreams, which is absent without one.
  readonly runtimeStreams?: RuntimeStreamHost
}

const CLOSE_FLUSH_ATTEMPTS = 50
const CLOSE_FLUSH_MIN_ATTEMPTS = 3
const CLOSE_FLUSH_BUDGET_NANOS = 5_000_000_000n

export const layer = (defaults: ExecutionOptions = {}, layerOptions: LayerOptions = {}) =>
  Layer.effect(
    ThreadSupervisor,
    Effect.gen(function* () {
      const runStore = yield* RunStore
      const threadStore = yield* ThreadStore
      let closing = false
      let classificationFlushFailed = false
      const holder = layerOptions.admittedHolder ?? { id: crypto.randomUUID(), pid: processId }
      if (layerOptions.admittedHolder === undefined) {
        yield* runStore.acquireHolder(holder, () => !classificationFlushFailed)
      }
      const scope = yield* Scope.fork(yield* Effect.scope, "sequential")
      // The threads that this process runs, and the flows it holds or is about to hold. A claim of this holder whose
      // flow is in neither has no execution behind it.
      const live = new Map<string, Execution>()
      const flows = new Map<string, Flow>()
      const senders = new Map<number, Execution | undefined>()
      const stores = yield* Effect.context<Stores>()
      const poll = yield* Semaphore.make(1)
      // Code execution design note rules 19 and 20: the supervisor's sandbox runs, which its closing ends.
      const runWith = Effect.runPromiseWith(stores)
      const codeRuns = makeCodeRuns((threadId) =>
        runWith(
          threadStore.getThread(threadId).pipe(
            Effect.map((thread) => thread.deletingAt !== null),
            Effect.catchTag("ThreadNotFound", () => Effect.succeed(true)),
          ),
        ),
      )
      yield* Effect.addFinalizer(() => codeRuns.dispose)
      const runtimeStreams =
        layerOptions.runtimeStreams &&
        makeRuntimeStreams(layerOptions.runtimeStreams, (threadId) =>
          runWith(threadStore.getThread(threadId).pipe(Effect.catchTag("ThreadNotFound", () => Effect.undefined))),
        )
      if (runtimeStreams) {
        yield* Effect.addFinalizer(() => runtimeStreams.dispose)
      }
      const selection = claimSelection(defaults, holder.id, layerOptions.persistDefaultSettings)
      const tree = treeMethods({
        runStore,
        holderId: holder.id,
        scanScope: layerOptions.scanScope ?? "opened",
        flows,
        poll,
        stores,
        ambient: Option.map(yield* Effect.serviceOption(Registry), (registry) =>
          Context.add(stores, Registry, registry),
        ),
        isClosing: () => closing,
        claimStart: (threadId) =>
          claimWith(threadId, (claim) => orFalse(runStore.claimStart(threadId, startClaim(claim)))),
        claimEffect: (threadId) => claimEffect(threadId),
      })
      const { startClaim } = tree
      const recover = recoverWaking(runStore, tree.wake)

      const pendingClassifications = new Map<string, Set<string>>()
      const retainClassifications = (rootId: string, values: ReadonlySet<string>) => {
        if (values.size === 0) {
          return
        }
        let target = pendingClassifications.get(rootId)
        if (target === undefined) {
          target = new Set()
          pendingClassifications.set(rootId, target)
        }
        for (const value of values) {
          target.add(value)
        }
      }
      const pendingForTree = (rootId: string): readonly string[] => {
        const result: string[] = []
        const retained = pendingClassifications.get(rootId)
        if (retained !== undefined) {
          for (const value of retained) {
            result.push(value)
          }
        }
        for (const flow of flows.values()) {
          if ((flow.rootId ?? flow.threadId) !== rootId || flow.run === undefined) {
            continue
          }
          for (const value of flow.run.pendingClassifications) {
            result.push(value)
          }
        }
        return result
      }
      const hasPendingClassifications = (): boolean => {
        if (pendingClassifications.size > 0) {
          return true
        }
        for (const flow of flows.values()) {
          if (flow.run !== undefined && flow.run.pendingClassifications.size > 0) {
            return true
          }
        }
        return false
      }
      const flushOnce = (skip?: ReadonlySet<string>) =>
        Effect.gen(function* () {
          let retryable = false
          let terminal: SqlError | undefined
          let lastRetryable: SqlError | undefined
          const terminalRoots: string[] = []
          for (const [rootId, values] of [...pendingClassifications]) {
            if (skip?.has(rootId)) {
              continue
            }
            if (values.size === 0) {
              if (pendingClassifications.get(rootId) === values) {
                pendingClassifications.delete(rootId)
              }
              continue
            }
            const snapshot = new Set(values)
            const settled = yield* Effect.result(threadStore.classify(rootId, snapshot))
            if (Result.isSuccess(settled)) {
              for (const value of snapshot) {
                values.delete(value)
              }
              if (values.size === 0 && pendingClassifications.get(rootId) === values) {
                pendingClassifications.delete(rootId)
              }
            } else if (settled.failure.isRetryable) {
              retryable = true
              lastRetryable = settled.failure
            } else {
              terminal ??= settled.failure
              terminalRoots.push(rootId)
            }
          }
          return { retryable, terminal, lastRetryable, terminalRoots }
        })
      const flushClassifications = Effect.asVoid(flushOnce())
      const markCloseFailure = () => {
        classificationFlushFailed = true
        layerOptions.onCloseFailure?.()
      }
      const flushClassificationsOnClose = Effect.gen(function* () {
        const started = yield* Clock.monotonicTimeNanos
        const failedRoots = new Set<string>()
        let terminal: SqlError | undefined
        let lastRetryable: SqlError | undefined
        let attempt = 0
        while (pendingClassifications.size > failedRoots.size) {
          const result = yield* flushOnce(failedRoots)
          for (const rootId of result.terminalRoots) {
            failedRoots.add(rootId)
          }
          terminal ??= result.terminal
          if (result.lastRetryable !== undefined) {
            lastRetryable = result.lastRetryable
          }
          if (!result.retryable || pendingClassifications.size <= failedRoots.size) {
            break
          }
          attempt += 1
          const elapsed = (yield* Clock.monotonicTimeNanos) - started
          if (
            attempt >= CLOSE_FLUSH_ATTEMPTS ||
            (attempt >= CLOSE_FLUSH_MIN_ATTEMPTS && elapsed >= CLOSE_FLUSH_BUDGET_NANOS)
          ) {
            break
          }
          if (attempt > 1) {
            yield* Effect.sleep("10 millis")
          }
        }
        if (terminal !== undefined || pendingClassifications.size > 0) {
          markCloseFailure()
          return yield* Effect.die(
            terminal ?? lastRetryable ?? new Error("Pending classifications could not be persisted on close"),
          )
        }
      }).pipe(Effect.onError(() => Effect.sync(markCloseFailure)))

      const statusOf = (threadId: string) =>
        flushClassifications.pipe(
          Effect.andThen(runStore.recoverLost(threadId)),
          Effect.andThen(Effect.map(threadStore.getThread(threadId), (thread) => thread.status)),
        )

      const reserve = reserving(flows, holder.id, selection)
      const classifiedFor = claimedClassifications(runStore, threadStore, flows, pendingForTree)

      const attach = (
        flow: Flow,
        options: ExecutionOptions,
        prepare: (
          threadId: string,
          run: Execution,
          control: ThreadControl,
          options: ExecutionOptions,
        ) => Effect.Effect<ExecutionWork>,
        attachment: Attachment = {},
      ): Effect.Effect<Execution, never, Registry | Stores> =>
        Effect.gen(function* () {
          const { threadId } = flow
          const settings = runSettings(options)
          const { watermark, start = false } = attachment
          const run = new Execution(
            flow.id,
            (seq, takingRun) => {
              if (senders.has(seq)) {
                senders.set(seq, takingRun)
              }
            },
            watermark,
            start,
            runSecrets(settings, attachment),
          )
          const prior = live.get(threadId)
          if (prior && !prior.ended) {
            prior.cancel("displace")
          }
          live.set(threadId, run)
          flow.run = run
          if (flow.stopped) {
            run.cancel("hold")
          }
          const wakeDelivered = Effect.suspend(() => (run.delivered ? tree.wake(run.delivered) : Effect.void))
          const resume = Effect.suspend(() =>
            closing
              ? Effect.undefined
              : claimWith(threadId, (claim) =>
                  runStore
                    .claim(threadId, startClaim(claim), watermark === undefined ? undefined : { watermark })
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
                if (run.pendingClassifications.size > 0) {
                  retainClassifications(flow.rootId ?? threadId, run.pendingClassifications)
                  run.pendingClassifications.clear()
                }
                dropFlow(flows, flow.id)
                if (live.get(threadId) === run) {
                  live.delete(threadId)
                }
                afterSettlement(live, run)
              },
              settings.onHold,
              Effect.andThen(tree.wake(threadId), wakeDelivered),
              threadId === flow.rootId ? layerOptions.onRootRun?.(threadId, flow.id) : undefined,
            )
            .pipe(withRunContext(settings))
          return run
        })

      // The run a claim started, or the refusal that left the thread unclaimed (quality review, finding 5).
      const claimWith = <E>(
        threadId: string,
        take: (claim: Claim) => Effect.Effect<Claimed, E>,
        options?: ExecutionOptions,
      ): Effect.Effect<Execution | Refusal | undefined, E, Registry | Stores> =>
        Effect.gen(function* () {
          const { flow, value, settings } = yield* reserve(threadId, take, options)
          if (tookThread(value)) {
            return yield* attach(flow, settings, prepareSteps, {
              start: value === "start",
              classified: yield* classifiedFor(flow),
            })
          }
          dropFlow(flows, flow.id)
          return value || undefined
        }).pipe(Effect.uninterruptible)

      // Server rule 37: the poll's direct claim of a thread's earliest due effect, which runs as a direct tool.
      const claimEffect = (threadId: string) =>
        Effect.gen(function* () {
          const take = (claim: Claim) => runStore.claimEffect(threadId, startClaim(claim))
          const { flow, value, settings } = yield* reserve(threadId, take)
          if (value === undefined) {
            return dropFlow(flows, flow.id)
          }
          const attachment = { watermark: value.watermark, classified: yield* classifiedFor(flow) }
          yield* attach(flow, settings, effectExecution(value.effect).prepare, attachment)
        }).pipe(Effect.uninterruptible, Effect.ignore)

      // Runtime sections 2 and 9: the entry is durable when admission returns. An idle thread starts an execution in
      // this process, and an active one takes the entry before its next model call. Rule C9 and review finding 1: the
      // payload is read once here, and its policy runs in the queue's transaction. Server rule 23: a send stores its
      // settings on its tree's root in that transaction, and a local provider binds the tree to this holder.
      const admit = <L = never>(
        threadId: string,
        admission: Admission,
        secrets: ReadonlySet<string>,
        origin: WriteOrigin,
        send?: SendOptions,
        wake = false,
        // Rule 23: a client send clears the tree's hold without overwriting stored settings, and nobody waits for delivery.
        detached = false,
        deadline?: Deadline<L>,
      ) =>
        Effect.gen(function* () {
          let drained:
            | { readonly rootId: string; readonly entry: Set<string>; readonly snapshot: Set<string> }
            | undefined
          const classify = (values: ReadonlySet<string>) =>
            Effect.gen(function* () {
              drained = undefined
              if (!hasPendingClassifications()) {
                return yield* threadStore.classify(threadId, values)
              }
              const rootId = (yield* runStore.treeRoot(threadId)).id
              const pendingEntry = pendingClassifications.get(rootId)
              const combined = new Set(values)
              if (pendingEntry !== undefined && pendingEntry.size > 0) {
                const snapshot = new Set(pendingEntry)
                drained = { rootId, entry: pendingEntry, snapshot }
                for (const value of snapshot) {
                  combined.add(value)
                }
              }
              for (const flow of flows.values()) {
                if ((flow.rootId ?? flow.threadId) !== rootId || flow.run === undefined) {
                  continue
                }
                for (const value of flow.run.pendingClassifications) {
                  combined.add(value)
                }
              }
              return yield* threadStore.classify(threadId, combined)
            })
          const policy = guarded(yield* admissionPolicy(admission, secrets), send?.admitIf, classify, secrets)
          const validated = checkOptions({ ...defaults, ...send })
          if (validated instanceof InvalidOption) {
            return yield* validated
          }
          const wakeRecovered = originFlow(origin) === null ? yield* recover(threadId, deadline) : Effect.void
          const waits = send !== undefined && !detached
          let sent: ReturnType<typeof selection.send> | undefined
          if (waits) {
            const normalizedSend: SendOptions = { ...send, ...validated }
            const admissionSecrets = new Set(secrets)
            yield* learnRegistrySecrets(newSecrets(admissionSecrets))
            const facts = yield* Registry.useSync((registry) => registry.facts)
            sent = selection.send(
              normalizedSend,
              admissionSecrets,
              (identity) => declarationsOf(facts, identity).secrets,
            )
          }
          const fallbackHuman = detached ? ("clearHold" as const) : undefined
          const human = sent?.human ?? fallbackHuman
          let seq = 0
          let release = Function.constVoid
          // Rule 22: an admission from outside the target's flows is a start obligation, so its claim is a start claim.
          // One from the target's own flow finds the thread running and claims nothing.
          const take = (claim: Claim) =>
            Effect.map(
              asTerminated(
                runStore.admit(
                  threadId,
                  policy,
                  waits ? claim : startClaim(claim),
                  origin,
                  waits,
                  [],
                  wake || directOwn(live.get(threadId), origin),
                  human,
                  deadline,
                ),
              ),
              (admitted) => {
                if (drained !== undefined) {
                  for (const value of drained.snapshot) {
                    drained.entry.delete(value)
                  }
                  if (drained.entry.size === 0 && pendingClassifications.get(drained.rootId) === drained.entry) {
                    pendingClassifications.delete(drained.rootId)
                  }
                }
                seq = admitted.queued.seq
                sent?.admitted()
                if (waits && admitted.root !== undefined) {
                  release = selection.install(admitted.root, seq, send.secrets)
                  senders.set(seq, undefined)
                }
                return admitted.claimed
              },
            )
          // A send's own claim reports with the send's settings, and prints the addressed thread as itself.
          const started = yield* claimWith(threadId, take, sent?.settings).pipe(Effect.ensuring(wakeRecovered))
          if (send?.onAdmitted) {
            yield* notifyAdmitted(send, seq, send.secrets ?? defaults.secrets)
          }
          return { seq, started: started instanceof Execution ? started : undefined, release }
        })

      const terminate = terminateTree(runStore, live, runtimeStreams)
      const { markForDeletion, deleteThread } = deleteTree(runStore, threadStore, flows, [
        codeRuns,
        ...(runtimeStreams ? [runtimeStreams] : []),
      ])

      const control = (threadId: string): ThreadControl => {
        tree.open(threadId)
        return threadControl(threadId)
      }
      const threadControl = (threadId: string): ThreadControl => ({
        // A thread reached from an opened control is in an opened tree, so it adds no tree for the poll to scan.
        of: (id) => threadControl(id),
        wake: tree.wake(threadId),
        code: codeRuns,
        runtimeStreams,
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
                    const claim = (entry: Claim) => asTerminated(runStore.claimDirect(threadId, entry, origin))
                    const { flow, value, settings } = yield* reserve(threadId, claim)
                    const { secrets } = call
                    const classified = yield* classifiedFor(flow)
                    const attachment = { watermark: value, classified, ...(secrets && { secrets: secrets.values }) }
                    return yield* attach(flow, settings, direct.prepare, attachment)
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
        runAgent: (agentName, origin, secrets) =>
          Effect.asVoid(admit(threadId, { kind: "agent", agentName }, secrets, origin)),
        queueMessage: (input, secrets, origin, wake, provenance) =>
          Effect.asVoid(
            admit(
              threadId,
              { kind: "message", author: "code", input, provenance },
              secrets.values,
              origin,
              undefined,
              wake ?? false,
            ),
          ),
        queueTool: (target, args, origin, side = null, wake = false, secrets = new Set()) =>
          Effect.asVoid(admit(threadId, { kind: "tool", target, args, side }, secrets, origin, undefined, wake)),
        status: statusOf(threadId),
        terminate: (origin) => terminate(threadId, origin),
        relayed: (authority) =>
          relayedControl(authority, admit, terminate, statusOf, threadControl(authority.target.id)),
      })

      const { expireRequests } = yield* SubagentStore
      const tick = controlPoll({
        runStore,
        live,
        flows,
        holderId: holder.id,
        takeover: tree.takeover,
        poll,
        expireRequests,
        flushClassifications,
      })

      yield* Effect.addFinalizer(() => {
        closing = true
        // M7-7: runtime streams end as shutdown starts, and their grace period runs while the runs settle.
        return Effect.andThen(runtimeStreams ? runtimeStreams.close : Effect.void, () => {
          const settlements = [...live.values()].map((run) => run.cancel("displace").await)
          return Effect.forEach(settlements, Effect.exit, { concurrency: 1, discard: true }).pipe(
            Effect.ignoreCause,
            Effect.andThen(flushClassificationsOnClose),
          )
        })
      })
      yield* Effect.forkScoped(
        Effect.forever(
          Effect.andThen(
            Effect.sleep(CONTROL_POLL),
            Effect.andThen(Effect.ignoreCause(tick), Effect.ignoreCause(codeRuns.recheck)),
          ),
        ),
      )

      const notifyWaiting = Effect.fnUntraced(function* (
        threadId: string,
        local: Execution | undefined,
        options: SendOptions,
      ) {
        if (!options.onWaiting) {
          return
        }
        if (local) {
          const operation = local.waitingOn
          yield* options.onWaiting({ kind: "local", pid: holder.pid, ...(operation && { operation }) })
        } else {
          const remote = yield* runStore.holderOf(threadId)
          if (remote) {
            yield* options.onWaiting({ kind: "remote", pid: remote.pid })
          }
        }
      })

      const waitForDelivery = (
        threadId: string,
        admitted: { seq: number; started: Execution | undefined },
        options: SendOptions,
      ) =>
        Effect.gen(function* () {
          let { started } = admitted
          let waited: Execution | undefined
          let notified = false
          while (true) {
            const local = started ?? senders.get(admitted.seq)
            if (local) {
              yield* local.settlement.await
            }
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
                if (!active) {
                  continue
                }
              }
              waited = active
              yield* active ? active.settlement.await : Effect.sleep("50 millis")
              continue
            }

            const result = yield* deliveryResult(threadId, snapshot, senders.get(admitted.seq) ?? local ?? waited)
            if (result) {
              return result
            }

            // Review finding 8: a reclaim is not the send's own claim, so it reports with its tree's current settings.
            // Fix round 1, item 2: it is a start. A held tree leaves the entry for the next send, and a live foreign
            // holder or a stop's hold in writing is waited out at the poll's pace.
            const after = { seq: admitted.seq, flowId: snapshot.settlement?.flowId ?? null }
            const claimed = yield* claimWith(threadId, (claim) =>
              asTerminated(runStore.claim(threadId, startClaim(claim), after)),
            )
            if (claimed === "held") {
              return { status: snapshot.settlement?.status ?? snapshot.status, stillQueued: true }
            }
            if (typeof claimed === "string") {
              yield* Effect.sleep(CONTROL_POLL)
            } else {
              started = claimed
            }
          }
        }).pipe(
          Effect.onInterrupt(() =>
            Effect.gen(function* () {
              if (options.interruptedWhileQueued && (yield* runStore.isQueued(threadId, admitted.seq))) {
                yield* options.interruptedWhileQueued
              }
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
                admitted.release()
                return Effect.asVoid(runStore.releaseSender(admitted.seq, holder.id))
              },
            )
          }),
        sendClient: (threadId, admission, { deadline, admitIf }) =>
          Effect.suspend(() => {
            tree.open(threadId)
            const secrets = defaults.secrets ?? new Set<string>()
            return Effect.asVoid(admit(threadId, admission, secrets, external, { admitIf }, false, true, deadline))
          }),
        control,
        stop: (threadId) => Effect.sync(() => live.get(threadId)?.requestStop() ?? false),
        abort: (threadId, exiting) => Effect.sync(() => live.get(threadId)?.cancel(exiting ? "exit" : "hold")),
        cancelFlow: (threadId, flowId) =>
          Effect.sync(() => {
            const run = live.get(threadId)
            if (run?.flowId === flowId) {
              if (!run.ended) {
                run.cancel("hold")
              }
              return
            }
            // A claim that committed before its attach published the run: attach cancels it before it starts.
            const flow = flows.get(flowId)
            if (flow?.threadId === threadId) {
              flow.stopped = true
            }
          }),
        settled: (threadId) => Effect.suspend(() => live.get(threadId)?.settlement.await ?? Effect.undefined),
        status: statusOf,
        awaitQuiet: tree.awaitQuiet,
        stopAll: tree.stopAll,
        abortAll: tree.abortAll,
        background: backgroundIn(scope, runStore, selection, defaults),
        markForDeletion,
        deleteThread,
      })
    }),
  )
