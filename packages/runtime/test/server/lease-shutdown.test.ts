import { describe, expect } from "@effect/vitest"
import { Context, Effect, Layer } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { SqliteLive } from "#platform"
import { exists, query, spindle, stored, touch, until } from "#runtime/test/cli/processes.ts"
import { leases, leaseTest } from "#runtime/test/server/lease-fixtures.ts"
import { type Files, listen, seed } from "#runtime/test/server/live.ts"

const activeServer = Effect.fn(function* (f: Files) {
  const id = yield* seed(f)
  const server = yield* listen(f)
  yield* touch(f.at("hold-model"))
  expect((yield* server.call(id, "queue", { method: "POST", body: "active" })).status).toBe(202)
  yield* until("a model run held by the server", exists(f.at(`model-entered-${server.cli.pid}-1`)))
  yield* Effect.addFinalizer(() => Effect.ignore(touch(f.at("release-model"))))
  return { id, server: server.cli }
})

// M5-2 fix round 1, finding 2: shutdown exits 0 only when its run settled and its holder and lease were deleted.
describe("server lease shutdown", () => {
  leaseTest("a shutdown with an active run settles it and deletes the lease", (f) =>
    Effect.gen(function* () {
      const { id, server } = yield* activeServer(f)
      yield* server.signal("SIGTERM")
      expect(yield* server.exit, server.err.join("\n")).toBe(0)
      expect((yield* stored(f.db, id)).status).toEqual(["idle", "aborted_by_user"])
      expect(yield* leases(f.db)).toEqual([])
      expect(yield* query(f.db, "SELECT id FROM holders WHERE pid=?", [server.pid])).toEqual([])
    }),
  )

  leaseTest("a shutdown that another writer locks out exits non-zero and names what it left", (f) =>
    Effect.gen(function* () {
      const { id, server } = yield* activeServer(f)
      const lock = Context.get(yield* Layer.build(Layer.fresh(SqliteLive({ filename: f.db }))), SqlClient)
      yield* lock.unsafe("BEGIN IMMEDIATE")
      yield* server.signal("SIGTERM")
      const code = yield* server.exit
      yield* lock.unsafe("ROLLBACK")
      const refusal = server.err.join("\n")
      expect(code, refusal).toBe(1)
      for (const left of [`thread ${id} reads running`, "its holder row remains", "its lease remains"])
        expect(refusal).toContain(left)
      expect((yield* stored(f.db, id)).status).toEqual(["running", null])
      expect(yield* leases(f.db)).toMatchObject([{ pid: server.pid }])
      const status = yield* spindle(f.gate, ["status", id, "--db", f.db])
      expect(yield* status.exit, status.err.join("\n")).toBe(0)
      expect(status.out[0]).toMatch(/^failed execution_lost /)
    }),
  )
})
