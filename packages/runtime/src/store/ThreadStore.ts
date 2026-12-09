import { Clock, Context, Data, Effect, Predicate, Semaphore } from "effect"
import type { SqlClient } from "effect/sql/SqlClient"
import { isSqlError } from "effect/sql/SqlError"
import { classifiedOf, classify } from "#runtime/store/classified.ts"
import { fullSetOf, json, nowMicros, refuseHeld, requireThread, unyielding } from "#runtime/store/database.ts"
import type { Database } from "#runtime/store/database.ts"
import { endRequests } from "#runtime/store/env-requests.ts"
import { HandleExpired, KeyNotWellFormed, loneSurrogate } from "#runtime/store/model.ts"
import type { NewThread, Thread, ThreadEnv, WriteOrigin } from "#runtime/store/model.ts"
import { stored, text, textColumn, threadColumns, toThread } from "#runtime/store/schema.ts"
import type { ThreadRow } from "#runtime/store/schema.ts"
import { envRows, sealEnv } from "#runtime/store/sealed.ts"

// A key-value write. A crossing's key and value are checked after the fence, with no yield before the commit, so the check
// reads the full set as it is at that moment (design note rules C17 and C36, review finding 2).
const valueWrite =
  ({ sql, selectRun, fence }: Database) =>
  (threadId: string, key: string, value: unknown, origin: WriteOrigin) =>
    Effect.gen(function* () {
      if (loneSurrogate.test(key)) {
        return yield* new KeyNotWellFormed({ key })
      }
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const serialized = Predicate.isNullish(value)
            ? null
            : yield* json(`the value of key ${JSON.stringify(key)}`, value)
          const refusal = yield* fence(threadId, yield* selectRun(threadId), origin)
          if (refusal) {
            return yield* refusal
          }
          yield* refuseHeld(sql, origin, Effect.succeed([key, value]))
          if (serialized === null) {
            yield* sql`DELETE FROM kv WHERE thread_id = ${threadId} AND key = ${key}`
          } else {
            yield* sql`
              INSERT INTO kv ${sql.insert({ thread_id: threadId, key, value: serialized })}
              ON CONFLICT (thread_id, key) DO UPDATE SET value = excluded.value`
          }
          // Review finding 7: a deadline can elapse during the write, so expiry is checked last, before the commit.
          if (origin.kind === "handle" && origin.expired()) {
            return yield* new HandleExpired()
          }
        }),
      )
    }).pipe(unyielding, Effect.withSpan("ThreadStore.setValue"))

// Design note rule 48 and decision D7: what the setEnv walk needs from the definitions, read outside the write lock. The
// walk stops at a declarer and below it, and refuses the whole write at a reached agent whose graph does not resolve.
export interface Inheritance {
  readonly declarers: readonly string[]
  readonly problem: (agentId: string) => string | undefined
}

class EnvNotInherited extends Data.TaggedError("EnvNotInherited")<{ readonly message: string }> {}

type Written = Pick<ThreadEnv, "name" | "value" | "type"> & { readonly transfer: 0 | 1 }

// One statement finds the live descendants below T that inherit, and each gets its own sealed row (design note rule 32).
// T's own type wins, and a transferred mark on either side stays, so setEnv never strips the protection of rule 47. M4-5
// fix round 2, F1: each descendant's row takes T's id as its origin, since T chose its value.
const inherit = (sql: SqlClient, threadId: string, row: Written, walk: Inheritance) =>
  Effect.gen(function* () {
    const reached = yield* sql<{ id: string; agent_id: string | Uint8Array }>`
      WITH RECURSIVE walk(id) AS (SELECT ${threadId} UNION ALL SELECT t.id FROM threads t JOIN walk ON t.parent_id = walk.id
        WHERE t.terminated_at IS NULL AND t.agent_id NOT IN (SELECT value FROM json_each(${JSON.stringify(walk.declarers)})))
      SELECT t.id, ${sql.literal(textColumn("t.agent_id", "agent_id"))} FROM walk JOIN threads t ON t.id = walk.id
      WHERE t.id <> ${threadId}`
    for (const { agent_id } of reached) {
      const problem = walk.problem(text(agent_id))
      if (problem !== undefined) {
        return yield* new EnvNotInherited({ message: problem })
      }
    }
    for (const { id } of reached) {
      yield* sql`INSERT INTO thread_env (thread_id, name, sealed, type, transfer, origin)
        VALUES (${id}, ${row.name}, ${sealEnv(sql, id, row.name, row.value)}, ${row.type}, ${row.transfer}, ${threadId})
        ON CONFLICT (thread_id, name) DO UPDATE SET sealed = excluded.sealed, type = excluded.type,
          transfer = max(thread_env.transfer, excluded.transfer), origin = excluded.origin`
    }
  })

