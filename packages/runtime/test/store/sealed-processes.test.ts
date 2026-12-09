import { describe, expect, it } from "@effect/vitest"
import { Effect, Fiber, FileSystem } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { PlatformLive, platformName, SqliteLive } from "#platform"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { until } from "#runtime/test/cli/processes.ts"
import { withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"
import { openPreM4 } from "#runtime/test/store/pre-m4-fixture.ts"
import {
  opened,
  randomKey,
  raw,
  rawRows,
  referenceKeyId,
  referenceOpen,
  seedSealed as seed,
} from "#runtime/test/store/sealed-fixtures.ts"
import { callPeer, launch, otherRuntime, peer } from "#runtime/test/store/sealed-process-fixtures.ts"

describe("independent database openers", () => {
  it.live(
    "two gated first opens with different keys elect exactly one durable binding",
    () =>
      withDatabaseFile((db) =>
        Effect.gen(function* () {
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient
            yield* openPreM4
            yield* sql`INSERT INTO threads(id,agent_id,arguments,created_at) VALUES ('old','a','{}',1)`
            yield* sql`INSERT INTO thread_env(thread_id,name,value,type) VALUES ('old','TOKEN','before race','secret')`
          }).pipe(Effect.provide(SqliteLive({ filename: db })))
          const fs = yield* FileSystem.FileSystem
          const keys = [randomKey(), randomKey()] as const
          const children = yield* Effect.forEach(
            keys,
            (key, i) => Effect.forkScoped(launch(platformName, peer, ["race", db, "old", String(i)], key)),
            { concurrency: 2 },
          )
          for (const i of [0, 1]) {
            yield* until(`open ${i} ready`, fs.exists(`${db}.ready-${i}`))
          }
          yield* fs.writeFileString(`${db}.go`, "")
          const outputs = yield* Effect.forEach(children, Fiber.join, { concurrency: 2 })
          const answers = outputs.map((o) => {
            expect(o.code, o.err).toBe(0)
            for (const key of keys) {
              expect(o.out + o.err).not.toContain(key)
            }
            return JSON.parse(o.out)
          })
          expect(
            answers.filter((a) => a.value === "before race"),
            "number of first opens admitted",
          ).toHaveLength(1)
          const winner = answers[0].value === "before race" ? 0 : 1
          expect(answers[1 - winner]).toMatchObject({ error: "EncryptionKeyMismatch" })
          const key = keys[winner]
          expect(yield* raw(db, (sql) => sql`SELECT key_id FROM binding`)).toEqual([
            { key_id: yield* Effect.promise(() => referenceKeyId(key)) },
          ])
          expect((yield* callPeer(["read", db, "old"], key)).value).toBe("before race")
          expect((yield* callPeer(["read", db, "old"], keys[1 - winner])).error).toBe("EncryptionKeyMismatch")
        }),
      ),
    15_000,
  )
})

describe("cross-process keys", () => {
  it.live(
    "Node and Bun each open the other's authenticated row through a file database",
    () =>
      withDatabaseFile((db) =>
        Effect.gen(function* () {
          const key = randomKey()
          const id = yield* seed("from writer").pipe(Effect.provide(opened(db, key)))
          const [first] = yield* raw(db, rawRows)
          expect.assert(first)
          expect(yield* callPeer(["exchange", db, id], key, yield* otherRuntime)).toStrictEqual({
            runtime: platformName === "node" ? "bun" : "node",
            value: "from writer",
          })
          const read = yield* ThreadStore.use((s) => s.getEnv(id, "TOKEN")).pipe(Effect.provide(opened(db, key)))
          expect(read?.value).toBe("from peer")
          const [second] = yield* raw(db, rawRows)
          expect.assert(second)
          for (const [row, value] of [
            [first, "from writer"],
            [second, "from peer"],
          ] as const) {
            expect(yield* Effect.promise(() => referenceOpen(key, id, "TOKEN", row.payload))).toBe(value)
          }
        }),
      ),
    15_000,
  )

  it.live(
    "independent memory databases share a key only within one process",
    () =>
      Effect.gen(function* () {
        const [a, b] = yield* Effect.all([callPeer(["memory"]), callPeer(["memory"])], { concurrency: 2 })
        for (const pair of [a, b]) {
          expect(pair.first).toMatch(/^[0-9a-f]{32}$/u)
          expect(pair.second).toBe(pair.first)
        }
        expect(a.first).not.toBe(b.first)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    15_000,
  )
})
