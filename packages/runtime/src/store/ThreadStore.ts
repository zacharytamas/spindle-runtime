import { Context, Data, Effect } from "effect"
import type { SqlClient } from "effect/sql/SqlClient"
import {
  type Database,
  fullSetOf,
  json,
  nowMicros,
  refuseHeld,
  requireThread,
  unyielding,
} from "#runtime/store/database.ts"
import {
  HandleExpired,
  KeyNotWellFormed,
  type NewThread,
  type Thread,
  type ThreadEnv,
  type WriteOrigin,
} from "#runtime/store/model.ts"
import {
  stored,
  type ThreadEnvRow,
  type ThreadRow,
  text,
  textColumn,
  threadColumns,
  threadEnvColumns,
  toThread,
  toThreadEnv,
} from "#runtime/store/schema.ts"

// A lone surrogate has no UTF-8 encoding and would collide with a different SQLite key.
const loneSurrogate = /[\uD800-\uDFFF]/u

// A key-value write. A crossing's key and value are checked after the fence, with no yield before the commit, so the check
// reads the full set as it is at that moment (design note rules C17 and C36, review finding 2).
const valueWrite =
  ({ sql, selectRun, fence }: Database) =>
  (threadId: string, key: string, value: unknown, origin: WriteOrigin) =>
    Effect.gen(function* () {
      if (loneSurrogate.test(key)) return yield* new KeyNotWellFormed({ key })
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const text = value == null ? null : yield* json(`the value of key ${JSON.stringify(key)}`, value)
          const refusal = yield* fence(threadId, yield* selectRun(threadId), origin)
          if (refusal) return yield* refusal
          yield* refuseHeld(sql, origin, Effect.succeed([key, value]))
          if (text === null) yield* sql`DELETE FROM kv WHERE thread_id = ${threadId} AND key = ${key}`
          else
            yield* sql`
              INSERT INTO kv ${sql.insert({ thread_id: threadId, key, value: text })}
              ON CONFLICT (thread_id, key) DO UPDATE SET value = excluded.value`
          // Review finding 7: a deadline can elapse during the write, so expiry is checked last, before the commit.
          if (origin.kind === "handle" && origin.expired()) return yield* new HandleExpired()
        }),
      )
    }).pipe(unyielding, Effect.withSpan("ThreadStore.setValue"))

// Design note rule 48 and decision D7: what the setEnv walk needs from the definitions, read outside the write lock. The
// walk stops at a declarer and below it, and refuses the whole write at a reached agent whose graph does not resolve.
export interface Inheritance {
  readonly declarers: ReadonlyArray<string>
  readonly problem: (agentId: string) => string | undefined
}

class EnvNotInherited extends Data.TaggedError("EnvNotInherited")<{ readonly message: string }> {}

type Written = Pick<ThreadEnv, "name" | "value" | "type"> & { readonly transfer: 0 | 1 }

// One statement finds the live descendants below T that inherit, and one writes them all. T's own type wins, and a
// transferred mark on either side stays, so setEnv never strips the protection of rule 47.
const inherit = (sql: SqlClient, threadId: string, row: Written, walk: Inheritance) =>
  Effect.gen(function* () {
    const reached = yield* sql<{ id: string; agent_id: string | Uint8Array }>`
      WITH RECURSIVE walk(id) AS (SELECT ${threadId} UNION ALL SELECT t.id FROM threads t JOIN walk ON t.parent_id = walk.id
        WHERE t.terminated_at IS NULL AND t.agent_id NOT IN (SELECT value FROM json_each(${JSON.stringify(walk.declarers)})))
      SELECT t.id, ${sql.literal(textColumn("t.agent_id", "agent_id"))} FROM walk JOIN threads t ON t.id = walk.id
      WHERE t.id <> ${threadId}`
    for (const { agent_id } of reached) {
      const problem = walk.problem(text(agent_id))
      if (problem !== undefined) return yield* new EnvNotInherited({ message: problem })
    }
    if (reached.length === 0) return
    yield* sql`INSERT INTO thread_env (thread_id, name, value, type, transfer)
      SELECT value, ${row.name}, ${row.value}, ${row.type}, ${row.transfer}
      FROM json_each(${JSON.stringify(reached.map((descendant) => descendant.id))}) WHERE true
      ON CONFLICT (thread_id, name) DO UPDATE SET value = excluded.value, type = excluded.type,
        transfer = max(thread_env.transfer, excluded.transfer)`
  })

