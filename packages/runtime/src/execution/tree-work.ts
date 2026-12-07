import { type Context, Data, Effect, Option, Schedule, type Semaphore } from "effect"
import type { SqlError } from "effect/sql/SqlError"
import { CONTROL_POLL } from "#runtime/execution/abort-link.ts"
import { awaitedStart, localWaits } from "#runtime/execution/blocking.ts"
import type { Execution } from "#runtime/execution/Execution.ts"
import type { Registry } from "#runtime/registry/service.ts"
import type { Claim, Refusal, RootFacts } from "#runtime/store/model.ts"
import type { RunStore } from "#runtime/store/RunStore.ts"
import type { Stores } from "#runtime/store/sqlite.ts"

// Server rule 22: which obligations a supervisor's poll takes over. A command scans the trees it opened. A server scans
// the whole file.
export type ScanScope = "opened" | "database"

export interface TreeDeps {
  readonly runStore: RunStore["Service"]
  readonly holderId: string
  readonly scanScope: ScanScope
  // Review finding 5: every flow this process holds or reserved, with its execution until that run has published, so
  // a run whose thread already has a successor still counts until it has woken its parent.
  readonly flows: ReadonlyMap<string, Execution | undefined>
  // Review R11: held by the whole control poll and by the quiet check, so no check falls inside a poll.
  readonly poll: Semaphore.Semaphore
  // The stores a claim's gate reads the waits of this process through.
  readonly stores: Context.Context<Stores>
  // The thread a run of this process serves, for the roots a stop holds.
  readonly threadOf: (run: Execution) => string | undefined
  readonly isClosing: () => boolean
  readonly claimStart: (threadId: string) => Effect.Effect<unknown, never, Registry | Stores>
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
        if (waiting !== undefined) return waiting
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
const holdStopped = (runStore: RunStore["Service"], threads: ReadonlyArray<string>) =>
  runStore.holdTrees(threads).pipe(
    Effect.retry({
      while: (error) => error.reason._tag === "LockTimeoutError",
      schedule: Schedule.spaced("100 millis"),
      times: 2,
    }),
  )

// The stop of this process: whether a stop's hold is being written, whether a second Ctrl-C aborted, each root its
// stop held, with the sequence of the send that had last cleared it, and the runs that accepted it and have not settled.
interface StopState {
  writing: boolean
  aborted: boolean
  readonly roots: Map<string, number | null>
  readonly accepted: Set<Execution>
}

// Fix round 1, items 3 and 5: a claim reads the tree's committed hold. While this process writes a stop's hold, it starts
// nothing. Under rule 23, the stopping process may still start a child that one of its own live blocking waits
// observes and that has no answer yet, while its own hold stands and no second Ctrl-C came. A hold that a later send
// cleared and another stop wrote again names a newer send, so it is not this process's.
const gateOf =
  (stop: StopState) =>
  (threadId: string, root: RootFacts): Effect.Effect<Refusal | undefined, SqlError, Stores> => {
    if (stop.writing) return Effect.succeed("stopping")
    if (!root.held) return Effect.undefined
    const own = !stop.aborted && stop.roots.has(root.id) && stop.roots.get(root.id) === root.settingsSeq
    return own
      ? Effect.map(awaitedStart(threadId), (awaited) => (awaited ? undefined : "held"))
      : Effect.succeed("held")
  }

// Fix round 1, item 4: the first Ctrl-C asks every run to stop, and holds the roots of the runs that accepted and of
// the children this process's live blocking waits observe. The hold commits before the stop is acknowledged.
const stopping = (deps: TreeDeps, stop: StopState, runs: () => ReadonlyArray<Execution>) =>
  Effect.gen(function* () {
    stop.writing = true
    const stopped: Array<string> = []
    for (const run of runs()) {
      const threadId = run.requestStop() ? deps.threadOf(run) : undefined
      if (threadId === undefined) continue
      stopped.push(threadId)
      stop.accepted.add(run)
    }
    const targets = [...stopped, ...localWaits()]
    if (targets.length === 0) return false
    const held = yield* holdStopped(deps.runStore, targets).pipe(
      Effect.mapError((error) => new HoldFailed({ stopped: stopped.length > 0, reason: error.message })),
    )
    for (const root of held) stop.roots.set(root.id, root.settings_seq)
    return stopped.length > 0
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
  const runs = () => [...flows.values()].filter((run) => run !== undefined)
  const stop: StopState = { writing: false, aborted: false, roots: new Map(), accepted: new Set() }
  // The threads this process opened, whose trees a command's poll scans. A server scans the file and keeps none.
  const opened = new Set<string>()
  const wake = (threadId: string) =>
    Effect.suspend(() => (isClosing() ? Effect.void : Effect.asVoid(claimStart(threadId))))
  const running = () => runs().find((run) => !run.settlement.isDone())
  const scans = () => (deps.scanScope === "database" ? [null] : [...opened])
  const each = (ids: Iterable<string>) => (context: Context.Context<Registry | Stores>) =>
    Effect.forEach(ids, (id) => Effect.provideContext(wake(id), context), { concurrency: 1, discard: true })
  const gate = gateOf(stop)
  return {
    wake,
    // A claim for a start obligation: a takeover, a settlement's re-claim, a restart, a wake entry's admission, or a
    // waiting sender's reclaim (fix round 1, item 2).
    startClaim: (claim: Claim, refused?: (why: Refusal) => void): Claim => ({
      ...claim,
      gate: (threadId, root) => Effect.provideContext(gate(threadId, root), deps.stores),
      ...(refused && { refused }),
    }),
    open: (threadId: string) => {
      if (deps.scanScope === "opened") opened.add(threadId)
    },
    // Rule C3: a human send admitted here clears its root's hold in its own transaction. The stop keeps its record of
    // that root, because the claim gate compares the send sequence under the lock (quality review, finding 2).
    resume: () => {
      stop.aborted = false
    },
    // Every poll, after recoverLost, claims each obligation in its scope that no live run holds, so work whose holder
    // died after an earlier poll still starts. Fix round 1, item 5: the scan leaves out held trees, so the stopping
    // process also retries the children of its own live waits, which each claim checks under the write lock. Fix round
    // 2, item B: a run that accepted the stop can still make a blocking wait, so its roots stay this stop's until it
    // has settled and no wait of this process is live.
    takeover: Effect.gen(function* () {
      if (Option.isNone(ambient)) return
      for (const threadId of scans())
        yield* each(yield* runStore.treeObligations(threadId, deps.holderId))(ambient.value)
      for (const run of stop.accepted) if (run.settlement.isDone()) stop.accepted.delete(run)
      if (localWaits().size === 0 && stop.accepted.size === 0) stop.roots.clear()
      else if (stop.roots.size > 0 && !stop.aborted) yield* each(localWaits())(ambient.value)
    }),
    awaitQuiet: quietWait(runStore, running, poll),
    stopAll: stopping(deps, stop, runs),
    abortAll: (exiting: boolean) =>
      Effect.sync(() => {
        stop.aborted = true
        const active = runs().filter((run) => !run.ended)
        for (const run of active) run.cancel(exiting ? "exit" : "hold")
        return active.length > 0
      }),
  }
}
