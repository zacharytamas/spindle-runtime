import { Clock, Context, Data, Effect, Exit, Scheduler, Semaphore } from "effect"
import type { SqlClient } from "effect/sql/SqlClient"
import { isSqlError } from "effect/sql/SqlError"
import { holdsSecret } from "#runtime/execution/redact.ts"
import { toJson } from "#runtime/store/json.ts"
import {
  FlowEnded,
  HandleExpired,
  originFlow,
  SecretInValue,
  ThreadNotFound,
  ThreadTerminated,
  ValueNotJson,
} from "#runtime/store/model.ts"
import type { Chain, QueueEntry, Thread, WriteOrigin } from "#runtime/store/model.ts"
import { callsIn, decodeQueued, queuePayload, runReasonColumn, text, textColumn } from "#runtime/store/schema.ts"
import type { MessageRow, QueueRow, Text, ThreadRow } from "#runtime/store/schema.ts"

export type RunRow = Pick<ThreadRow, "run_state" | "run_since" | "run_reason"> & {
  readonly flow_id: string | null
  readonly revision: number
  readonly terminated_at: number | null
  readonly session_flow: string | null
  readonly session_id: string | null
  readonly start_failed_at: number | null
  readonly deleting_at: number | null
}

export const runColumns = `run_state, run_since, ${runReasonColumn}, flow_id, terminated_at, revision, session_flow, session_id, start_failed_at, deleting_at`

// Client API design note rule 26: a thread a deletion has marked takes no write, no run, and no child.
export class ThreadDeleting extends Data.TaggedError("ThreadDeleting")<{
  readonly threadId: string
  readonly deletingAt: number
}> {
  override get message() {
    return `thread ${this.threadId} is being deleted, so it takes no new message, queued work, execution, or child`
  }
}

// Ownership decision 6: a thread must be started while it holds a pending wake entry, or while it is a child whose
// after_thread_created has not run. A start failure suspends both until the next admission.
export const startObligation = (alias: string) =>
  `(${alias}.terminated_at IS NULL AND ${alias}.start_failed_at IS NULL AND (EXISTS (SELECT 1 FROM queue q
    WHERE q.thread_id = ${alias}.id AND q.disposition = 'pending' AND q.wake = 1)
    OR (${alias}.parent_id IS NOT NULL AND ${alias}.initialized_at IS NULL)))`

// Server rule 40: a thread's effect that is due at now, or that a run claimed, is pending work. M4-4 fix round 1, F3: the
// quiet check and a blocking wait's stall check both count it. Fix round 2, F3: a due effect on a held tree cannot run
// until a human's send, so it is not pending work, and a blocking parent waiting on it gets the stalled outcome.
export const pendingEffect = (sql: SqlClient, now: number, alias = "t") =>
  sql`(${sql.literal(alias)}.terminated_at IS NULL AND EXISTS (SELECT 1 FROM effects e
    WHERE e.thread_id = ${sql.literal(alias)}.id AND (e.flow_id IS NOT NULL OR (e.scheduled_at <= ${now}
      AND NOT EXISTS (SELECT 1 FROM threads r WHERE r.id = ${sql.literal(alias)}.root_id AND r.work_held = 1)))))`

// Server rule 23: a thread at rest that a scan may claim. Its tree is not held, and a tree whose settings name a local
// provider is claimed only by the holder that installed it.
export const resting = (sql: SqlClient, holder: string | undefined) => sql`t.run_state <> 'running'
  AND NOT EXISTS (SELECT 1 FROM threads r WHERE r.id = t.root_id
    AND (r.work_held = 1 OR (r.script_holder IS NOT NULL AND r.script_holder IS NOT ${holder ?? null})))`

// Server rule 20: a request's monotonic deadline, and the error a write bounded by it fails with once it passes.
export interface Deadline<L> {
  readonly at: bigint
  readonly late: () => L
}

export const pastDeadline = (deadline: Deadline<unknown> | undefined) =>
  Effect.map(Clock.monotonicTimeNanos, (now) => deadline !== undefined && now >= deadline.at)

