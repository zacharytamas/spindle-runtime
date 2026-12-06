import { describe, expect, it } from "@effect/vitest"
import { Effect, Result } from "effect"
import { platformName } from "#platform"
import { RunStore } from "#runtime/store/RunStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { main } from "#runtime/test/cli/processes.ts"
import { withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"
import { opened, payloadColumn, randomKey, raw, referenceSeal, seed } from "#runtime/test/store/sealed-fixtures.ts"
import { launch } from "#runtime/test/store/sealed-process-fixtures.ts"

const secret = "synthetic-recovery-canary"

// The lost parent has an answered, unrepaired blocking call. Recovering it must consult its classified row.
const pendingRepair = (db: string, key: string) =>
  Effect.gen(function* () {
    const parent = yield* seed("placeholder")
    const child = yield* ThreadStore.use((s) => s.createThread({ agentId: "worker", parentId: parent }))
    const envelope = yield* Effect.promise(() => referenceSeal(key, parent, "TOKEN", secret))
    yield* raw(db, (sql) =>
      Effect.gen(function* () {
        const col = sql(yield* payloadColumn(sql))
        yield* sql`UPDATE thread_env SET ${col}=${envelope} WHERE thread_id=${parent} AND name='TOKEN'`
        yield* sql`UPDATE threads SET run_state='running', flow_id='lost' WHERE id=${parent}`
        const calls = JSON.stringify([
          { id: "call", type: "function", function: { name: "subagent_create", arguments: "{}" } },
        ])
        const [wire] = yield* sql<{ seq: number }>`INSERT INTO messages(id,thread_id,role,created_at,flow_id,tool_calls)
        VALUES ('wire',${parent},'assistant',0,'lost',${calls}) RETURNING seq`
        expect.assert(wire)
        yield* sql`INSERT INTO subagent_waits(wait_id,child,origin_flow,origin_seq,origin_call,entry_seq,secret_names,outcome,result)
        VALUES ('w',${child.id},'lost',${wire.seq},'call',1,'[]','success',${`answer ${secret}`})`
        yield* sql`INSERT INTO queue(thread_id,kind,payload,queued_at,disposition)
        VALUES (${child.id},'message','{}',1,'failed_delivery')`
      }),
    )
    return parent
  }).pipe(Effect.provide(opened(db, key)))

const snapshot = (db: string) =>
  raw(db, (sql) =>
    Effect.gen(function* () {
      const schema = yield* sql<{ name: string; sql: string }>`SELECT name,sql FROM sqlite_schema ORDER BY name`
      const tables = yield* sql<{ name: string }>`SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name`
      const contents = []
      for (const { name } of tables) contents.push([name, yield* sql`SELECT * FROM ${sql(name)}`])
      return { schema, contents }
    }),
  )

describe("key checks before migration and recovery", () => {
  it.effect("a mismatched key refuses before a pending migration or any run repair", () =>
    withDatabaseFile((db) =>
      Effect.gen(function* () {
        const key = randomKey(),
          wrong = randomKey()
        const id = yield* pendingRepair(db, key)
        // Force an observable migration if an opener checks the key too late. The real 0017 cannot run twice.
        yield* raw(db, (sql) =>
          Effect.gen(function* () {
            if ((yield* sql`SELECT name FROM sqlite_schema WHERE name='spindle_migrations'`).length)
              yield* sql`DELETE FROM spindle_migrations WHERE migration_id=17`
          }),
        )
        const before = yield* snapshot(db)
        const result = yield* Effect.result(
          RunStore.use((s) => s.recoverThread(id, true)).pipe(Effect.provide(opened(db, wrong))),
        )
        expect(yield* snapshot(db)).toEqual(before)
        expect(result._tag, "opening a bound database with another key").toBe("Failure")
        if (Result.isFailure(result)) {
          expect(result.failure._tag).toBe("EncryptionKeyMismatch")
          for (const hidden of [key, wrong, secret]) {
            expect(result.failure.message).not.toContain(hidden)
            expect(JSON.stringify(result.failure)).not.toContain(hidden)
          }
        }
      }),
    ),
  )
})

describe("CLI recovery", () => {
  for (const [command, supplied] of [
    ["recover", "without a key"],
    ["status", "without a key"],
    ["recover", "with a wrong key"],
  ] as const) {
    it.live(
      `${command} ${supplied} refuses before settling a lost run or repairing its call`,
      () =>
        withDatabaseFile((db) =>
          Effect.gen(function* () {
            const key = randomKey()
            const id = yield* pendingRepair(db, key)
            const before = yield* snapshot(db)
            const wrong = randomKey()
            const result = yield* launch(
              platformName,
              main,
              [command, id, "--db", db],
              supplied === "with a wrong key" ? wrong : undefined,
            )
            expect.soft(result.code, "CLI accepted a file without the matching key").not.toBe(0)
            expect.soft(result.err).toMatch(/encryption.key/i)
            for (const hidden of [key, wrong, secret]) expect(result.err + result.out).not.toContain(hidden)
            expect(yield* snapshot(db)).toEqual(before)
          }),
        ),
      10000,
    )
  }

  it.live(
    "keyed recovery decrypts classified rows before redacting an answered call",
    () =>
      withDatabaseFile((db) =>
        Effect.gen(function* () {
          const key = randomKey()
          const id = yield* pendingRepair(db, key)
          const result = yield* launch(platformName, main, ["recover", id, "--db", db], key)
          expect(result.code, result.err).toBe(0)
          expect(yield* raw(db, (sql) => sql`SELECT run_state,run_reason FROM threads WHERE id=${id}`)).toEqual([
            { run_state: "failed", run_reason: "execution_lost" },
          ])
          expect(
            yield* raw(db, (sql) => sql`SELECT tool_status,content FROM messages WHERE tool_call_id='call'`),
          ).toEqual([{ tool_status: "success", content: "answer [redacted]" }])
        }),
      ),
    10000,
  )
})
