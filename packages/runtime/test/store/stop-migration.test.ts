import { expect, it } from "@effect/vitest"
import { Effect } from "effect"
import * as Migrator from "effect/sql/Migrator"
import { SqlClient } from "effect/sql/SqlClient"
import { SqliteLive } from "#platform"
import lease from "#runtime/store/migrations/0024_server_lease.ts"
import owners from "#runtime/store/migrations/0025_owners.ts"
import messageOrder from "#runtime/store/migrations/0026_message_order.ts"
import listing from "#runtime/store/migrations/0027_listing.ts"
import clientSend from "#runtime/store/migrations/0028_client_send.ts"
import { keyed } from "#runtime/store/sealed.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"
import { openPreLease } from "#runtime/test/store/pre-lease-fixture.ts"
import { bytesOf, opened, randomKey, raw } from "#runtime/test/store/sealed-fixtures.ts"

it.effect("migration 0029 preserves populated schema 28 rows and defaults stop_flow to NULL", () =>
  withDatabaseFile((db) =>
    Effect.gen(function* () {
      const key = randomKey()
      const history = (sql: SqlClient) => sql`SELECT * FROM messages ORDER BY seq`
      const before = yield* Effect.gen(function* () {
        const sql = keyed(yield* SqlClient, bytesOf(key))
        yield* openPreLease
        yield* sql`ALTER TABLE spindle_migrations RENAME TO spindle_schema_migrations`
        yield* Migrator.make({})({
          table: "spindle_schema_migrations",
          loader: Migrator.fromRecord({
            "0024_server_lease": lease,
            "0025_owners": owners,
            "0026_message_order": messageOrder,
            "0027_listing": listing,
            "0028_client_send": clientSend,
          }),
        })
        yield* sql`INSERT INTO threads(id,agent_id,arguments,created_at,owner,run_state,run_reason,flow_id)
          VALUES ('idle','assistant','{}',17,'key:operator','idle','stop_tool',NULL),
                 ('busy','assistant','{}',23,NULL,'running',NULL,'flow-A')`
        yield* sql`INSERT INTO messages(id,thread_id,role,content,created_at) VALUES ('keep','busy','user','hello',42)`
        expect(yield* sql`SELECT max(migration_id) AS version FROM spindle_schema_migrations`).toEqual([
          { version: 28 },
        ])
        return { threads: yield* sql`SELECT * FROM threads ORDER BY id`, messages: yield* history(sql) }
      }).pipe(Effect.provide(SqliteLive({ filename: db })))
      yield* ThreadStore.pipe(Effect.provide(opened(db, key)))
      yield* raw(db, (sql) =>
        Effect.gen(function* () {
          expect(yield* sql`SELECT name FROM spindle_schema_migrations WHERE migration_id=29`).toEqual([
            { name: "stop" },
          ])
          expect(
            yield* sql`SELECT type, "notnull" AS required FROM pragma_table_info('threads') WHERE name='stop_flow'`,
          ).toEqual([{ type: "TEXT", required: 0 }])
          expect(yield* sql`SELECT * FROM threads ORDER BY id`).toEqual(
            before.threads.map((row) => ({ ...row, stop_flow: null })),
          )
          expect(yield* history(sql)).toEqual(before.messages)
          yield* sql`INSERT INTO threads(id,agent_id,arguments,created_at) VALUES ('new','assistant','{}',55)`
          expect(yield* sql`SELECT stop_flow FROM threads WHERE id='new'`).toEqual([{ stop_flow: null }])
        }),
      )
    }),
  ),
)