// Rule 20: BEGIN IMMEDIATE waits for the write lock no longer than the deadline. The busy wait is synchronous, so no
// timer could end it sooner. A per-connection semaphore serializes deadlined writes and acquireUseRelease restores
// PRAGMA busy_timeout uninterruptibly, so overlapping writes can never read or leave a shortened timeout. The wait is
// rounded up to whole milliseconds, so a busy wait that times out has reached the deadline.
const bounding = (sql: SqlClient) => {
  const busyLock = Semaphore.makeUnsafe(1)
  return <L>(deadline: Deadline<L> | undefined) =>
    <A, E, R>(transaction: Effect.Effect<A, E, R>) =>
      deadline === undefined
        ? transaction
        : busyLock.withPermits(1)(
            Effect.acquireUseRelease(
              Effect.gen(function* () {
                const left = Number((deadline.at - (yield* Clock.monotonicTimeNanos) + 999_999n) / 1_000_000n)
                if (left <= 0) {
                  return yield* Effect.fail(deadline.late())
                }
                const [{ timeout } = { timeout: 5000 }] = yield* sql<{ timeout: number }>`PRAGMA busy_timeout`
                yield* sql.unsafe(`PRAGMA busy_timeout = ${Math.min(timeout, left)}`)
                return timeout
              }),
              () =>
                transaction.pipe(
                  Effect.catchIf(
                    (error) => isSqlError(error) && error.reason._tag === "LockTimeoutError",
                    (error) =>
                      Effect.flatMap(pastDeadline(deadline), (late) => Effect.fail(late ? deadline.late() : error)),
                  ),
                ),
              (timeout) => Effect.ignore(sql.unsafe(`PRAGMA busy_timeout = ${timeout}`)),
            ),
          )
}

// A synchronous queueTool call must find the shared connection free between fiber turns.
export const unyielding = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.provideService(effect, Scheduler.PreventSchedulerYield, true)

// Design note rule 29: every store transaction marks the fiber it runs in, so a configuration read knows it is inside
// one whatever services its caller holds. The mark closes at the end of the transaction, so a handle made inside it
// and called later reads as any other caller does (audit fix round 1, P1).
interface Mark {
  open: boolean
}
const StoreTransaction = Context.Reference<Mark | undefined>("spindle/StoreTransaction", {
  defaultValue: () => undefined,
})

export const inStoreTransaction = Effect.map(StoreTransaction, (mark) => mark?.open === true)

// Client API design note rule 34: what tells the stream hub that an outer store transaction on this client committed.
// newest reads the last frame captured, as the transaction's last statement. closing gets that number before the commit,
// because another fiber can read the committed rows before this one resumes, and returns what takes the outcome.
export interface CommitWatch {
  readonly newest: Effect.Effect<number>
  readonly closing: (newest: number) => (committed: boolean) => void
}
const commitWatches = new WeakMap<SqlClient, CommitWatch>()
export const onCommit = (sql: SqlClient, watch: CommitWatch) => {
  commitWatches.set(sql, watch)
}

// The client every store holds: its withTransaction sets the mark. A nested transaction keeps the outer mark.
export const marked = (sql: SqlClient): SqlClient => {
  const withTransaction = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.flatMap(StoreTransaction, (mark) => {
      if (mark?.open) {
        return sql.withTransaction(effect)
      }
      const opened: Mark = { open: true }
      const watch = commitWatches.get(sql)
      let settle: ((committed: boolean) => void) | undefined
      const last = watch
        ? Effect.map(watch.newest, (newest) => {
            settle = watch.closing(newest)
          })
        : Effect.void
      return Effect.ensuring(
        sql.withTransaction(Effect.provideService(Effect.tap(effect, last), StoreTransaction, opened)),
        Effect.sync(() => {
          opened.open = false
        }),
      ).pipe(Effect.onExit((exit) => Effect.sync(() => settle?.(Exit.isSuccess(exit)))))
    })
  const afterCommit: SqlClient["afterCommit"] = (effect) =>
    sql.afterCommit(Effect.provideService(effect, StoreTransaction, undefined))
  return new Proxy(sql, {
    get(target, key, receiver) {
      switch (key) {
        case "safe": {
          return receiver
        }
        case "withTransaction": {
          return withTransaction
        }
        case "afterCommit": {
          return afterCommit
        }
        default: {
          return Reflect.get(target, key, receiver)
        }
      }
    },
  })
}

export const nowMicros = Effect.map(Clock.currentTimeNanos, (nanos) => Number(nanos / 1000n))

export const json = (field: string, value: unknown): Effect.Effect<string, ValueNotJson> =>
  Effect.suspend(() => {
    const encoded = toJson(value)
    return typeof encoded === "string" ? Effect.succeed(encoded) : Effect.fail(new ValueNotJson({ field, ...encoded }))
  })

export const first = <A, E>(rows: readonly A[], missing: () => E): Effect.Effect<A, E> =>
  rows[0] === undefined ? Effect.fail(missing()) : Effect.succeed(rows[0])

// Client API design note decision 3 amends M1-6 decision 9 for the client's message delete alone: an external delete
// commits on a terminated thread. A handle's delete, an update, and a value write stay refused.
export type Operation = "insert" | "delete"

