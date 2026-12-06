import { describe, expect, it } from "@effect/vitest"
import { Effect, FileSystem, Result } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { SqliteLive } from "#platform"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"
import { oldEnvironment, openPreM4 } from "#runtime/test/store/pre-m4-fixture.ts"
import { opened, randomKey, raw, rawRows, referenceKeyId, referenceOpen } from "#runtime/test/store/sealed-fixtures.ts"

const legacy = Effect.gen(function* () {
  const sql = yield* SqlClient
  yield* openPreM4
  yield* sql`INSERT INTO threads(id, agent_id, arguments, created_at) VALUES ('old','assistant','{}',0)`
  yield* sql`INSERT INTO thread_env(thread_id,name,value,type,transfer) VALUES
    ('old','LABEL','before','text',0), ('old','TOKEN','v1.preexisting-plaintext','secret',1),
    ('old','UTF8',${"\uFEFFhistoric\u0000雪"},'text',1)`
})
const activate = (db: string, key: string) => ThreadStore.pipe(Effect.provide(opened(db, key)))

describe("sealed database activation", () => {
  it.effect("0017 moves all migration records, seals existing rows and binds the key", () =>
    withDatabaseFile((db) =>
      Effect.gen(function* () {
        const key = randomKey()
        yield* legacy.pipe(Effect.provide(SqliteLive({ filename: db })))
        const history = yield* raw(db, (sql) => sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`)
        const env = yield* ThreadStore.use((s) => s.listEnv("old")).pipe(Effect.provide(opened(db, key)))
        expect(env).toEqual([
          { name: "LABEL", value: "before", type: "text", transfer: false },
          { name: "TOKEN", value: "v1.preexisting-plaintext", type: "secret", transfer: true },
          { name: "UTF8", value: "\uFEFFhistoric\u0000雪", type: "text", transfer: true },
        ])
        const sql = yield* SqlClient
        const rows = yield* rawRows(sql)
        expect(rows.map((r) => [r.name, r.type, r.transfer])).toEqual([
          ["LABEL", "text", 0],
          ["TOKEN", "secret", 1],
          ["UTF8", "text", 1],
        ])
        for (const [i, row] of rows.entries())
          expect(yield* Effect.promise(() => referenceOpen(key, row.thread_id, row.name, row.payload))).toBe(
            env[i]?.value,
          )
        expect(yield* sql`SELECT name FROM sqlite_schema WHERE name='effect_sql_migrations'`).toEqual([])
        expect(yield* sql`SELECT * FROM spindle_migrations WHERE migration_id<=16 ORDER BY migration_id`).toEqual(
          history,
        )
        expect(yield* sql`SELECT name FROM spindle_migrations WHERE migration_id=17`).toEqual([{ name: "sealed_env" }])
        expect(yield* sql`SELECT key_id FROM binding`).toEqual([
          { key_id: yield* Effect.promise(() => referenceKeyId(key)) },
        ])
        expect((yield* sql<{ name: string }>`PRAGMA table_info(thread_env)`).map((c) => c.name)).not.toContain("value")
      }).pipe(Effect.provide(SqliteLive({ filename: db }))),
    ),
  )
})

describe("pre-M4 CLI compatibility", () => {
  it.effect("a pre-M4 CLI opening an activated file fails in 0001", () =>
    withDatabaseFile((db) =>
      Effect.gen(function* () {
        const key = randomKey()
        yield* legacy.pipe(Effect.provide(SqliteLive({ filename: db })))
        yield* activate(db, key)
        const reopened = yield* Effect.result(openPreM4.pipe(Effect.provide(SqliteLive({ filename: db }))))
        expect(reopened).toMatchObject({
          _tag: "Failure",
          failure: {
            _tag: "MigrationError",
            kind: "Failed",
            message: 'Migration "1_threads" failed',
            cause: { reason: { cause: { message: expect.stringMatching(/table threads already exists/i) } } },
          },
        })
        expect(yield* raw(db, (sql) => sql`SELECT * FROM effect_sql_migrations`)).toEqual([])
        expect(
          yield* ThreadStore.use((s) => s.getEnv("old", "LABEL")).pipe(Effect.provide(opened(db, key))),
        ).toMatchObject({ value: "before" })
      }),
    ),
  )

  it.effect("an already-open pre-M4 reader and writer fail immediately after activation", () =>
    withDatabaseFile((db) =>
      Effect.gen(function* () {
        const key = randomKey()
        yield* legacy
        const sql = yield* SqlClient
        const { read: oldRead, write: oldWrite } = oldEnvironment(sql, "old", "LABEL")
        yield* oldWrite("last committed")
        expect(yield* oldRead).toEqual([{ name: "LABEL", value: "last committed", type: "text", transfer: 0 }])
        yield* activate(db, key)
        const after = [yield* Effect.result(oldWrite("late plaintext")), yield* Effect.result(oldRead)]
        for (const result of after) {
          expect(Result.isFailure(result), "old environment statement succeeded after activation").toBe(true)
          if (Result.isFailure(result))
            expect(result.failure.reason.cause).toMatchObject({
              message: expect.stringMatching(/no such column: (?:thread_env\.)?value|no column named value/i),
            })
        }
        const [row] = yield* rawRows(sql)
        expect.assert(row)
        expect(yield* Effect.promise(() => referenceOpen(key, row.thread_id, row.name, row.payload))).toBe(
          "last committed",
        )
      }).pipe(Effect.provide(SqliteLive({ filename: db }))),
    ),
  )
})

describe("activated backups", () => {
  it.effect("a closed activated database copy opens with its key and contains no legacy env-only canary", () =>
    withDatabaseFile((db) =>
      Effect.gen(function* () {
        const key = randomKey()
        const canary = `env-only-${crypto.randomUUID()}`
        const fs = yield* FileSystem.FileSystem
        yield* Effect.gen(function* () {
          yield* legacy
          const sql = yield* SqlClient
          yield* sql`UPDATE thread_env SET value=${canary} WHERE name='TOKEN'`
        }).pipe(Effect.provide(SqliteLive({ filename: db })))
        yield* activate(db, key)
        const copy = `${db}.backup`
        // All connections are closed before the copy. Include any durable WAL that remains beside the database.
        for (const suffix of ["", "-wal"]) {
          if (suffix && !(yield* fs.exists(db + suffix))) continue
          yield* fs.copyFile(db + suffix, copy + suffix)
          const bytes = yield* fs.readFile(copy + suffix)
          expect(new TextDecoder("latin1").decode(bytes).includes(canary), "env-only plaintext in backup bytes").toBe(
            false,
          )
        }
        const restored = yield* ThreadStore.use((store) => store.getEnv("old", "TOKEN")).pipe(
          Effect.provide(opened(copy, key)),
        )
        expect(restored?.value).toBe(canary)
        const wrong = yield* Effect.result(activate(copy, randomKey()))
        expect(wrong).toMatchObject({ _tag: "Failure", failure: { _tag: "EncryptionKeyMismatch" } })
      }),
    ),
  )
})
