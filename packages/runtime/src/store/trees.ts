import { Effect } from "effect"
import { BeginTransaction } from "effect/sql/SqlClient"
import type { SqlClient } from "effect/sql/SqlClient"
import { transition } from "#runtime/execution/run-status.ts"
import {
  hasPending,
  nowMicros,
  pendingEffect,
  pendingIn,
  resting,
  runColumns,
  startObligation,
  ThreadDeleting,
  unyielding,
} from "#runtime/store/database.ts"
import type { Database, RunRow } from "#runtime/store/database.ts"
import { endRequests } from "#runtime/store/env-requests.ts"
import { external, HandleExpired, ThreadBusy } from "#runtime/store/model.ts"
import type { Claim, RootFacts, WriteOrigin } from "#runtime/store/model.ts"
import { toStatus } from "#runtime/store/schema.ts"

// Follow-up M4-17: the reads and writes that walk a thread's tree, and the claims of a run, which read its tree's root.
// RunStore spreads them into its service under their own span names.

// Review finding 6: a repeat terminate answers with the stored timestamp only when the fence refuses nothing but the
// target's own termination, so an ended chain or an expired handle gets its refusal, as on any other call. Fix round 1
// of M3b-3: a flow that no longer holds the target is no current authority, whatever ended it, so it refuses too.
const ownTermination = (refusal: Effect.Success<ReturnType<Database["fence"]>>) =>
  refusal === undefined || refusal._tag === "ThreadTerminated"

// Ownership decision 3 and review R9: one transaction terminates every live thread of the subtree and settles each
// running one. A repeat keeps the earlier timestamps and still reaches live descendants. settled names each run settled
// here, so the caller cancels the local ones after the commit.
export const cascade = <E>(
  { sql, selectRun, fence }: Database,
  settle: (threadId: string, row: RunRow) => Effect.Effect<unknown, E>,
) =>
  Effect.fn("RunStore.terminate")(
    function* (
      threadId: string,
      origin: WriteOrigin,
      settled?: (threadId: string) => void,
      // Fix round 1, S2: each thread this call terminates, so the caller can end the target hooks it governs.
      terminated?: (threadId: string, at: number) => void,
    ) {
      const now = yield* nowMicros
      const run = yield* selectRun(threadId)
      const refusal = yield* fence(threadId, run, origin)
      if (refusal && !(run.terminated_at !== null && ownTermination(refusal))) {
        return yield* refusal
      }
      const tree = sql`WITH RECURSIVE tree(id) AS (SELECT ${threadId}
        UNION SELECT t.id FROM threads t JOIN tree ON t.parent_id = tree.id)`
      const live = yield* sql<RunRow & { id: string }>`${tree} SELECT t.id, ${sql.literal(runColumns)}
        FROM tree JOIN threads t ON t.id = tree.id WHERE t.terminated_at IS NULL`
      yield* sql`${tree} UPDATE threads SET terminated_at = ${now} WHERE id IN (SELECT id FROM tree) AND terminated_at IS NULL`
      for (const row of live) {
        // Defect 19: a terminated parent's bootstrap requests end with it.
        yield* endRequests(sql, row.id)
        terminated?.(row.id, now)
        if (row.run_state !== "running") {
          continue
        }
        yield* settle(row.id, row)
        settled?.(row.id)
      }
      // Server rule 39: a terminate deletes the effects of every thread it reaches.
      yield* sql`${tree} DELETE FROM effects WHERE thread_id IN (SELECT id FROM tree)`
      // Review finding 7: expiry last, as a deadline can elapse during repair. The flows were fenced under this lock.
      if (origin.kind === "handle" && origin.expired()) {
        return yield* new HandleExpired()
      }
      return run.terminated_at ?? now
    },
    sql.withTransaction,
    unyielding,
  )

// Server rule 23: what a claim reads of its thread's tree root under the write lock.
const rootFacts = (sql: SqlClient, threadId: string) =>
  Effect.map(
    sql<{
      id: string
      work_held: number
      script_holder: string | null
      settings_json: string | null
      settings_seq: number | null
    }>`SELECT r.id, r.work_held, r.script_holder, r.settings_json, r.settings_seq
      FROM threads t JOIN threads r ON r.id = t.root_id WHERE t.id = ${threadId}`,
    ([root]): RootFacts => ({
      id: root?.id ?? threadId,
      held: root?.work_held === 1,
      scriptHolder: root?.script_holder ?? null,
      settings: root?.settings_json ?? null,
      settingsSeq: root?.settings_seq ?? null,
    }),
  )

// Server rule 23 and bootstrap fix round 2, F6: the root that a claim of this thread would read, for work outside one.
const treeRoot = (sql: SqlClient) =>
  Effect.fn("RunStore.treeRoot")((threadId: string) => rootFacts(sql, threadId), unyielding)

