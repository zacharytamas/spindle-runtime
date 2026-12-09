import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { PlatformLive } from "#platform"
import { query, setup } from "#runtime/test/cli/processes.ts"
import { keyCommand } from "#runtime/test/server/live.ts"
import { inMemory } from "#runtime/test/store/contract-fixtures.ts"

describe("server keys", () => {
  it.effect("applies migration 0020_api_keys with unique names and digests", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient
      expect(yield* sql`SELECT name FROM spindle_schema_migrations WHERE migration_id=20`).toEqual([
        { name: "api_keys" },
      ])
      const indexes = yield* sql<{ name: string }>`SELECT name FROM pragma_index_list('api_keys') WHERE "unique"=1`
      const keys = []
      for (const { name } of indexes) {
        const columns = yield* sql<{ name: string }>`SELECT name FROM pragma_index_info(${name}) ORDER BY seqno`
        keys.push(columns.map((c) => c.name))
      }
      expect(keys).toStrictEqual(expect.arrayContaining([["hash"], ["name"]]))
    }).pipe(Effect.provide(inMemory)),
  )

  it.live(
    "key add issues distinct 256-bit credentials and key revoke timestamps only the named row",
    () =>
      Effect.gen(function* () {
        const files = yield* setup
        const keys = new Set<string>()
        for (const name of ["one", "two"]) {
          const added = yield* keyCommand(files, "add", name)
          expect(yield* added.exit, added.err.join("\n")).toBe(0)
          expect(added.out).toHaveLength(1)
          const key = added.out[0] ?? ""
          expect(/^[\da-f]{64}$/u.test(key)).toBe(true)
          expect(added.err.join("\n")).not.toContain(key)
          keys.add(key)
        }
        expect(keys.size).toBe(2)
        const revoke = yield* keyCommand(files, "revoke", "two")
        expect(yield* revoke.exit, revoke.err.join("\n")).toBe(0)
        expect(
          yield* query(files.db, "SELECT name, revoked_at IS NOT NULL AS revoked FROM api_keys ORDER BY name"),
        ).toEqual([
          { name: "one", revoked: 0 },
          { name: "two", revoked: 1 },
        ])
        for (const key of keys) {
          expect([...revoke.out, ...revoke.err].join("\n")).not.toContain(key)
        }
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    20_000,
  )
})
