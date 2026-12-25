import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { thread } from "#runtime/test/server/listing-fixtures.ts"
import { inMemory } from "#runtime/test/store/contract-fixtures.ts"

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
})