// Server rule 23: the first Ctrl-C holds the trees of these threads, so no process starts their obligations until a
// human's next send to the tree. It returns each thread's root with the sequence of the send that last cleared it,
// which tells the stopping process's claims whether a later send and stop replaced its hold (fix round 1, item 5).
const holdTrees = (sql: SqlClient) =>
  Effect.fn("RunStore.holdTrees")(
    function* (threadIds: readonly string[]) {
      yield* sql`UPDATE threads SET work_held = 1 WHERE id IN (SELECT root_id FROM threads WHERE ${sql.in("id", threadIds)})`
      return yield* sql<{ id: string; root: string; settings_seq: number | null }>`SELECT t.id, r.id AS root,
        r.settings_seq FROM threads t JOIN threads r ON r.id = t.root_id WHERE ${sql.in("t.id", threadIds)}`
    },
    sql.withTransaction,
    unyielding,
  )

// How a claim starts its thread: a direct run, which starts no obligation, an ordinary start, an ordinary start whose
// obligation its caller already read in this transaction, or a due effect's direct run, which a held tree refuses as it
// refuses an ordinary start (server rule 37). M4-4 fix round 1, F2: a stop's permit exempts no effect.
type Start = "direct" | "start" | "obliged" | "effect"

// Execution State section 4.3: a run starts from idle or failed.
// Review R2: "start" when the thread held a start obligation in this claim's own transaction, so the run's start
// flag is the claim's committed fact.
// Server rule 23: every claim reads its tree's root under the write lock. Quality review, finding 5: an ordinary start
// refuses a held tree, unless the claiming process's stop exempts the thread, and refuses while that process writes a
// stop's hold. A tree whose settings name a local provider is claimed only by the holder that installed it.
export const claiming = (sql: SqlClient) => (threadId: string, row: RunRow, claim: Claim, now: number, start: Start) =>
  Effect.gen(function* () {
    // Client API design note rule 26: a marked thread starts no execution.
    if (row.deleting_at !== null) {
      return yield* new ThreadDeleting({ threadId, deletingAt: row.deleting_at })
    }
    const next = transition(toStatus(row), { type: "start" }, now)
    if (next === undefined) {
      return false
    }
    const ordinary = start !== "direct"
    if (ordinary && claim.stop?.writing()) {
      return "stopping" as const
    }
    const root = yield* rootFacts(sql, threadId)
    const exempt = start === "effect" ? undefined : claim.stop?.exempt(threadId, root)
    if (ordinary && root.held && !(yield* exempt ?? Effect.succeed(false))) {
      return "held" as const
    }
    if (root.scriptHolder !== null && root.scriptHolder !== claim.holder) {
      return "foreign" as const
    }
    const obligation = sql`SELECT 1 FROM threads t WHERE t.id = ${threadId} AND ${sql.literal(startObligation("t"))}`
    const obliged = start === "obliged" || (start === "start" && (yield* obligation).length > 0)
    yield* sql`UPDATE threads SET run_state = ${next.state}, run_reason = NULL, run_since = ${next.since},
        holder_id = ${claim.holder}, flow_id = ${claim.flowId}
        WHERE id = ${threadId}`
    claim.selected?.(root)
    return obliged ? ("start" as const) : true
  })

