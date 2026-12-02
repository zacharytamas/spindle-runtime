import { Context, Effect } from "effect"
import { type Database, json, nowMicros, requireThread, unyielding } from "#runtime/store/database.ts"
import {
  HandleExpired,
  KeyNotWellFormed,
  type NewThread,
  type SecretInValue,
  type Thread,
  type ThreadEnv,
  type WriteOrigin,
} from "#runtime/store/model.ts"
import {
  stored,
  type ThreadEnvRow,
  type ThreadRow,
  threadColumns,
  threadEnvColumns,
  toThread,
  toThreadEnv,
} from "#runtime/store/schema.ts"

// A lone surrogate has no UTF-8 encoding and would collide with a different SQLite key.
const loneSurrogate = /[\uD800-\uDFFF]/u

// A key-value write. A caller's check runs after the fence, with no yield before the commit, so it reads the live values
// as they are at that moment (design note rule C17, review finding 2).
const valueWrite =
  ({ sql, selectRun, fence }: Database) =>
  (threadId: string, key: string, value: unknown, origin: WriteOrigin, check?: Effect.Effect<void, SecretInValue>) =>
    Effect.gen(function* () {
      if (loneSurrogate.test(key)) return yield* new KeyNotWellFormed({ key })
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const text = value == null ? null : yield* json(`the value of key ${JSON.stringify(key)}`, value)
          const refusal = yield* fence(threadId, yield* selectRun(threadId), origin)
          if (refusal) return yield* refusal
          if (check) yield* check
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

    createThread: Effect.fn("ThreadStore.createThread")(
      function* (thread: NewThread) {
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
        return toThread(yield* requireThread(row.id, inserted))
      },
      sql.withTransaction,
      unyielding,
    ),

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

    setEnv: Effect.fn("ThreadStore.setEnv")(
      function* (
        threadId: string,
        name: string,
        input: string,
        type: ThreadEnv["type"] | undefined,
        origin: WriteOrigin,
      ) {
        if (loneSurrogate.test(name)) return yield* new KeyNotWellFormed({ key: name })
        const refusal = yield* fence(threadId, yield* selectRun(threadId), origin)
        if (refusal) return yield* refusal
        const value = stored(input)
        const rows = yield* sql<Pick<ThreadEnv, "type">>`
          INSERT INTO thread_env (thread_id, name, value, type) VALUES (${threadId}, ${name}, ${value}, ${type ?? "secret"})
          ON CONFLICT (thread_id, name) DO UPDATE SET value = excluded.value, type = coalesce(${type ?? null}, thread_env.type)
          RETURNING type`
        return { name, value, type: (yield* requireThread(threadId, rows)).type }
      },
      sql.withTransaction,
      unyielding,
    ),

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
