import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { processId } from "#platform"
import { refuseLease, Serving } from "#runtime/store/lease.ts"
import { external } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { inMemory } from "#runtime/test/store/contract-fixtures.ts"

const pending = { kind: "message", message: { role: "user", content: "pending" } } as const
const absentPid = 2147483647

// M5-2 fix round 1, note 4: a lease belongs to the holder that took it, not to whichever process has its pid now.
describe("server lease ownership", () => {
  it.effect("a lease another holder took under this process's pid stays live, and no repair commits under it", () =>
    Effect.gen(function* () {
      const threads = yield* ThreadStore
      const runs = yield* RunStore
      const sql = yield* SqlClient
      const thread = yield* threads.createThread({ agentId: "assistant" })
      yield* sql`INSERT INTO holders (id, pid) VALUES ('recycled', ${processId})`
      yield* sql`INSERT INTO server_lease (slot, holder_id, pid, started_at) VALUES (1, 'recycled', ${processId}, 7)`
      yield* runs.admit(thread.id, pending, { holder: "recycled", flowId: "lost" }, external)
      expect(yield* Effect.flip(refuseLease(sql))).toMatchObject({ _tag: "ServerLeased", pid: processId, startedAt: 7 })
      expect(yield* runs.recoverLost(thread.id)).toEqual([])
      expect((yield* threads.getThread(thread.id)).status.state).toBe("running")
    }).pipe(Effect.provide(inMemory)),
  )

  it.effect("the server's own lease lets its recovery settle a dead holder's run", () =>
    Effect.gen(function* () {
      const threads = yield* ThreadStore
      const runs = yield* RunStore
      const thread = yield* threads.createThread({ agentId: "assistant" })
      yield* runs.acquireHolder({ id: "dead", pid: absentPid })
      yield* runs.admit(thread.id, pending, { holder: "dead", flowId: "lost" }, external)
      yield* runs.acquireHolder({ id: "server", pid: processId }).pipe(Effect.provideService(Serving, true))
      expect(yield* SqlClient.use((sql) => sql`SELECT holder_id FROM server_lease`)).toEqual([{ holder_id: "server" }])
      expect(yield* runs.recoverLost(thread.id)).toEqual([thread.id])
      expect((yield* threads.getThread(thread.id)).status).toMatchObject({ state: "failed", reason: "execution_lost" })
    }).pipe(Effect.scoped, Effect.provide(inMemory)),
  )
})