// Rule 61 and R2: within runs in the creation's transaction, so the immediate tree commits with the thread or not at
// all.
const threadInsert = ({ sql, selectRun }: Database) =>
  Effect.fn("ThreadStore.createThread")(
    function* <E = never, R = never>(
      thread: NewThread,
      within?: (sql: SqlClient, threadId: string) => Effect.Effect<void, E, R>,
    ) {
      if (thread.parentId != null) yield* selectRun(thread.parentId)
      const row = {
        id: crypto.randomUUID(),
        agent_id: stored(thread.agentId),
        parent_id: thread.parentId ?? null,
        arguments: yield* json("the thread arguments", thread.arguments ?? {}),
        created_at: yield* nowMicros,
      }
      const inserted =
        yield* sql<ThreadRow>`INSERT INTO threads ${sql.insert(row)} RETURNING ${sql.literal(threadColumns)}`
      const created = toThread(yield* requireThread(row.id, inserted))
      if (within) yield* within(sql, created.id)
      return created
    },
    sql.withTransaction,
    unyielding,
  )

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
      if (loneSurrogate.test(name)) return yield* new KeyNotWellFormed({ key: name })
      const refusal = yield* fence(threadId, yield* selectRun(threadId), origin)
      if (refusal) return yield* refusal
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
        INSERT INTO thread_env (thread_id, name, value, type) VALUES (${threadId}, ${name}, ${value}, ${type ?? "secret"})
        ON CONFLICT (thread_id, name) DO UPDATE SET value = excluded.value, type = coalesce(${type ?? null}, thread_env.type)
        RETURNING type, transfer`
      const row = { name, value, ...(yield* requireThread(threadId, rows)) }
      if (walk) yield* inherit(sql, threadId, row, walk)
      // Fix round 2, R6: marks a value that a crossing's full set classifies once the rows are written. Only an env row
      // classifies, so this is the one relayed write whose stored value can join the full set.
      const classified = (yield* fullSetOf(sql, origin))?.has(value) === true
      // Decision D7: an origin that ended while the tree was written commits nothing.
      const late = yield* fence(threadId, yield* selectRun(threadId), origin)
      if (late) return yield* late
      return { ...row, transfer: row.transfer === 1, ...(classified && { classified }) }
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
            if (refusal && refusal._tag !== "ThreadTerminated") return yield* refusal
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
        if (refusal) return yield* refusal
        const encoded = yield* json("handoff arguments", args)
        const entry = handoffEntry && JSON.stringify(handoffEntry)
        yield* sql`UPDATE threads SET agent_id = ${stored(agentId)}, arguments = ${encoded}, handoff_entry = ${entry}
          WHERE id = ${threadId}`
        // K2 and R4: the origin is checked again last, before the commit.
        const late = yield* fence(threadId, yield* selectRun(threadId), origin)
        if (late) return yield* late
      },
      sql.withTransaction,
      unyielding,
    ),

    getThread: Effect.fn("ThreadStore.getThread")(function* (threadId: string) {
      return toThread(yield* requireThread(threadId, yield* threadRows<ThreadRow>(threadId, threadColumns)))
    }, unyielding),

    getEnv: Effect.fn("ThreadStore.getEnv")(function* (threadId: string, name: string, origin?: WriteOrigin) {
      if (loneSurrogate.test(name)) return yield* new KeyNotWellFormed({ key: name })
      const [row] = yield* readEnv(
        threadId,
        origin,
        sql<ThreadEnvRow>`SELECT ${sql.literal(threadEnvColumns)} FROM thread_env
        WHERE thread_id = ${threadId} AND name = ${name}`,
      )
      return row && toThreadEnv(row)
    }, unyielding),

    listEnv: Effect.fn("ThreadStore.listEnv")(function* (threadId: string, origin?: WriteOrigin) {
      const rows = yield* readEnv(
        threadId,
        origin,
        sql<ThreadEnvRow>`SELECT ${sql.literal(threadEnvColumns)} FROM thread_env
        WHERE thread_id = ${threadId} ORDER BY name`,
      )
      return rows.map(toThreadEnv)
    }, unyielding),

    setEnv: envWrite(db),

    getValue: Effect.fn("ThreadStore.getValue")(function* (threadId: string, key: string) {
      if (loneSurrogate.test(key)) return yield* new KeyNotWellFormed({ key })
      const [row] = yield* sql<{ value: string }>`SELECT value FROM kv WHERE thread_id = ${threadId} AND key = ${key}`
      return row === undefined ? null : (JSON.parse(row.value) as unknown)
    }, unyielding),

    setValue: valueWrite(db),
  }
}

export class ThreadStore extends Context.Service<ThreadStore, ReturnType<typeof makeThreadStore>>()(
  "spindle/ThreadStore",
) {}