// Server rule 20: a create that reaches its request's deadline commits nothing.
class CreateLate extends Data.TaggedError("CreateLate") {}

const past = (deadline: bigint | undefined) =>
  Effect.map(Clock.monotonicTimeNanos, (now) => deadline !== undefined && now >= deadline)

// Rule 20: BEGIN IMMEDIATE waits for the write lock no longer than the deadline. The busy wait is synchronous, so no
// timer could end it sooner. A per-connection semaphore serializes deadlined inserts and acquireUseRelease restores
// PRAGMA busy_timeout uninterruptibly, so overlapping creates can never read or leave a shortened timeout.
const lockedBefore =
  (sql: SqlClient, busyLock: Semaphore.Semaphore, deadline: bigint | undefined) =>
  <A, E, R>(transaction: Effect.Effect<A, E, R>) =>
    deadline === undefined
      ? transaction
      : busyLock.withPermits(1)(
          Effect.acquireUseRelease(
            Effect.gen(function* () {
              const left = Number((deadline - (yield* Clock.monotonicTimeNanos)) / 1_000_000n)
              if (left <= 0) {
                return yield* new CreateLate()
              }
              const [{ timeout } = { timeout: 5000 }] = yield* sql<{ timeout: number }>`PRAGMA busy_timeout`
              yield* sql.unsafe(`PRAGMA busy_timeout = ${Math.max(0, Math.min(timeout, left))}`)
              return timeout
            }),
            () =>
              transaction.pipe(
                Effect.catchIf(
                  (error) => isSqlError(error) && error.reason._tag === "LockTimeoutError",
                  (error) => Effect.flatMap(past(deadline), (late) => Effect.fail(late ? new CreateLate() : error)),
                ),
              ),
            (timeout) => Effect.ignore(sql.unsafe(`PRAGMA busy_timeout = ${timeout}`)),
          ),
        )

// Rule 61 and R2: within runs in the creation's transaction, so the immediate tree commits with the thread or not at
// all.
const threadInsert = ({ sql, selectRun, threadRows }: Database) => {
  const busyLock = Semaphore.makeUnsafe(1)
  const insert = Effect.fn("ThreadStore.createThread")(function* <E = never, R = never>(
    thread: NewThread,
    within?: (sql: SqlClient, threadId: string) => Effect.Effect<void, E, R>,
  ) {
    if (Predicate.isNotNullish(thread.parentId)) {
      yield* selectRun(thread.parentId)
    }
    const row = {
      id: crypto.randomUUID(),
      agent_id: stored(thread.agentId),
      parent_id: thread.parentId ?? null,
      arguments: yield* json("the thread arguments", thread.arguments ?? {}),
      created_at: yield* nowMicros,
      owner: thread.owner ?? null,
      tags: JSON.stringify(thread.tags ?? []),
    }
    yield* sql`INSERT INTO threads ${sql.insert(row)}`
    // M5-3's carried note: RETURNING runs before the threads_owner trigger, so the row is read after it.
    const created = toThread(yield* requireThread(row.id, yield* threadRows<ThreadRow>(row.id, threadColumns)))
    // Client API design note rule 14: the request's env is sealed and typed secret, before any immediate child.
    for (const [name, value] of Object.entries(thread.env ?? {})) {
      yield* sql`INSERT INTO thread_env (thread_id, name, sealed, type, origin)
          VALUES (${row.id}, ${name}, ${sealEnv(sql, row.id, name, stored(value))}, 'secret', ${row.id})`
    }
    if (within) {
      yield* within(sql, created.id)
    }
    // Rule 20: the deadline can pass while the tree is written, so it is checked last, before the commit.
    if (yield* past(thread.deadline)) {
      return yield* new CreateLate()
    }
    return created
  }, sql.withTransaction)
  return <E = never, R = never>(
    thread: NewThread,
    within?: (sql: SqlClient, threadId: string) => Effect.Effect<void, E, R>,
  ) => unyielding(lockedBefore(sql, busyLock, thread.deadline)(insert(thread, within)))
}

