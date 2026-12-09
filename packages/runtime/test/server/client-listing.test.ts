import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { appLayer, json, unauthorized } from "#runtime/test/server/app.ts"
import { listing, thread } from "#runtime/test/server/listing-fixtures.ts"
import { insert } from "#runtime/test/server/message-file-fixtures.ts"

const owner = "key:operator"

describe("client thread listing", () => {
  it.effect("requires a header credential for both anonymous and URL-only requests", () =>
    Effect.gen(function* () {
      const { get, key } = yield* listing
      for (const query of ["", `?access_token=${key}`]) {
        const r = yield* get(query, {})
        expect.soft([r.status, yield* json(r)]).toEqual([401, unauthorized])
      }
    }).pipe(Effect.provide(appLayer())),
  )

  it.effect("lists live roots and children for admin and only the caller's tree for owner", () =>
    Effect.gen(function* () {
      const { sql, page, scope } = yield* listing
      yield* thread("mine", { owner })
      yield* thread("child", { parent: "mine" })
      yield* thread("other", { owner: "key:other" })
      yield* thread("cli")
      yield* thread("gone", { parent: "mine" })
      yield* sql`UPDATE threads SET purged_at=20 WHERE id='gone'`
      for (const level of ["admin", "owner"] as const) {
        yield* scope(level)
        const result = yield* page()
        const mine = [
          ["mine", owner, null],
          ["child", owner, "mine"],
        ]
        const expected =
          level === "owner" ? mine : [["other", "key:other", null], mine[0], ["cli", null, null], mine[1]]
        expect({ ...result, threads: result.threads.map((t) => [t.id, t.user_id, t.parent]) }).toEqual({
          threads: expected,
          total: expected.length,
          hasMore: false,
        })
      }
    }).pipe(Effect.provide(appLayer())),
  )

  it.effect("orders by stored activity then descending id and advances activity only for newer messages or runs", () =>
    Effect.gen(function* () {
      const { sql, page } = yield* listing
      yield* thread("alpha")
      yield* thread("zulu")
      yield* thread("bravo", { created: 1_999_998 })
      const times = Effect.map(page(), (p) => p.threads.map((t) => [t.id, t.created_at, t.last_activity_at]))
      expect(yield* times).toEqual([
        ["zulu", 1, 1],
        ["alpha", 1, 1],
        ["bravo", 1, 1],
      ])
      yield* insert("bravo", "recent", 3_555_555)
      yield* insert("bravo", "backdated", 2_000_000)
      expect(yield* times).toEqual([
        ["bravo", 1, 3],
        ["zulu", 1, 1],
        ["alpha", 1, 1],
      ])
      yield* sql`UPDATE threads SET run_state='running', run_since=4999999 WHERE id='alpha'`
      yield* sql`UPDATE threads SET run_since=3000000 WHERE id='bravo'`
      expect(yield* times).toEqual([
        ["alpha", 1, 4],
        ["bravo", 1, 3],
        ["zulu", 1, 1],
      ])
    }).pipe(Effect.provide(appLayer())),
  )

  it.effect("pages filtered matches with exact total and hasMore including empty and beyond-end pages", () =>
    Effect.gen(function* () {
      const { page } = yield* listing
      for (const id of ["a", "c", "d"]) {
        yield* thread(id)
      }
      yield* thread("b", { agent: "other" })
      for (const [query, ids, total, hasMore] of [
        ["?limit=2&offset=1", ["c", "b"], 4, true],
        ["?agent_id=assistant&limit=2&offset=1", ["c", "a"], 3, false],
        ["?agent_id=assistant&limit=0", [], 3, true],
        ["?agent_id=assistant&offset=4", [], 3, false],
        ["?agent_id=absent", [], 0, false],
      ] as const) {
        const result = yield* page(query)
        expect({ ...result, threads: result.threads.map((t) => t.id) }, query).toEqual({ threads: ids, total, hasMore })
      }
    }).pipe(Effect.provide(appLayer())),
  )

  it.effect("defaults to 50 threads and clamps an oversized limit to 1,000", () =>
    Effect.gen(function* () {
      const { page, sql } = yield* listing
      yield* sql`WITH RECURSIVE n(k) AS (VALUES(1) UNION ALL SELECT k+1 FROM n WHERE k<1001)
        INSERT INTO threads(id,agent_id,arguments,created_at) SELECT printf('t%04d', k),'assistant','{}',k FROM n`
      for (const [query, length] of [
        ["", 50],
        ["?limit=1001", 1000],
      ] as const) {
        const { threads, total, hasMore } = yield* page(query)
        expect([threads.length, threads[0]?.id, threads.at(-1)?.id, total, hasMore]).toEqual([
          length,
          "t1001",
          `t${String(1002 - length).padStart(4, "0")}`,
          1001,
          true,
        ])
      }
    }).pipe(Effect.provide(appLayer())),
  )

  it.effect("refuses invalid decimal limits and offsets with 400", () =>
    Effect.gen(function* () {
      const { get } = yield* listing
      for (const field of ["limit", "offset"]) {
        for (const value of ["", "-1", "1.5", "1e2", "bad", "9007199254740992"]) {
          const query = `?${field}=${value}`
          expect.soft((yield* get(query)).status, query).toBe(400)
        }
      }
    }).pipe(Effect.provide(appLayer())),
  )

  it.effect(
    "maintains all four totals through owner inheritance, ownerless insert, handoff, tombstone and delete",
    () =>
      Effect.gen(function* () {
        const { sql, page, scope } = yield* listing
        const totals = Effect.gen(function* () {
          const counts: number[] = []
          for (const level of ["admin", "owner"] as const) {
            yield* scope(level)
            for (const filter of ["", "&agent_id=assistant", "&agent_id=other"]) {
              const { total, threads, hasMore } = yield* page(`?limit=0${filter}`)
              expect([threads, hasMore]).toEqual([[], total > 0])
              counts.push(total)
            }
          }
          return counts
        })
        yield* thread("root", { owner })
        yield* thread("child", { parent: "root" })
        expect(yield* totals).toEqual([2, 2, 0, 2, 2, 0])
        yield* thread("cli")
        expect(yield* totals).toEqual([3, 3, 0, 2, 2, 0])
        yield* sql`UPDATE threads SET agent_id='other' WHERE id='child'`
        expect(yield* totals).toEqual([3, 2, 1, 2, 1, 1])
        yield* sql`UPDATE threads SET purged_at=9 WHERE id='child'`
        expect(yield* totals).toEqual([2, 2, 0, 1, 1, 0])
        yield* sql`DELETE FROM threads WHERE id='child'`
        expect(yield* totals).toEqual([2, 2, 0, 1, 1, 0])
        yield* sql`DELETE FROM threads WHERE id='root'`
        expect(yield* totals).toEqual([1, 1, 0, 0, 0, 0])
      }).pipe(Effect.provide(appLayer())),
  )
})
