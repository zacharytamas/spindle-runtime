import { expect, it } from "@effect/vitest"
import { Effect } from "effect"
import * as Migrator from "effect/sql/Migrator"
import { SqlClient } from "effect/sql/SqlClient"
import { SqliteLive } from "#platform"
import stop from "#runtime/store/migrations/0029_stop.ts"
import { keyed } from "#runtime/store/sealed.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"
import { openSchema28 } from "#runtime/test/store/schema-28-fixture.ts"
import { bytesOf, opened, randomKey, raw } from "#runtime/test/store/sealed-fixtures.ts"

it.effect("migration 0030 adds the deletion membership key and preserves populated schema 29 rows", () =>
  withDatabaseFile((db) =>
    Effect.gen(function* () {
      const key = randomKey()
      const existing = (sql: SqlClient) =>
        Effect.all(
          {
            threads: sql`SELECT * FROM threads ORDER BY id`,
            history: sql`SELECT * FROM messages ORDER BY seq`,
            migrations: sql`SELECT * FROM spindle_schema_migrations WHERE migration_id <= 29 ORDER BY migration_id`,
          },
          { concurrency: 1 },
        )
      const before = yield* Effect.gen(function* () {
        const sql = keyed(yield* SqlClient, bytesOf(key))
        yield* openSchema28
        yield* Migrator.make({})({
          table: "spindle_schema_migrations",
          loader: Migrator.fromRecord({ "0029_stop": stop }),
        })
        yield* sql`INSERT INTO threads(id,agent_id,arguments,created_at) VALUES('root','assistant','{}',1)`
        yield* sql`INSERT INTO threads(id,parent_id,agent_id,arguments,created_at) VALUES('child','root','assistant','{}',2)`
        yield* sql`INSERT INTO messages(id,thread_id,role,content,created_at) VALUES('keep','child','user','history',3)`
        expect(yield* sql`SELECT max(migration_id) AS version FROM spindle_schema_migrations`).toEqual([
          { version: 29 },
        ])
        return yield* existing(sql)
      }).pipe(Effect.provide(SqliteLive({ filename: db })))
      yield* ThreadStore.pipe(Effect.provide(opened(db, key)))
      yield* raw(db, (sql) =>
        Effect.gen(function* () {
          expect(yield* existing(sql)).toEqual(before)
          expect(
            yield* sql`SELECT name,type,"notnull" AS required,pk FROM pragma_table_info('deletion_members') ORDER BY pk`,
          ).toEqual([
            { name: "deletion", type: "TEXT", required: 1, pk: 1 },
            { name: "thread", type: "TEXT", required: 1, pk: 2 },
          ])
          expect(yield* sql`SELECT * FROM deletion_members`).toEqual([])
        }),
      )
    }),
  ),
)