// The tree reads of the service: the root a claim would read, a stop's hold, the obligations a scan may start, and the
// one snapshot that the busy and quiet checks read.
export const treeQueries = ({ sql }: Database) => {
  // Server rule 23: an obligation a scan may start.
  const startable = (holder: string | undefined) =>
    sql`${resting(sql, holder)} AND ${sql.literal(startObligation("t"))}`

  return {
    holdTrees: holdTrees(sql),
    treeRoot: treeRoot(sql),

    // A quiet tree can still have non-waking entries or failed deliveries. A one-shot
    // invocation cannot leave either for another sender to recover.
    treeHasQueue: Effect.fn("RunStore.treeHasQueue")(
      (rootId: string) =>
        Effect.map(
          sql`SELECT 1 FROM queue q JOIN threads t ON t.id = q.thread_id
          WHERE t.root_id = ${rootId} AND t.terminated_at IS NULL LIMIT 1`,
          (rows) => rows.length > 0,
        ),
      unyielding,
    ),

    // The threads that hold a start obligation and no live run, in the tree that holds threadId, or with null in the
    // whole file (server rule 22). The file's read starts from the partial indexes of pending woken entries and of
    // unstarted children, so it costs what is pending. Neither returns a held tree, nor another holder's scripted one.
    treeObligations: Effect.fn("RunStore.treeObligations")(
      (threadId: string | null, holder?: string) =>
        Effect.map(
          threadId === null
            ? sql<{ id: string }>`SELECT t.id FROM threads t WHERE t.id IN (
                SELECT thread_id FROM queue INDEXED BY queue_woken WHERE disposition = 'pending' AND wake = 1
                UNION SELECT id FROM threads INDEXED BY threads_unstarted
                WHERE parent_id IS NOT NULL AND initialized_at IS NULL AND terminated_at IS NULL
                  AND start_failed_at IS NULL)
              AND ${startable(holder)}`
            : sql<{ id: string }>`WITH RECURSIVE tree(id) AS (SELECT root_id FROM threads WHERE id = ${threadId}
                UNION SELECT t.id FROM threads t JOIN tree ON t.parent_id = tree.id)
              SELECT t.id FROM tree JOIN threads t ON t.id = tree.id WHERE ${startable(holder)}`,
          (rows) => rows.map((row) => row.id),
        ),
      unyielding,
    ),

    // Ownership decision 5: the addressed thread and its live descendants are busy while one runs in any process or
    // holds a start obligation. One snapshot counts both and reads whether the tree is held (server rule 23), which
    // suspends the obligations it counts. The walk follows every parent_id link, so a terminated thread still connects
    // its descendants, and only the counts leave terminated threads out. Server rule 40: a due effect is pending work as
    // an obligation is, and one not yet due is not.
    subtreeBusy: Effect.fn("RunStore.subtreeBusy")(
      function* (threadId: string) {
        const now = yield* nowMicros
        interface Busy {
          running: number
          waiting: number
          held: number | null
        }
        const [row] = yield* sql<Busy>`WITH RECURSIVE tree(id) AS (SELECT id FROM threads WHERE id = ${threadId}
            UNION SELECT t.id FROM threads t JOIN tree ON t.parent_id = tree.id)
          SELECT coalesce(sum(t.terminated_at IS NULL AND t.run_state = 'running'), 0) AS running,
            coalesce(sum(t.run_state <> 'running'
              AND (${sql.literal(startObligation("t"))} OR ${pendingEffect(sql, now)})), 0) AS waiting,
            (SELECT r.work_held FROM threads s JOIN threads r ON r.id = s.root_id WHERE s.id = ${threadId}) AS held
          FROM tree JOIN threads t ON t.id = tree.id`
        return { running: row?.running ?? 0, waiting: row?.waiting ?? 0, held: row?.held === 1 }
      },
      sql.withTransaction,
      Effect.provideService(BeginTransaction, "BEGIN"),
      unyielding,
    ),
  }
}

type ClaimRun = ReturnType<typeof claiming>

// The claims of the service, each of which starts its thread through claimRun in its own transaction.
export const claims = ({ sql, selectRun, runRows, fence }: Database, claimRun: ClaimRun) => ({
  claim: Effect.fn("RunStore.claim")(
    function* (threadId: string, claim: Claim, after?: { seq: number; flowId: string | null } | { watermark: number }) {
      if (after && "seq" in after) {
        const [eligible] = yield* sql`SELECT 1 FROM waiting_senders WHERE seq = ${after.seq}
          AND settled_flow IS ${after.flowId} AND finished = 0`
        if (!eligible) {
          return false
        }
      }
      const [row] = yield* runRows(threadId)
      if (row === undefined) {
        return false
      }
      if (row.deleting_at !== null) {
        return yield* new ThreadDeleting({ threadId, deletingAt: row.deleting_at })
      }
      if (row.terminated_at !== null) {
        return false
      }
      return (
        (yield* hasPending(sql, threadId, after && "watermark" in after ? after.watermark : 0)) &&
        (yield* claimRun(threadId, row, claim, yield* nowMicros, "start"))
      )
    },
    sql.withTransaction,
    unyielding,
  ),

  claimDirect: Effect.fn("RunStore.claimDirect")(
    function* (threadId: string, claim: Claim, origin: WriteOrigin = external) {
      const row = yield* selectRun(threadId)
      const refusal = yield* fence(threadId, row, origin)
      if (refusal) {
        return yield* refusal
      }
      if ((yield* claimRun(threadId, row, claim, yield* nowMicros, "direct")) !== true) {
        return yield* new ThreadBusy({ threadId })
      }
      const [last] = yield* sql<{
        watermark: number
      }>`SELECT coalesce(max(seq), 0) AS watermark FROM queue WHERE ${pendingIn(sql, threadId)}`
      return last?.watermark ?? 0
    },
    sql.withTransaction,
    unyielding,
  ),

  // Ownership decision 6: claims a thread that is at rest and holds a start obligation, which this read proves.
  claimStart: Effect.fn("RunStore.claimStart")(
    function* (threadId: string, claim: Claim) {
      const [row] = yield* sql<RunRow>`SELECT ${sql.literal(runColumns)} FROM threads t
        WHERE t.id = ${threadId} AND t.run_state <> 'running' AND ${sql.literal(startObligation("t"))}`
      return row !== undefined && (yield* claimRun(threadId, row, claim, yield* nowMicros, "obliged"))
    },
    sql.withTransaction,
    unyielding,
  ),
})
