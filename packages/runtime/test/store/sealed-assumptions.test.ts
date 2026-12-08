import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import * as Migrator from "effect/sql/Migrator"
import { SqlClient } from "effect/sql/SqlClient"
import { platformName, SqliteLive } from "#platform"
import threads from "#runtime/store/migrations/0001_threads.ts"
import { withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"

describe("pre-M4 lockout assumptions", () => {
  it.effect("a cached value statement fails on its next execution after another connection renames the column", () =>
    withDatabaseFile((filename) =>
      Effect.gen(function* () {
        const old = yield* SqlClient
        expect(old.driver).toBe(`sqlite-${platformName}`)
        yield* old`CREATE TABLE thread_env(value TEXT)`
        yield* old`INSERT INTO thread_env VALUES ('before')`
        const write = old`UPDATE thread_env SET value = 'cached' RETURNING value`
        expect(yield* write).toEqual([{ value: "cached" }])

        yield* SqlClient.use((other) => other`ALTER TABLE thread_env RENAME COLUMN value TO sealed`).pipe(
          Effect.provide(SqliteLive({ filename })),
        )

        const error = yield* Effect.flip(write)
        expect(error.reason.cause).toMatchObject({ message: expect.stringMatching(/no such column: value/iu) })
        expect(yield* old`SELECT sealed FROM thread_env`).toEqual([{ sealed: "cached" }])
      }).pipe(Effect.provide(SqliteLive({ filename }))),
    ),
  )

  for (const record of ["empty", "missing"] as const) {
    it.effect(`a migration record that is ${record} replays 0001 and rolls back on the existing threads table`, () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient
        const migrate = Migrator.make({})({ loader: Migrator.fromRecord({ "0001_threads": threads }) })
        expect(yield* migrate).toStrictEqual([[1, "threads"]])
        yield* sql`INSERT INTO threads(id, agent_id, arguments, created_at) VALUES ('original', 'a', '{}', 1)`
        if (record === "empty") {
          yield* sql`DELETE FROM effect_sql_migrations`
        } else {
          yield* sql`DROP TABLE effect_sql_migrations`
        }

        expect(yield* Effect.flip(migrate)).toMatchObject({
          _tag: "MigrationError",
          kind: "Failed",
          message: 'Migration "1_threads" failed',
          cause: { reason: { cause: { message: expect.stringMatching(/table threads already exists/iu) } } },
        })
        expect(yield* sql`SELECT id FROM threads`).toEqual([{ id: "original" }])
        expect(yield* sql`SELECT migration_id FROM effect_sql_migrations`).toStrictEqual([])
      }).pipe(Effect.provide(SqliteLive({ filename: ":memory:" }))),
    )
  }
})
