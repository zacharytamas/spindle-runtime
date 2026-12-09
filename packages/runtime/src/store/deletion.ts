import { Effect, Semaphore } from "effect"
import { nowMicros, pastDeadline, requireThread, unyielding } from "#runtime/store/database.ts"
import type { Database, Deadline } from "#runtime/store/database.ts"

// Client API design note rule 26: one lock per tree root, held from a deletion's mark to its last transaction, so
// deletions that intersect run one at a time. A root's entry lives only while a deletion holds or waits for it.
export const makeDeletionLocks = () => {
  const locks = new Map<string, { readonly semaphore: Semaphore.Semaphore; users: number }>()
  return <A, E, R>(root: string, effect: Effect.Effect<A, E, R>) =>
    Effect.suspend(() => {
      const lock = locks.get(root) ?? { semaphore: Semaphore.makeUnsafe(1), users: 0 }
      lock.users += 1
      locks.set(root, lock)
      return Effect.ensuring(
        lock.semaphore.withPermits(1)(effect),
        Effect.sync(() => {
          lock.users -= 1
          if (lock.users === 0) {
            locks.delete(root)
          }
        }),
      )
    })
}

// Rule 26: the mark, one transaction. It records the addressed thread and its descendants in deletion_members, runs
// terminate on the addressed thread, then marks the recorded set and deletes its queue entries and effects (§10 items 1
// to 3). A retry records nothing new, since a marked thread takes no child, and keeps the first marks.
const mark = <E, L>(
  { sql, selectRun }: Database,
  threadId: string,
  terminate: Effect.Effect<unknown, E>,
  deadline: Deadline<L> | undefined,
) =>
  Effect.gen(function* () {
    yield* selectRun(threadId)
    yield* sql`WITH RECURSIVE tree(id) AS (SELECT ${threadId}
        UNION SELECT t.id FROM threads t JOIN tree ON t.parent_id = tree.id)
      INSERT OR IGNORE INTO deletion_members (deletion, thread) SELECT ${threadId}, id FROM tree`
    yield* terminate
    const members = sql`SELECT thread FROM deletion_members WHERE deletion = ${threadId}`
    yield* sql`UPDATE threads SET deleting_at = ${yield* nowMicros} WHERE id IN (${members}) AND deleting_at IS NULL`
    yield* sql`DELETE FROM queue WHERE thread_id IN (${members})`
    yield* sql`DELETE FROM effects WHERE thread_id IN (${members})`
    // Server rule 20: the deadline can pass during the mark, so it is checked last, before the commit.
    if (deadline !== undefined && (yield* pastDeadline(deadline))) {
      return yield* Effect.fail(deadline.late())
    }
    const rows = yield* sql<{ thread: string }>`SELECT thread FROM deletion_members WHERE deletion = ${threadId}`
    return rows.map((row) => row.thread)
  })

export const deletionMarks = (db: Database) => ({
  // Rule 26: the root whose lock a deletion of the thread holds. A thread's root never changes.
  deletionRoot: Effect.fn("ThreadStore.deletionRoot")(function* (threadId: string) {
    const rows = yield* db.sql<{ root_id: string }>`SELECT root_id FROM threads WHERE id = ${threadId}`
    return (yield* requireThread(threadId, rows)).root_id
  }, unyielding),
  // Rule 26: marks the deletion set and returns its recorded members. terminate runs inside the mark's transaction.
  markDeletion: <E, L = never>(threadId: string, terminate: Effect.Effect<unknown, E>, deadline?: Deadline<L>) =>
    unyielding(db.bounded(deadline)(db.sql.withTransaction(mark(db, threadId, terminate, deadline)))).pipe(
      Effect.withSpan("ThreadStore.markDeletion"),
    ),
})
