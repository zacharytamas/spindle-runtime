import { Deferred, Effect, Fiber, Option, Semaphore } from "effect"
import { beforeDeadline } from "#runtime/execution/deadline.ts"
import { nowMicros, pastDeadline, requireThread, unyielding } from "#runtime/store/database.ts"
import type { Database, Deadline } from "#runtime/store/database.ts"

// Client API design note rule 26: one lock per tree root, held from a deletion's mark to its last transaction, so
// deletions that intersect run one at a time. A root's entry lives only while a deletion holds or waits for it.
// Only acquiring the lock is bounded by the deadline; once inside, the work enforces its own deadline so a committed
// final purge is never discarded after commit. A child fiber holds the permit via withPermits(1) so a deadline race
// can never leak the semaphore permit.
export const makeDeletionLocks = () => {
  const locks = new Map<string, { readonly semaphore: Semaphore.Semaphore; users: number }>()
  return <A, E, R, L = never>(root: string, effect: Effect.Effect<A, E, R>, deadline?: Deadline<L>) =>
    Effect.scoped(
      Effect.gen(function* () {
        const lock = yield* Effect.acquireRelease(
          Effect.sync(() => {
            const entry = locks.get(root) ?? { semaphore: Semaphore.makeUnsafe(1), users: 0 }
            entry.users += 1
            locks.set(root, entry)
            return entry
          }),
          (entry) =>
            Effect.sync(() => {
              entry.users -= 1
              if (entry.users === 0) {
                locks.delete(root)
              }
            }),
        )
        if (deadline === undefined) {
          return yield* lock.semaphore.withPermits(1)(effect)
        }
        const entered = yield* Deferred.make<undefined>()
        const done = yield* Deferred.make<undefined>()
        const holder = yield* Effect.acquireRelease(
          Effect.forkChild(
            lock.semaphore.withPermits(1)(Effect.andThen(Deferred.succeed(entered, undefined), Deferred.await(done))),
          ),
          (fiber) => Effect.andThen(Deferred.succeed(done, undefined), Fiber.interrupt(fiber)),
        )
        const got = yield* beforeDeadline(Deferred.await(entered), deadline.at)
        if (Option.isNone(got)) {
          return yield* Effect.fail(deadline.late())
        }
        return yield* Effect.ensuring(effect, Effect.andThen(Deferred.succeed(done, undefined), Fiber.await(holder)))
      }),
    )
}

// A deletion's recorded members, read inside its transaction. One that reaches the deadline fails, so it rolls back.
const recorded = <L>(sql: Database["sql"], deletion: string, deadline: Deadline<L> | undefined) =>
  Effect.gen(function* () {
    const rows = yield* sql<{ thread: string }>`SELECT thread FROM deletion_members WHERE deletion = ${deletion}`
    if (deadline !== undefined && (yield* pastDeadline(deadline))) {
      return yield* Effect.fail(deadline.late())
    }
    return rows.map((row) => row.thread)
  })

// Rule 26: the mark, one transaction. It records the addressed thread and its descendants in deletion_members, with the
// tree's root and owner, runs terminate on the addressed thread, then marks the recorded set and deletes its queue entries
// and effects (§10 items 1 to 3). A retry records nothing new, since a marked thread takes no child, and keeps the first
// marks. Rule 27 (B10): a retry whose row an ancestor's deletion removed has nothing left to terminate.
const mark = <E, L>(
  { sql }: Database,
  threadId: string,
  terminate: Effect.Effect<unknown, E>,
  deadline: Deadline<L> | undefined,
) =>
  Effect.gen(function* () {
    const live = yield* sql`SELECT 1 FROM threads WHERE id = ${threadId} AND purged_at IS NULL`
    if (live.length === 0) {
      yield* requireThread(threadId, yield* sql`SELECT 1 FROM deletions WHERE deletion = ${threadId}`)
    } else {
      yield* sql`INSERT OR IGNORE INTO deletions (deletion, root, owner)
        SELECT id, root_id, owner FROM threads WHERE id = ${threadId}`
      yield* sql`WITH RECURSIVE tree(id) AS (SELECT ${threadId}
          UNION SELECT t.id FROM threads t JOIN tree ON t.parent_id = tree.id)
        INSERT OR IGNORE INTO deletion_members (deletion, thread) SELECT ${threadId}, id FROM tree`
      yield* terminate
    }
    const members = sql`SELECT thread FROM deletion_members WHERE deletion = ${threadId}`
    yield* sql`UPDATE threads SET deleting_at = ${yield* nowMicros} WHERE id IN (${members}) AND deleting_at IS NULL`
    yield* sql`DELETE FROM queue WHERE thread_id IN (${members})`
    yield* sql`DELETE FROM effects WHERE thread_id IN (${members})`
    // Server rule 20: the deadline can pass during the mark, so it is checked last, before the commit.
    return yield* recorded(sql, threadId, deadline)
  })

