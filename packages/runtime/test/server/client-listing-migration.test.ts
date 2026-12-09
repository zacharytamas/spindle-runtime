import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import * as Migrator from "effect/sql/Migrator"
import { SqlClient } from "effect/sql/SqlClient"
import { SqliteLive } from "#platform"
import lease from "#runtime/store/migrations/0024_server_lease.ts"
import owners from "#runtime/store/migrations/0025_owners.ts"
import messageOrder from "#runtime/store/migrations/0026_message_order.ts"
import { keyed } from "#runtime/store/sealed.ts"
import { sealedLayer } from "#runtime/store/sqlite.ts"
import { appLayer } from "#runtime/test/server/app.ts"
import { listing, thread } from "#runtime/test/server/listing-fixtures.ts"
import { inMemory, withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"
import { openPreLease } from "#runtime/test/store/pre-lease-fixture.ts"
import { bytesOf, randomKey } from "#runtime/test/store/sealed-fixtures.ts"

const beforeListing = (key: Uint8Array) =>
  Effect.gen(function* () {
    const sql = keyed(yield* SqlClient, key)
    yield* openPreLease
    yield* sql`ALTER TABLE spindle_migrations RENAME TO spindle_schema_migrations`
    yield* Migrator.make({})({
      table: "spindle_schema_migrations",
      loader: Migrator.fromRecord({
        "0024_server_lease": lease,
        "0025_owners": owners,
        "0026_message_order": messageOrder,
      }),
    })
    yield* thread("created", { owner: "key:operator", created: 9_876_543 })
    yield* thread("ran", { parent: "created", agent: "second" })
    yield* thread("messaged")
    yield* thread("gone", { owner: "key:operator" })
    yield* sql`UPDATE threads SET run_since=5123456 WHERE id IN ('created','ran','messaged')`
    yield* sql`UPDATE threads SET purged_at=99 WHERE id='gone'`
    yield* sql`INSERT INTO messages(id, thread_id, role, content, created_at) VALUES
    ('c', 'created', 'user', 'before creation', 3000000),
    ('r', 'ran', 'user', 'before run', 4000000),
    ('m', 'messaged', 'user', 'after run', 6234567)`
  })

describe("listing migration", () => {
  it.effect(
    "stores activity in microseconds and preserves an explicit insert value and every later high-water mark",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient
        yield* thread("fresh", { created: 3_111_111 })
        const activity = sql`SELECT id,last_activity_at FROM threads ORDER BY id`
        expect(yield* activity).toEqual([{ id: "fresh", last_activity_at: 3_111_111 }])
        yield* sql`INSERT INTO threads(id,agent_id,arguments,created_at,last_activity_at)
        VALUES ('imported','assistant','{}',3000000,3444444)`
        yield* sql`INSERT INTO messages(id,thread_id,role,created_at)
        VALUES ('recent','fresh','user',3222222), ('older','fresh','user',3000001)`
        expect(yield* activity).toEqual([
          { id: "fresh", last_activity_at: 3_222_222 },
          { id: "imported", last_activity_at: 3_444_444 },
        ])
        yield* sql`UPDATE threads SET run_since=3555555 WHERE id='fresh'`
        yield* sql`UPDATE threads SET run_since=3333333 WHERE id='fresh'`
        expect(yield* activity).toEqual([
          { id: "fresh", last_activity_at: 3_555_555 },
          { id: "imported", last_activity_at: 3_444_444 },
        ])
      }).pipe(Effect.provide(inMemory)),
  )

  it.effect("upgrades a populated 0026 file with exact microsecond activity maxima and live scoped totals", () =>
    withDatabaseFile((filename) =>
      Effect.gen(function* () {
        const key = bytesOf(randomKey())
        const connection = SqliteLive({ filename })
        yield* beforeListing(key).pipe(Effect.provide(connection))
        const migrated = sealedLayer(key).pipe(Layer.provideMerge(connection))
        yield* Effect.gen(function* () {
          const { sql, page, scope } = yield* listing
          expect(yield* sql`SELECT id FROM threads ORDER BY id`).toEqual([
            { id: "created" },
            { id: "gone" },
            { id: "messaged" },
            { id: "ran" },
          ])
          expect(yield* sql`SELECT name FROM spindle_schema_migrations WHERE migration_id=27`).toEqual([
            { name: "listing" },
          ])
          expect(yield* sql`SELECT id,last_activity_at FROM threads WHERE purged_at IS NULL ORDER BY id`).toEqual([
            { id: "created", last_activity_at: 9_876_543 },
            { id: "messaged", last_activity_at: 6_234_567 },
            { id: "ran", last_activity_at: 5_123_456 },
          ])
          for (const [level, counts] of [
            ["admin", [3, 2, 1]],
            ["owner", [2, 1, 1]],
          ] as const) {
            yield* scope(level)
            for (const [i, filter] of ["", "&agent_id=assistant", "&agent_id=second"].entries()) {
              expect((yield* page(`?limit=0${filter}`)).total, level + filter).toBe(counts[i])
            }
          }
        }).pipe(Effect.provide(Layer.merge(appLayer(), migrated)))
      }),
    ),
  )
})
