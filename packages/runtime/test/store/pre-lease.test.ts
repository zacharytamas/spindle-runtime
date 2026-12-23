import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { SqliteLive } from "#platform"
import { keyed } from "#runtime/store/sealed.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"
import { openPreLease } from "#runtime/test/store/pre-lease-fixture.ts"
import { bytesOf, opened, randomKey, raw } from "#runtime/test/store/sealed-fixtures.ts"

const snapshot = (sql: SqlClient) =>
  Effect.gen(function* () {
    const tables = yield* sql<{ name: string }>`SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name`
    const rows: Record<string, unknown> = {}
    for (const { name } of tables) {
      rows[name] = yield* sql`SELECT * FROM ${sql(name)}`
    }
    return rows
  })
const open = (db: string, key: string) => ThreadStore.pipe(Effect.provide(opened(db, key)))
const preLease = (db: string) => openPreLease.pipe(Effect.provide(SqliteLive({ filename: db })))

// M5-2 fix round 1, finding 1: every command of the CLI before the server lease opens a file through this migrator, so
// one that fails here can neither serve, run work, nor recover beside a server.
describe("server lease format boundary", () => {
  it.effect("a CLI from before the server lease fails to open a file this CLI opened and writes no row", () =>
    withDatabaseFile((db) =>
      Effect.gen(function* () {
        const key = randomKey()
        yield* open(db, key)
        const before = yield* raw(db, snapshot)
        for (const attempt of [1, 2]) {
          expect([attempt, yield* Effect.flip(preLease(db))]).toMatchObject([
            attempt,
            {
              _tag: "MigrationError",
              kind: "Failed",
              message: 'Migration "1_threads" failed',
              cause: { reason: { cause: { message: expect.stringMatching(/table threads already exists/iu) } } },
            },
          ])
        }
        expect(yield* raw(db, snapshot)).toEqual({ ...before, spindle_migrations: [] })
        yield* open(db, key)
        expect(yield* raw(db, (sql) => sql`SELECT max(migration_id) AS latest FROM spindle_schema_migrations`)).toEqual(
          [{ latest: 36 }],
        )
      }),
    ),
  )

  it.effect("a file the CLI before the server lease migrated keeps its record when this CLI moves it", () =>
    withDatabaseFile((db) =>
      Effect.gen(function* () {
        const key = randomKey()
        yield* Effect.andThen(
          Effect.map(SqlClient, (sql) => keyed(sql, bytesOf(key))),
          openPreLease,
        ).pipe(Effect.provide(SqliteLive({ filename: db })))
        const history = yield* raw(db, (sql) => sql`SELECT * FROM spindle_migrations ORDER BY migration_id`)
        expect(history).toHaveLength(23)
        yield* open(db, key)
        const record = yield* raw(db, (sql) => sql`SELECT * FROM spindle_schema_migrations ORDER BY migration_id`)
        expect(record.slice(0, 23)).toEqual(history)
        expect(record.slice(23)).toMatchObject([
          { migration_id: 24, name: "server_lease" },
          { migration_id: 25, name: "owners" },
          { migration_id: 26, name: "message_order" },
          { migration_id: 27, name: "listing" },
          { migration_id: 28, name: "client_send" },
          { migration_id: 29, name: "stop" },
          { migration_id: 30, name: "deletion" },
          { migration_id: 31, name: "deletion_roots" },
          { migration_id: 32, name: "model_calls" },
          { migration_id: 33, name: "skills" },
          { migration_id: 34, name: "invocation_rounds" },
          { migration_id: 35, name: "sealed_requests" },
          { migration_id: 36, name: "round_owner_started" },
        ])
        expect(yield* raw(db, (sql) => sql`SELECT name FROM sqlite_schema WHERE name = 'spindle_migrations'`)).toEqual(
          [],
        )
      }),
    ),
  )

  // M4-8: the move and the migrations commit together, so a migration that fails leaves the older record where it was
  // and creates no empty record under the new name.
  for (const older of ["spindle_migrations", "effect_sql_migrations"]) {
    it.effect(`M4-8 a failed migration leaves ${older} unmoved and creates no new record`, () =>
      withDatabaseFile((db) =>
        Effect.gen(function* () {
          yield* raw(db, (sql) =>
            Effect.andThen(
              sql`CREATE TABLE ${sql(older)} (migration_id integer PRIMARY KEY NOT NULL,
                created_at datetime NOT NULL DEFAULT current_timestamp, name VARCHAR(255) NOT NULL)`,
              sql`CREATE TABLE threads (blocking INTEGER)`,
            ),
          )
          const error = yield* Effect.flip(open(db, randomKey()))
          expect(error.message).toBe('Migration "1_threads" failed')
          const names = yield* raw(
            db,
            (sql) => sql<{ name: string }>`SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name`,
          )
          expect(names.map(({ name }) => name)).toStrictEqual([older, "threads"])
        }),
      ),
    )
  }
})