export const authorize = (
  threadId: string,
  row: { flow_id: string | null; terminated_at: number | null; deleting_at?: number | null },
  origin: WriteOrigin,
  operation?: Operation,
) => {
  const flowId = originFlow(origin)
  if (flowId !== null && row.flow_id !== flowId) {
    return new FlowEnded({
      threadId,
      flowId,
      why: row.terminated_at === null ? "superseded" : "terminated",
    })
  }
  if (origin.kind === "handle" && origin.expired()) {
    return new HandleExpired()
  }
  // Client API design note rule 26: a mark terminates its set in the same transaction, so a marked thread answers as a
  // terminated one, except that it takes none of the writes a terminated thread still takes.
  const deleting = row.deleting_at ?? null
  if (
    row.terminated_at !== null &&
    (deleting !== null ||
      !(
        (operation === "insert" && origin.kind === "handle" && origin.terminated === row.terminated_at) ||
        (operation === "delete" && origin.kind === "external")
      ))
  ) {
    return new ThreadTerminated({ threadId, terminated: row.terminated_at })
  }
  if (deleting !== null) {
    return new ThreadDeleting({ threadId, deletingAt: deleting })
  }
}
// Design note rule C41: a thread's identity, its agent and the handoff entry that scoped what its agent declares.
export interface Identity {
  readonly agentId: string
  readonly handoffEntry: Thread["handoffEntry"]
}

// The threads of a crossing: every thread its chain names, and the target.
export const crossingThreads = (threadId: string, chain: Chain) => [
  ...new Set([...chain.map((link) => link.threadId), threadId]),
]

// Rule C41: the identity of each thread, read in the caller's transaction.
export const identitiesAt = (sql: SqlClient, threadIds: readonly string[]) =>
  Effect.map(
    sql<{ id: string; agent_id: Text; handoff_entry: string | null }>`SELECT id, ${sql.literal(textColumn("agent_id"))},
      handoff_entry FROM threads WHERE ${sql.in("id", threadIds)}`,
    (rows) =>
      new Map(
        rows.map((row): [string, Identity] => [
          row.id,
          {
            agentId: text(row.agent_id),
            handoffEntry: row.handoff_entry === null ? null : JSON.parse(row.handoff_entry),
          },
        ]),
      ),
  )

// Design note rule C36: the full set of a write through a relayed handle, read in the caller's transaction. Undefined for
// any other write.
export const fullSetOf = (sql: SqlClient, origin: WriteOrigin) =>
  origin.kind === "handle" && origin.fullSet ? origin.fullSet(sql) : Effect.undefined

// Rule C36: a crossing's identifiers and data are refused, never redacted, when a string or key holds a value of the full
// set. The data is built only for a crossing, so another write reads nothing more.
export const refuseHeld = <E>(sql: SqlClient, origin: WriteOrigin, data: Effect.Effect<readonly unknown[], E>) =>
  origin.kind === "handle" && origin.fullSet
    ? Effect.flatMap(Effect.zip(origin.fullSet(sql), data), ([full, items]) =>
        holdsSecret(full, items) ? Effect.fail(new SecretInValue()) : Effect.void,
      )
    : Effect.void

export const requireThread = <A>(threadId: string, rows: readonly A[]) =>
  first(rows, () => new ThreadNotFound({ threadId }))

export const pendingIn = (sql: SqlClient, threadId: string) => sql`disposition = 'pending' AND thread_id = ${threadId}`
export const queueHead = (sql: SqlClient, threadId: string) =>
  sql<QueueRow>`SELECT seq, kind, payload, queued_at, message_id FROM queue WHERE ${pendingIn(sql, threadId)}
    ORDER BY seq LIMIT 1`
export const hasPending = (sql: SqlClient, threadId: string, watermark = 0) =>
  Effect.map(
    sql`SELECT 1 FROM queue WHERE ${pendingIn(sql, threadId)} AND seq > ${watermark} LIMIT 1`,
    (rows) => rows.length > 0,
  )

