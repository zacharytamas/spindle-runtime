import { Effect, Latch } from "effect"
import type { SqlError } from "effect/sql/SqlError"
import { announceTerminated } from "#runtime/execution/abort-link.ts"
import { wakeWaits } from "#runtime/execution/blocking.ts"
import { beforeDeadline } from "#runtime/execution/deadline.ts"
import type { Flow } from "#runtime/execution/tree-work.ts"
import type { Deadline } from "#runtime/store/database.ts"
import { makeDeletionLocks } from "#runtime/store/deletion.ts"
import { external } from "#runtime/store/model.ts"
import type { ThreadNotFound } from "#runtime/store/model.ts"
import type { RunStore } from "#runtime/store/RunStore.ts"
import type { ThreadStore } from "#runtime/store/ThreadStore.ts"

// Client API design note rule 26 (B1): the streams of a server, which a deletion closes and waits for.
export interface Quiescing {
  readonly quiesce: (threadIds: ReadonlySet<string>) => Effect.Effect<void>
}

// The mark's failures: its statements, a thread with neither a row nor an unfinished deletion, and terminate's own.
export type DeletionError = SqlError | ThreadNotFound | Effect.Error<ReturnType<RunStore["Service"]["terminate"]>>

// Rule 26: a held cancel aborts each local run of the set and settles it once its user code has returned, so nothing of
// the set still runs when the wait ends. The wait covers every flow of the set, a claim that committed before the mark
// but has not attached its run included: attach finds it stopped and cancels the run before it starts. A flow keeps
// its mark until it drops, after its run settled, so a deadline that ends this wait leaves the run to the control poll's
// care, and a retry waits for the same flow.
const settleSet = (flows: ReadonlyMap<string, Flow>, members: readonly string[]) => {
  const set = new Set(members)
  const dropped = [...flows.values()]
    .filter((flow) => set.has(flow.threadId))
    .map((flow) => {
      flow.stopped = true
      flow.deletion ??= Latch.makeUnsafe()
      flow.run?.cancel("hold")
      return flow.deletion.await
    })
  wakeWaits()
  return Effect.all(dropped, { concurrency: "unbounded", discard: true })
}

// The supervisor's live work that a deletion fences at its mark and waits for: sandbox runs and runtime streams.
type Fenced = Quiescing & {
  readonly fence?: (threadIds: ReadonlySet<string> | readonly string[]) => void
  readonly forget?: (threadIds: readonly string[]) => void
}

export interface DeletionOptions<L> {
  readonly streams: Quiescing
  readonly deadline?: Deadline<L>
}
export type Deletion<E> = <L = never>(
  threadId: string,
  options: DeletionOptions<L>,
) => Effect.Effect<readonly string[], E | L>

// Rule 26: under the root's lock, the mark commits, then the set's local runs and code runs settle and its streams
// close. Rule 27: a deletion then purges the set under the same lock. One deadline bounds the lock wait, the mark, the
// waits, and the purge, and the marks stay when it passes (§10 item 8).
export const deleteTree = (
  runStore: RunStore["Service"],
  threadStore: ThreadStore["Service"],
  flows: ReadonlyMap<string, Flow>,
  fenced: readonly Fenced[],
) => {
  const locked = makeDeletionLocks()
  const bounded = <A, E, R, L>(effect: Effect.Effect<A, E, R>, deadline: Deadline<L> | undefined) =>
    deadline === undefined
      ? effect
      : Effect.flatMap(beforeDeadline(effect, deadline.at), Effect.fromOption(deadline.late))
  const run = <A, E, L>(
    threadId: string,
    { streams, deadline }: DeletionOptions<L>,
    then: (members: readonly string[]) => Effect.Effect<A, E>,
  ) => {
    const work = Effect.gen(function* () {
      const ended = new Map<string, number>()
      const terminate = runStore.terminate(threadId, external, undefined, (id, at) => ended.set(id, at))
      // Keep durable mark and in-memory fencing/stop signals atomic so an interrupt right after commit cannot leave
      // active sandboxes running on marked threads.
      const members = yield* Effect.uninterruptible(
        Effect.gen(function* () {
          const marked = yield* threadStore.markDeletion(threadId, terminate, deadline)
          for (const [id, at] of ended) {
            announceTerminated(runStore, id, at)
          }
          for (const live of fenced) {
            live.fence?.(marked)
          }
          return marked
        }),
      )
      // Server rule 20: quiescence waits that end at or after the deadline answer late, keeping marks intact.
      // The final purge enforces the deadline inside its transaction before commit so a committed deletion never
      // turns into a timeout response (Client API §10 items 8-9).
      const set = new Set(members)
      yield* bounded(
        Effect.all([settleSet(flows, members), streams.quiesce(set), ...fenced.map((live) => live.quiesce(set))], {
          concurrency: "unbounded",
          discard: true,
        }),
        deadline,
      )
      return yield* then(members)
    })
    return Effect.flatMap(bounded(threadStore.deletionRoot(threadId), deadline), (root) => locked(root, work, deadline))
  }
  return {
    markForDeletion: <L = never>(threadId: string, options: DeletionOptions<L>) =>
      run(threadId, options, Effect.succeed),
    deleteThread: <L = never>(threadId: string, options: DeletionOptions<L>) =>
      run(threadId, options, (members) =>
        Effect.uninterruptibleMask((restore) =>
          Effect.tap(restore(threadStore.purgeDeletion(threadId, members, options.deadline)), () =>
            Effect.sync(() => {
              for (const live of fenced) {
                live.forget?.(members)
              }
            }),
          ),
        ),
      ),
  }
}