// Rule 48: a write of the thread's own row, then of every live descendant the walk reaches, in one transaction.
const envWrite = ({ sql, selectRun, fence }: Database) =>
  Effect.fn("ThreadStore.setEnv")(
    function* (
      threadId: string,
      name: string,
      input: string,
      type: ThreadEnv["type"] | undefined,
      origin: WriteOrigin,
      walk?: Inheritance,
    ) {
      if (loneSurrogate.test(name)) {
        return yield* new KeyNotWellFormed({ key: name })
      }
      const refusal = yield* fence(threadId, yield* selectRun(threadId), origin)
      if (refusal) {
        return yield* refusal
      }
      // Rule C22: a crossing's name is an identifier, and its value is data only when the row is stored as text. R2: the
      // full set is checked before any row changes, because this write may replace the row that classifies the value. R3:
      // the value is checked as the store keeps it.
      const value = stored(input)
      const storedType = Effect.map(
        sql<Pick<Written, "type">>`SELECT type FROM thread_env WHERE thread_id = ${threadId} AND name = ${name}`,
        ([existing]) => type ?? existing?.type ?? "secret",
      )
      yield* refuseHeld(
        sql,
        origin,
        Effect.map(storedType, (stores) => (stores === "text" ? [name, value] : [name])),
      )
      const rows = yield* sql<Pick<Written, "type" | "transfer">>`
        INSERT INTO thread_env (thread_id, name, sealed, type, origin)
        VALUES (${threadId}, ${name}, ${sealEnv(sql, threadId, name, value)}, ${type ?? "secret"}, ${threadId})
        ON CONFLICT (thread_id, name) DO UPDATE SET sealed = excluded.sealed, type = coalesce(${type ?? null}, thread_env.type),
          origin = excluded.origin
        RETURNING type, transfer`
      const row = { name, value, ...(yield* requireThread(threadId, rows)) }
      if (walk) {
        yield* inherit(sql, threadId, row, walk)
      }
      // Fix round 2, R6: marks a value that a crossing's full set classifies once the rows are written. Only an env row
      // classifies, so this is the one relayed write whose stored value can join the full set.
      const classified = (yield* fullSetOf(sql, origin))?.has(value) === true
      // Decision D7: an origin that ended while the tree was written commits nothing.
      const late = yield* fence(threadId, yield* selectRun(threadId), origin)
      if (late) {
        return yield* late
      }
      return { ...row, transfer: row.transfer === 1, origin: threadId, ...(classified && { classified }) }
    },
    sql.withTransaction,
    unyielding,
  )

