import { type Context, Effect, Option, type Semaphore } from "effect"
import { CONTROL_POLL } from "#runtime/execution/abort-link.ts"
import { awaitedStart, localWaits } from "#runtime/execution/blocking.ts"
import type { Execution } from "#runtime/execution/Execution.ts"
import type { Registry } from "#runtime/registry/service.ts"
import type { RunStore } from "#runtime/store/RunStore.ts"
import type { Stores } from "#runtime/store/sqlite.ts"

// Server rule 22: which obligations a supervisor's poll takes over. A command scans the trees it opened. A server scans
// the whole file.
export type ScanScope = "opened" | "database"

export interface TreeDeps {
  readonly runStore: RunStore["Service"]
  readonly holderId: string
  readonly scanScope: ScanScope
  // The threads that this process runs.
  readonly live: ReadonlyMap<string, Execution>
  // Review finding 5: every flow this process holds or reserved, with its execution until that run has published, so
  // a run whose thread already has a successor still counts until it has woken its parent.
  readonly flows: ReadonlyMap<string, Execution | undefined>
  // Review R11: held by the whole control poll and by the quiet check, so no check falls inside a poll.
  readonly poll: Semaphore.Semaphore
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
          busy.running === 0 && (stopped() || busy.held || busy.waiting === 0) && running() === undefined
            ? busy.waiting
            : undefined,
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

// Rule 23: the first Ctrl-C holds the tree of every thread it stops in the database, so no process starts their work.
// A failed write leaves the stop to this process alone.
const holdStopped = (runStore: RunStore["Service"], threads: ReadonlyArray<string>) =>
  threads.length === 0
    ? Effect.void
    : runStore
        .holdTrees(threads)
        .pipe(Effect.catch((error) => Effect.logWarning(`Spindle could not hold the stopped tree: ${error.message}`)))

// Ownership decisions 5 to 7 and server rules 22 and 23 for the trees this process works on: the durable wake, the
// takeover of obligations, the command's quiet wait, and Ctrl-C applied to every live execution.
export const treeMethods = (deps: TreeDeps) => {
  const { runStore, live, flows, poll, isClosing, claimStart, ambient } = deps
  const runs = () => [...flows.values()].filter((run) => run !== undefined)
  // Ownership decision 5: set by the first Ctrl-C and cleared only by a human's new send. Rule 23 keeps it as this
  // process's own state, which lets a child that one of its live blocking waits observes start in a tree it held.
  let startsStopped = false
  // Recheck blocker 2: after the first Ctrl-C, a child that a live local blocking wait observes may still start, because
  // the waiting call is part of the operation the stop lets finish. After the second, nothing starts.
  let startsAborted = false
  const withheld = (threadId: string) => startsStopped && (startsAborted || !localWaits().has(threadId))
  // Fix round 3, item 2: the claim starts it only while one of those waits has no answer, read under the write lock.
  // Rule 23: a tree another process held starts nowhere here.
  const withdrawn = (threadId: string, held: boolean) =>
    !startsStopped || withheld(threadId)
      ? Effect.succeed(startsStopped || held)
      : Effect.map(awaitedStart(threadId), (awaited) => !awaited)
  // The threads this process opened, whose trees a command's poll scans. A server scans the file and keeps none.
  const opened = new Set<string>()
  const wake = (threadId: string) =>
    Effect.suspend(() => (isClosing() || withheld(threadId) ? Effect.void : Effect.asVoid(claimStart(threadId))))
  const running = () => runs().find((run) => !run.settlement.isDone())
  const scans = () => (deps.scanScope === "database" ? [null] : [...opened])
  return {
    wake,
    withdrawn,
    open: (threadId: string) => {
      if (deps.scanScope === "opened") opened.add(threadId)
    },
    // Rule C3: an admitted human send starts the tree's work again after a Ctrl-C stopped it.
    resume: () => {
      startsStopped = false
      startsAborted = false
    },
    // Every poll, after recoverLost, claims each obligation in its scope that no live run holds, so work whose holder
    // died after an earlier poll still starts.
    takeover: Effect.gen(function* () {
      if (Option.isNone(ambient)) return
      for (const threadId of scans())
        for (const id of yield* runStore.treeObligations(threadId, deps.holderId))
          yield* Effect.provideContext(wake(id), ambient.value)
    }),
    awaitQuiet: quietWait(runStore, running, () => startsStopped, poll),
    stopAll: Effect.gen(function* () {
      startsStopped = true
      let accepted = false
      for (const run of runs()) if (run.requestStop()) accepted = true
      if (accepted || localWaits().size > 0) yield* holdStopped(runStore, [...new Set([...opened, ...live.keys()])])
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