// The one insert of a queue row, a Database helper and never a store member (store/unfenced.test.ts). Ownership decision
// 7: a new entry lets a thread whose start failed try again, so a delivery to a parent whose start failed does too.
const enqueue = (sql: SqlClient) => (threadId: string, entry: QueueEntry, wake: boolean, now: number) =>
  Effect.gen(function* () {
    yield* sql`UPDATE threads SET start_failed_at = NULL WHERE id = ${threadId} AND start_failed_at IS NOT NULL`
    const payload = yield* json("the queue entry", queuePayload(entry))
    // Rule 23: a client send's entry reserves its message id, which the unique index keeps from every other entry.
    const message_id = entry.kind === "message" ? (entry.messageId ?? null) : null
    const row = { thread_id: threadId, kind: entry.kind, payload, queued_at: now, wake: Number(wake), message_id }
    const rows =
      yield* sql<QueueRow>`INSERT INTO queue ${sql.insert(row)} RETURNING seq, kind, payload, queued_at, message_id`
    const queued = decodeQueued(yield* requireThread(threadId, rows))
    if (!queued) {
      return yield* Effect.die(new Error("Invalid queued payload"))
    }
    return queued
  })

export const database = (sql: SqlClient) => {
  const threadRows = <A extends object>(threadId: string, columns: string) =>
    sql<A>`SELECT ${sql.literal(columns)} FROM threads WHERE id = ${threadId}`
  const runRows = (threadId: string) => threadRows<RunRow>(threadId, runColumns)
  const selectRun = (threadId: string) => Effect.flatMap(runRows(threadId), (rows) => requireThread(threadId, rows))
  // Node truncates TEXT at a NUL. Compare the complete stored identifiers on both drivers.
  const openCalls = (caller: { seq: number; tool_calls: MessageRow["tool_calls"] }) =>
    Effect.gen(function* () {
      const answered = yield* sql<{
        id: Uint8Array
      }>`SELECT CAST(tool_call_id AS BLOB) AS id FROM messages WHERE caller_seq = ${caller.seq}`
      const ids = new Set(answered.map((row) => text(row.id)))
      return callsIn(caller.tool_calls ?? "[]").filter((call) => !ids.has(call.id))
    })
  const deliveryCursor = (side: "a" | "b") => sql(side === "a" ? "side_a_delivered_seq" : "side_b_delivered_seq")
  // Design note rule 27: a relayed write commits only while every origin of its chain still holds. A link's thread may
  // be terminated, because the write targets another thread. Review finding 7: a terminated target still has its chain
  // checked, so a read gate that lets a terminated thread be read cannot skip a link that has ended. Rule C30: a link
  // whose flow no longer holds its thread is the caller's expiry, never the target's loss.
  const fence = (
    threadId: string,
    row: { flow_id: string | null; terminated_at: number | null; deleting_at?: number | null },
    origin: WriteOrigin,
    operation?: Operation,
  ) =>
    Effect.gen(function* () {
      const refusal = authorize(threadId, row, origin, operation)
      if ((refusal && refusal._tag !== "ThreadTerminated") || origin.kind !== "handle") {
        return refusal
      }
      for (const link of origin.chain ?? []) {
        const flowId = originFlow(link.origin)
        if (flowId !== null || link.guards) {
          const [held] = yield* sql<{
            flow_id: string | null
            terminated_at: number | null
          }>`SELECT flow_id, terminated_at FROM threads WHERE id = ${link.threadId}`
          if (flowId !== null && held?.flow_id !== flowId) {
            return new HandleExpired()
          }
          // Fix round 1, S2: a guard link ends when its thread's termination no longer meets the member's condition.
          if (
            link.guards &&
            held &&
            authorize(link.threadId, held, link.origin, link.guards === "insert" ? "insert" : undefined)
          ) {
            return new HandleExpired()
          }
        }
        if (link.origin.kind === "handle" && link.origin.expired()) {
          return new HandleExpired()
        }
      }
      return refusal
    })
  // Design note rule 2: the transaction that takes an entry for a run opens a session when none is open, and records
  // that this run took part. Called before the take's insert, so the next sequence is still above every message.
  const takePart = (threadId: string, flowId: string) =>
    Effect.gen(function* () {
      yield* sql`UPDATE subagents SET status_text = NULL
        WHERE reference = ${threadId} AND EXISTS (SELECT 1 FROM threads WHERE id = ${threadId} AND session_id IS NULL)`
      yield* sql`UPDATE threads SET session_id = coalesce(session_id, ${crypto.randomUUID()}),
        session_seq = CASE WHEN session_id IS NULL
          THEN (SELECT coalesce(max(seq), 0) + 1 FROM messages WHERE thread_id = ${threadId}) ELSE session_seq END,
        session_flow = ${flowId}, session_due = NULL
        WHERE id = ${threadId}`
    })
  const bounded = bounding(sql)
  return {
    deliveryCursor,
    sql,
    threadRows,
    runRows,
    selectRun,
    openCalls,
    fence,
    takePart,
    enqueue: enqueue(sql),
    bounded,
  }
}
export type Database = ReturnType<typeof database>
