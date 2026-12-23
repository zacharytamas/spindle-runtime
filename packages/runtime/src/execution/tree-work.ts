import { Data, Effect, Option, Schedule } from "effect"
import type { Context, Latch, Semaphore } from "effect"
import type { SqlError } from "effect/sql/SqlError"
import { CONTROL_POLL } from "#runtime/execution/abort-link.ts"
import { awaitedStart, localWaits, permitWaits } from "#runtime/execution/blocking.ts"
import type { Execution } from "#runtime/execution/Execution.ts"
import { CLOSING } from "#runtime/execution/run-status.ts"
import type { Registry } from "#runtime/registry/service.ts"
import type { Claim, RootFacts } from "#runtime/store/model.ts"
import type { RunStore } from "#runtime/store/RunStore.ts"
import type { Stores } from "#runtime/store/sqlite.ts"
import type { ThreadStore } from "#runtime/store/ThreadStore.ts"

// Server rule 22: which obligations a supervisor's poll takes over. A command scans the trees it opened. A server scans
// the whole file.
export type ScanScope = "opened" | "database"

// Review finding 5: a flow this process holds or reserved, for its thread, with its execution once attached. Quality
// review, finding 6: what the flow holds ends with it, at its finalizer: the permission of a stop its run accepted, and
// its run's lease on its tree's printing set.
export interface Flow {
  readonly id: string
  readonly threadId: string
  rootId?: string
  run?: Execution
  permit?: (() => void) | undefined
  lease?: (() => void) | undefined
  // Client API design note rule 25: a stop that named this flow after its claim committed and before its run published.
  stopped?: boolean
  // Client API design note rule 26: set by a deletion whose set holds the thread, and opened when the flow drops, which
  // is after its run settled. The control poll leaves such a flow's run to that wait.
  deletion?: Latch.Latch
}

// Ends a flow's reservation, and what the flow holds.
export const dropFlow = (flows: Map<string, Flow>, flowId: string) => {
  const flow = flows.get(flowId)
  flows.delete(flowId)
  flow?.permit?.()
  flow?.lease?.()
  flow?.deletion?.openUnsafe()
}

// Review R11: a claim of this holder with no execution behind it settles as lost.
export const settleOrphan = (runStore: RunStore["Service"], threadId: string, flowId: string) =>
  runStore.settle(
    threadId,
    { flowId },
    { state: "failed", reason: "execution_lost" },
    { continueIfQueued: false, closing: CLOSING.lost },
  )

// M4-3b fix round 1, F9: what a claim's tree classified, read once the claim committed. A read that fails ends the
// flow and settles its claim at once, so no running claim is left without an execution to run it.
export const claimedClassifications =
  (
    runStore: RunStore["Service"],
    threadStore: ThreadStore["Service"],
    flows: Map<string, Flow>,
    extra?: (rootId: string) => Iterable<string>,
  ) =>
  (flow: Flow) =>
    threadStore.classified(flow.threadId).pipe(
      Effect.map((stored) => {
        if (extra === undefined) {
          return stored
        }
        const pending = [...extra(flow.rootId ?? flow.threadId)]
        if (pending.length === 0) {
          return stored
        }
        return [...new Set([...stored, ...pending])]
      }),
      Effect.onError(() =>
        Effect.andThen(
          Effect.sync(() => dropFlow(flows, flow.id)),
          Effect.ignore(settleOrphan(runStore, flow.threadId, flow.id)),
        ),
      ),
    )

export interface TreeDeps {
  readonly runStore: RunStore["Service"]
  readonly holderId: string
  readonly scanScope: ScanScope
  // Review finding 5: every flow this process holds or reserved, until its run has published, so a run whose thread
  // already has a successor still counts until it has woken its parent.
  readonly flows: ReadonlyMap<string, Flow>
  // Review R11: held by the whole control poll and by the quiet check, so no check falls inside a poll.
  readonly poll: Semaphore.Semaphore
  // The stores a claim's gate reads the waits of this process through.
  readonly stores: Context.Context<Stores>
  readonly isClosing: () => boolean
  readonly claimStart: (threadId: string) => Effect.Effect<unknown, never, Registry | Stores>
  // Server rule 37: the direct claim of a thread's earliest due effect.
  readonly claimEffect: (threadId: string) => Effect.Effect<unknown, never, Registry | Stores>
  // The services the control poll starts a run with. A supervisor built without a registry cannot take over a tree.
  readonly ambient: Option.Option<Context.Context<Registry | Stores>>
}