// Rule 27 (Bugbot, #103): one batch, one transaction, deletes every row of a member's that references it, so the final
// transaction meets no foreign key. A file's chunks go with its last row, so a copy in a thread outside the set keeps
// them. A wait on the addressed thread stays while its origin flow is the current flow of a thread outside the set; the
// mark cleared every member's flow, so only an outside parent's live call keeps one.
const purgeMember = ({ sql }: Database, deletion: string, thread: string) =>
  Effect.gen(function* () {
    yield* sql`DELETE FROM messages WHERE thread_id = ${thread}`
    yield* sql`DELETE FROM model_calls WHERE thread_id = ${thread}`
    yield* sql`DELETE FROM file_chunks WHERE content_id IN (SELECT content_id FROM files WHERE thread_id = ${thread})
      AND NOT EXISTS (SELECT 1 FROM files f WHERE f.content_id = file_chunks.content_id AND f.thread_id <> ${thread})`
    yield* sql`DELETE FROM files WHERE thread_id = ${thread}`
    yield* sql`DELETE FROM kv WHERE thread_id = ${thread}`
    yield* sql`DELETE FROM thread_env WHERE thread_id = ${thread}`
    yield* sql`DELETE FROM queue WHERE thread_id = ${thread}`
    yield* sql`DELETE FROM waiting_senders WHERE thread_id = ${thread}`
    yield* sql`DELETE FROM effects WHERE thread_id = ${thread}`
    yield* sql`DELETE FROM env_requests WHERE parent_id = ${thread}`
    yield* sql`DELETE FROM subagent_waits WHERE child = ${thread} AND (child <> ${deletion} OR NOT EXISTS (
        SELECT 1 FROM threads o WHERE o.flow_id = subagent_waits.origin_flow
          AND o.id NOT IN (SELECT thread FROM deletion_members WHERE deletion = ${deletion})))`
  })

// Rule 27: the final transaction, which checks the deadline before it commits so the retry keeps its record. An addressed thread whose parent lies outside the set is tombstoned and stays in its
// parent's children with its registry row and kept waits. Every other row of the set that still exists goes, and so do
// the deletion's records. It answers the recorded members, those an intersecting deletion removed first included.
const finish = <L>({ sql }: Database, deletion: string, deadline: Deadline<L> | undefined) =>
  Effect.gen(function* () {
    const members = sql`SELECT thread FROM deletion_members WHERE deletion = ${deletion}`
    const tombstoned = yield* sql`UPDATE threads SET purged_at = ${yield* nowMicros}, arguments = '{}',
        creation_arguments = NULL, settings_json = NULL, settings_seq = NULL, classified = NULL, tags = '[]'
      WHERE id = ${deletion} AND parent_id NOT IN (${members}) RETURNING id`
    const gone =
      tombstoned.length === 0
        ? members
        : sql`SELECT thread FROM deletion_members WHERE deletion = ${deletion} AND thread <> ${deletion}`
    yield* sql`DELETE FROM subagent_waits WHERE child IN (${gone})`
    yield* sql`DELETE FROM subagents WHERE reference IN (${gone})`
    yield* sql`DELETE FROM threads WHERE id IN (${gone})`
    const rows = yield* sql<{ thread: string }>`SELECT thread FROM deletion_members WHERE deletion = ${deletion}`
    yield* sql`DELETE FROM deletion_members WHERE deletion = ${deletion}`
    yield* sql`DELETE FROM deletions WHERE deletion = ${deletion}`
    if (deadline !== undefined && (yield* pastDeadline(deadline))) {
      return yield* Effect.fail(deadline.late())
    }
    return rows.map((row) => row.thread)
  })

export const deletionMarks = (db: Database) => {
  const transaction = <A, E, L>(deadline: Deadline<L> | undefined, effect: Effect.Effect<A, E>) =>
    unyielding(db.bounded(deadline)(db.sql.withTransaction(effect)))
  return {
    // Rule 26: the root whose lock a deletion of the thread holds. A thread's root never changes, and an unfinished
    // deletion recorded it (rule 27, B10).
    deletionRoot: Effect.fn("ThreadStore.deletionRoot")(function* (threadId: string) {
      const rows = yield* db.sql<{ root: string }>`SELECT root_id AS root FROM threads WHERE id = ${threadId}
        UNION ALL SELECT root FROM deletions WHERE deletion = ${threadId} LIMIT 1`
      return (yield* requireThread(threadId, rows)).root
    }, unyielding),
    // Rule 27 (B10): the owner an unfinished deletion recorded at its mark, or undefined when none is unfinished.
    unfinishedDeletion: Effect.fn("ThreadStore.unfinishedDeletion")(function* (threadId: string) {
      const [row] = yield* db.sql<{ owner: string | null }>`SELECT owner FROM deletions WHERE deletion = ${threadId}`
      return row
    }, unyielding),
    // Rule 26: marks the deletion set and returns its recorded members. terminate runs inside the mark's transaction.
    markDeletion: <E, L = never>(threadId: string, terminate: Effect.Effect<unknown, E>, deadline?: Deadline<L>) =>
      transaction(deadline, mark(db, threadId, terminate, deadline)).pipe(Effect.withSpan("ThreadStore.markDeletion")),
    // Rule 27: purges each member in its own transaction, then runs the final one, and returns the recorded members.
    // A failure or the deadline keeps every mark and record for the retry.
    purgeDeletion: <L = never>(deletion: string, members: readonly string[], deadline?: Deadline<L>) =>
      Effect.gen(function* () {
        for (const thread of members) {
          yield* transaction(deadline, purgeMember(db, deletion, thread))
        }
        return yield* transaction(deadline, finish(db, deletion, deadline))
      }).pipe(Effect.withSpan("ThreadStore.purgeDeletion")),
  }
}
