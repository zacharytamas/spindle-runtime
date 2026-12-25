import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { platformName, SqliteLive } from "#platform"
import { withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"

describe("cached statements", () => {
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
})