export const makeThreadStore = (db: Database) => {
  const { sql, threadRows, selectRun, fence } = db
  const readEnv = <A, E>(threadId: string, origin: WriteOrigin | undefined, read: Effect.Effect<A, E>) =>
    origin === undefined
      ? read
      : sql.withTransaction(
          Effect.gen(function* () {
            const refusal = yield* fence(threadId, yield* selectRun(threadId), origin)
            // A terminated thread remains readable at rest. Expired handles and displaced flows cannot read through it.
            if (refusal && refusal._tag !== "ThreadTerminated") {
              return yield* refusal
            }
            return yield* read
          }),
        )

  return {
    transaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => unyielding(sql.withTransaction(effect)),

    createThread: threadInsert(db),

    setAgent: Effect.fn("ThreadStore.setAgent")(
      function* (
        threadId: string,
        agentId: string,
        args: Record<string, unknown>,
        origin: WriteOrigin,
        handoffEntry: Thread["handoffEntry"],
      ) {
        const refusal = yield* fence(threadId, yield* selectRun(threadId), origin)
        if (refusal) {
          return yield* refusal
        }
        const encoded = yield* json("handoff arguments", args)
        const entry = handoffEntry && JSON.stringify(handoffEntry)
        yield* sql`UPDATE threads SET agent_id = ${stored(agentId)}, arguments = ${encoded}, handoff_entry = ${entry}
          WHERE id = ${threadId}`
        // Defect 19: a handoff ends the bootstrap requests the earlier agent left, even one back to the same agent.
        yield* endRequests(sql, threadId)
        // K2 and R4: the origin is checked again last, before the commit.
        const late = yield* fence(threadId, yield* selectRun(threadId), origin)
        if (late) {
          return yield* late
        }
      },
      sql.withTransaction,
      unyielding,
    ),

    // Client API design note rule 21: tags are replaced whole, on a terminated thread as on an open one. The answer is
    // the row as written, so a handoff that changed it since it was read shows. A failure of within, which reads that
    // row in the transaction, rolls the tags back (rule 13).
    setTags: Effect.fn("ThreadStore.setTags")(
      function* <E = never, R = never>(
        threadId: string,
        tags: readonly string[],
        within?: (thread: Thread) => Effect.Effect<void, E, R>,
      ) {
        const rows = yield* sql<ThreadRow>`UPDATE threads SET tags = ${JSON.stringify(tags)}
          WHERE id = ${threadId} AND purged_at IS NULL RETURNING ${sql.literal(threadColumns)}`
        const thread = toThread(yield* requireThread(threadId, rows))
        if (within) {
          yield* within(thread)
        }
        return thread
      },
      sql.withTransaction,
      unyielding,
    ),

    getThread: Effect.fn("ThreadStore.getThread")(function* (threadId: string) {
      return toThread(yield* requireThread(threadId, yield* threadRows<ThreadRow>(threadId, threadColumns)))
    }, unyielding),

    getEnv: Effect.fn("ThreadStore.getEnv")(function* (threadId: string, name: string, origin?: WriteOrigin) {
      if (loneSurrogate.test(name)) {
        return yield* new KeyNotWellFormed({ key: name })
      }
      const [row] = yield* readEnv(threadId, origin, envRows(sql, threadId, name))
      return row
    }, unyielding),

    listEnv: Effect.fn("ThreadStore.listEnv")(function* (threadId: string, origin?: WriteOrigin) {
      return yield* readEnv(threadId, origin, envRows(sql, threadId))
    }, unyielding),

    setEnv: envWrite(db),

    getValue: Effect.fn("ThreadStore.getValue")(function* (threadId: string, key: string) {
      if (loneSurrogate.test(key)) {
        return yield* new KeyNotWellFormed({ key })
      }
      const [row] = yield* sql<{ value: string }>`SELECT value FROM kv WHERE thread_id = ${threadId} AND key = ${key}`
      return row === undefined ? null : (JSON.parse(row.value) as unknown)
    }, unyielding),

    setValue: valueWrite(db),

    // Follow-up items 10 and 16: an admission's classifications, written in its transaction, and the tree's, read by a
    // claim before its run starts.
    classify: (threadId: string, values: ReadonlySet<string>) => unyielding(classify(sql, threadId, values)),
    classified: (threadId: string) => unyielding(Effect.orDie(classifiedOf(sql, threadId))),
  }
}

export class ThreadStore extends Context.Service<ThreadStore, ReturnType<typeof makeThreadStore>>()(
  "spindle/ThreadStore",
) {}
