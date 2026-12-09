import { Effect } from "effect"
import { announceTerminated } from "#runtime/execution/abort-link.ts"
import { wakeWaits } from "#runtime/execution/blocking.ts"
import { sleepUntil } from "#runtime/execution/deadline.ts"
import type { Execution } from "#runtime/execution/Execution.ts"
import type { Deadline } from "#runtime/store/database.ts"
import { makeDeletionLocks } from "#runtime/store/deletion.ts"
import { external } from "#runtime/store/model.ts"
import type { RunStore } from "#runtime/store/RunStore.ts"
import type { ThreadStore } from "#runtime/store/ThreadStore.ts"

// Client API design note rule 26 (B1): the streams of a server, which a deletion closes and waits for.
export interface Quiescing {
  readonly quiesce: (threadIds: ReadonlySet<string>) => Effect.Effect<void>
}

export type DeletionError = Effect.Error<ReturnType<ThreadStore["Service"]["markDeletion"]>>

// Rule 26: a held cancel aborts each local run of the set and settles it once its user code has returned, so nothing of
// the set still runs when the wait ends. The control poll leaves a run in quiescing to this wait, as the mark already
// settled its row.
const settleSet = (live: ReadonlyMap<string, Execution>, quiescing: Set<Execution>, members: readonly string[]) => {
  const runs = members.flatMap((id) => {
    const run = live.get(id)
    return run === undefined || run.ended ? [] : [run]
  })
  for (const run of runs) {
    quiescing.add(run)
    run.cancel("hold")
  }
  wakeWaits()
  return Effect.forEach(runs, (run) => Effect.exit(run.settlement.await), {
    concurrency: "unbounded",
    discard: true,
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        for (const run of runs) {
          quiescing.delete(run)
        }
      }),
    ),
  )
}

// Rule 26: under the root's lock, the mark commits, then the set's local runs settle and its streams close. One deadline
// bounds the lock wait, the mark, and both waits, and the marks stay when it passes (§10 item 8).
export const deleteTree = (
  runStore: RunStore["Service"],
  threadStore: ThreadStore["Service"],
  live: ReadonlyMap<string, Execution>,
  quiescing: Set<Execution>,
) => {
  const locked = makeDeletionLocks()
  return <L = never>(threadId: string, options: { readonly streams: Quiescing; readonly deadline?: Deadline<L> }) => {
    const { streams, deadline } = options
    const work = Effect.gen(function* () {
      const ended = new Map<string, number>()
      const terminate = runStore.terminate(threadId, external, undefined, (id, at) => ended.set(id, at))
      const members = yield* threadStore.markDeletion(threadId, terminate, deadline)
      for (const [id, at] of ended) {
        announceTerminated(runStore, id, at)
      }
      yield* Effect.all([settleSet(live, quiescing, members), streams.quiesce(new Set(members))], {
        concurrency: 2,
        discard: true,
      })
      return members
    })
    const marked = Effect.flatMap(threadStore.deletionRoot(threadId), (root) => locked(root, work))
    return deadline === undefined
      ? marked
      : Effect.raceFirst(marked, Effect.andThen(sleepUntil(deadline.at), Effect.fail(deadline.late())))
  }
}
