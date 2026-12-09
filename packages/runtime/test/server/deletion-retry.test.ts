import { describe, expect } from "@effect/vitest"
import { Effect } from "effect"
import { deleted, purgeServer, responseBody, tree } from "#runtime/test/server/purge-fixtures.ts"
import type { PurgeServer } from "#runtime/test/server/purge-fixtures.ts"
import { streamTest } from "#runtime/test/server/stream-fixtures.ts"

// One value per member. Fail the next batch, or fail the final transaction once every batch committed.
// Counting surviving values leaves traversal order up to the implementation.
const interrupt = Effect.fn(function* (s: PurgeServer, ids: readonly [string, ...string[]], after: number) {
  for (const id of ids) {
    yield* s.sql`INSERT INTO messages(id,thread_id,role,content,created_at)
      VALUES (${id},${id},'user','witness',1)`
    yield* s.sql`INSERT INTO kv(thread_id,key,value) VALUES (${id},'witness','true')`
  }
  if (after === ids.length) {
    yield* s.sql`CREATE TRIGGER interrupt_purge BEFORE DELETE ON threads
      BEGIN SELECT RAISE(ABORT,'injected final failure'); END`
  } else {
    yield* s.sql.unsafe(`CREATE TRIGGER interrupt_purge BEFORE DELETE ON kv
      WHEN (SELECT COUNT(*) FROM kv WHERE key='witness') = ${ids.length - after}
      BEGIN SELECT RAISE(ABORT,'injected batch failure'); END`)
  }

  const [root] = ids
  expect(yield* responseBody(yield* s.remove(root), 500)).toMatchObject({ error: { code: "internal_error" } })
  expect(yield* s.sql`SELECT thread FROM deletion_members WHERE deletion=${root} ORDER BY thread`).toEqual(
    ids.toSorted().map((thread) => ({ thread })),
  )
  expect(
    yield* s.sql`SELECT id FROM threads WHERE deleting_at IS NOT NULL AND terminated_at IS NOT NULL ORDER BY id`,
  ).toEqual(ids.toSorted().map((id) => ({ id })))
  const remaining = yield* s.sql`SELECT thread_id FROM kv WHERE key='witness' ORDER BY thread_id`
  expect(remaining).toHaveLength(ids.length - after)
  expect(yield* s.sql`SELECT thread_id FROM messages WHERE content='witness' ORDER BY thread_id`).toEqual(remaining)
  expect(yield* s.sql`SELECT reference FROM subagents ORDER BY reference`).toEqual([
    { reference: "C" },
    { reference: "G" },
  ])
  yield* s.sql`DROP TRIGGER interrupt_purge`
})

describe("thread deletion retry", () => {
  for (const after of [1, 2, 3]) {
    streamTest(
      `keeps the marks after purge batch ${after} commits and retries the whole set`,
      Effect.gen(function* () {
        const s = yield* purgeServer()
        yield* tree(s)
        const ids = ["P", "C", "G"] as const
        yield* interrupt(s, ids, after)
        yield* deleted(yield* s.remove("P"), ids)
        expect(yield* s.sql`SELECT id FROM threads`).toEqual([])
        expect(yield* s.sql`SELECT thread FROM deletion_members`).toEqual([])
        expect(yield* s.sql`SELECT thread_id FROM kv`).toEqual([])
      }),
    )
  }
  streamTest(
    "reports all original ancestor members after a child deletion finishes first",
    Effect.gen(function* () {
      const s = yield* purgeServer()
      yield* tree(s)
      yield* interrupt(s, ["P", "C", "G"], 1)
      yield* deleted(yield* s.remove("C"), ["C", "G"])
      expect(yield* s.sql`SELECT id FROM threads WHERE id='G'`).toEqual([])
      yield* deleted(yield* s.remove("P"), ["P", "C", "G"])
      expect(yield* s.sql`SELECT thread FROM deletion_members`).toEqual([])
      expect(yield* s.sql`SELECT id FROM threads`).toEqual([])
    }),
  )
  streamTest(
    "addresses a child's unfinished deletion after its ancestor removed the child's row",
    Effect.gen(function* () {
      const s = yield* purgeServer()
      yield* tree(s)
      yield* interrupt(s, ["C", "G"], 1)
      yield* deleted(yield* s.remove("P"), ["P", "C", "G"])
      expect(yield* s.sql`SELECT id FROM threads`).toEqual([])
      expect(yield* s.sql`SELECT deletion,thread FROM deletion_members ORDER BY thread`).toEqual([
        { deletion: "C", thread: "C" },
        { deletion: "C", thread: "G" },
      ])
      expect(yield* responseBody(yield* s.remove("C", yield* s.issue("other", "owner")), 403)).toMatchObject({
        error: { code: "forbidden" },
      })
      yield* deleted(yield* s.remove("C"), ["C", "G"])
      expect(yield* s.sql`SELECT thread FROM deletion_members`).toEqual([])
      expect(yield* responseBody(yield* s.remove("C"), 404)).toMatchObject({ error: { code: "thread_not_found" } })
    }),
  )
})