const settledQuietly = (run: Execution) => Effect.exit(run.settlement.await)

// Ownership decision 5: resolves once no execution of this process is live and the subtree is idle in the store. Review
// N2: an execution counts until its settlement completes, after it claimed any parent its close woke. Server rule 23: a
// held tree's obligations wait for a human's send, so they leave the subtree quiet and are counted as left.
const quietWait =
  (runStore: RunStore["Service"], running: () => Execution | undefined, poll: Semaphore.Semaphore) =>
  (threadId: string) =>
    Effect.gen(function* () {
      const quiet = poll.withPermits(1)(
        Effect.map(runStore.subtreeBusy(threadId), (busy) =>
          busy.running === 0 && (busy.held || busy.waiting === 0) && running() === undefined ? busy.waiting : undefined,
        ),
      )
      while (true) {
        const local = running()
        if (local) {
          yield* settledQuietly(local)
          continue
        }
        const waiting = yield* quiet
        if (waiting !== undefined) {
          return waiting
        }
        yield* Effect.sleep(CONTROL_POLL)
      }
    })

// Fix round 1, item 6: a stop whose hold could not be written. The runs that accepted it still stop, but no tree is
// held, so its queued work can start in any process.
export class HoldFailed extends Data.TaggedError("HoldFailed")<{
  readonly stopped: boolean
  readonly reason: string
}> {}

// Rule 23: the first Ctrl-C holds the roots of what it stopped in the database, so no process starts their work.
// Another connection's write can keep the lock past the busy timeout, so the write is tried three times.
const holdStopped = (runStore: RunStore["Service"], threads: readonly string[]) =>
  runStore.holdTrees(threads).pipe(
    Effect.retry({
      while: (error) => error.reason._tag === "LockTimeoutError",
      schedule: Schedule.spaced("100 millis"),
      times: 2,
    }),
  )

// The stop of this process: whether a stop's hold is being written, the count of second Ctrl-Cs, and the live permits.
// A permit lets this process start a child of its own live wait on a root its stop held, while the root's hold names
// the send that had last cleared it. Server rule 24: each belongs to a run that accepted the stop or to a wait observed
// when it came, and ends with it. A second Ctrl-C revokes every permit, a stop's that is still being written included.
interface StopState {
  writing: boolean
  aborts: number
  readonly permits: Set<{ readonly root: string; readonly seq: number | null }>
}

// Fix round 1, items 3 and 5: the store refuses a start on a held tree. Under rule 23, the stopping process may still
// start a child that one of its own live blocking waits observes and that has no answer yet, while its own hold stands
// and no second Ctrl-C came. A hold that a later send cleared and another stop wrote again names a newer send, so it is
// not this process's.
const exemptOf =
  (stop: StopState) =>
  (threadId: string, root: RootFacts): Effect.Effect<boolean, SqlError, Stores> => {
    for (const permit of stop.permits) {
      if (permit.root === root.id && permit.seq === root.settingsSeq) {
        return awaitedStart(threadId)
      }
    }
    return Effect.succeed(false)
  }

// Fix round 1, item 4: the first Ctrl-C asks every run to stop, and holds the roots of the runs that accepted and of
// the children this process's live blocking waits observe. The hold commits before the stop is acknowledged. Quality
// review, finding 6: each accepting run's flow and each observed wait then holds its own permit for its root.
const stopping = (deps: TreeDeps, stop: StopState) =>
  Effect.gen(function* () {
    stop.writing = true
    const { aborts } = stop
    const accepted = [...deps.flows.values()].filter((flow) => flow.run?.requestStop() === true)
    const targets = [...accepted.map((flow) => flow.threadId), ...localWaits()]
    if (targets.length === 0) {
      return false
    }
    const held = yield* holdStopped(deps.runStore, targets).pipe(
      Effect.mapError((error) => new HoldFailed({ stopped: accepted.length > 0, reason: error.message })),
    )
    const permit = (threadId: string) => {
      const row = held.find((thread) => thread.id === threadId)
      if (row === undefined || stop.aborts !== aborts) {
        return undefined
      }
      const granted = { root: row.root, seq: row.settings_seq }
      stop.permits.add(granted)
      return () => stop.permits.delete(granted)
    }
    for (const flow of accepted) {
      // A flow that dropped while the hold was written can no longer end a permit.
      if (!deps.flows.has(flow.id)) {
        continue
      }
      flow.permit?.()
      flow.permit = permit(flow.threadId)
    }
    permitWaits(permit)
    return accepted.length > 0
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        stop.writing = false
      }),
    ),
  )

// Ownership decisions 5 to 7 and server rules 22 and 23 for the trees this process works on: the durable wake, the
// takeover of obligations, the command's quiet wait, and Ctrl-C applied to every live execution.
export const treeMethods = (deps: TreeDeps) => {
  const { runStore, flows, poll, isClosing, claimStart, ambient } = deps
  const runs = () => [...flows.values()].flatMap((flow) => flow.run ?? [])
  const stop: StopState = { writing: false, aborts: 0, permits: new Set() }
  // The threads this process opened, whose trees a command's poll scans. A server scans the file and keeps none.
  const opened = new Set<string>()
  const wake = (threadId: string) =>
    Effect.suspend(() => (isClosing() ? Effect.void : Effect.asVoid(claimStart(threadId))))
  const claimEffect = (threadId: string) =>
    Effect.suspend(() => (isClosing() ? Effect.void : Effect.asVoid(deps.claimEffect(threadId))))
  const running = () => runs().find((run) => !run.settlement.isDone())
  const scans = () => (deps.scanScope === "database" ? [null] : [...opened])
  const each =
    (ids: Iterable<string>, claim = wake) =>
    (context: Context.Context<Registry | Stores>) =>
      Effect.forEach(ids, (id) => Effect.provideContext(claim(id), context), { concurrency: 1, discard: true })
  const exempt = exemptOf(stop)
  return {
    wake,
    // A claim for a start obligation: a takeover, a settlement's re-claim, a restart, a wake entry's admission, or a
    // waiting sender's reclaim (fix round 1, item 2). It carries this process's stop.
    startClaim: (claim: Claim): Claim => ({
      ...claim,
      stop: {
        writing: () => stop.writing,
        exempt: (threadId, root) => Effect.provideContext(exempt(threadId, root), deps.stores),
      },
    }),
    open: (threadId: string) => {
      if (deps.scanScope === "opened") {
        opened.add(threadId)
      }
    },
    // Every poll, after recoverLost, claims each obligation in its scope that no live run holds, so work whose holder
    // died after an earlier poll still starts. Fix round 1, item 5: the scan leaves out held trees, so while a stop's
    // permit lives, the stopping process also retries the children of its own live waits, which each claim checks
    // under the write lock. Fix round 2, item B: a run that accepted the stop keeps its permit until it settles, so a
    // blocking wait it makes after the stop still starts its child. Server rule 37: then each thread at rest in the scope
    // with a due effect.
    takeover: Effect.gen(function* () {
      if (Option.isNone(ambient)) {
        return
      }
      for (const threadId of scans()) {
        yield* each(yield* runStore.treeObligations(threadId, deps.holderId))(ambient.value)
        yield* each(yield* runStore.dueEffects(threadId, deps.holderId), claimEffect)(ambient.value)
      }
      if (stop.permits.size > 0) {
        yield* each(localWaits())(ambient.value)
      }
    }),
    awaitQuiet: quietWait(runStore, running, poll),
    stopAll: stopping(deps, stop),
    abortAll: (exiting: boolean) =>
      Effect.sync(() => {
        stop.aborts++
        stop.permits.clear()
        const active = runs().filter((run) => !run.ended)
        for (const run of active) {
          run.cancel(exiting ? "exit" : "hold")
        }
        return active.length > 0
      }),
  }
}
