import { describe, expect } from "@effect/vitest"
import { Effect } from "effect"
import { type Child, exists, query, spindle, stored, touch, until } from "#runtime/test/cli/processes.ts"
import { heldSend, leaseTest, serveArgs } from "#runtime/test/server/lease-fixtures.ts"
import { seed } from "#runtime/test/server/live.ts"

const preload = decodeURIComponent(
  new URL("../../../conformance/fixtures/endpoints/lease-gate.mjs", import.meta.url).pathname,
)
const options = (thread: string, mode: string) => ({
  preload,
  env: { SPINDLE_LEASE_THREAD: thread, SPINDLE_LEASE_GATE: mode },
})
const atGate = Effect.fn(function* (child: Child, file: string) {
  const exited = yield* Effect.forkScoped(child.exit)
  yield* until(
    file,
    Effect.map(exists(file), (ready) => ready || exited.pollUnsafe() !== undefined),
  )
  expect(yield* exists(file), child.err.join("\n")).toBe(true)
})

describe("status repair", () => {
  leaseTest("status reports without repairing when serve takes the lease at the repair transaction", (f) =>
    Effect.gen(function* () {
      const id = yield* seed(f)
      const send = yield* heldSend(f, id)
      yield* send.signal("SIGKILL")
      yield* send.exit
      const before = yield* stored(f.db, id)
      expect(before.status).toEqual(["running", null])

      const copy = f.at("control.db")
      yield* query(f.db, "VACUUM INTO ?", [copy])
      const status = (db: string, mode: string) => spindle(f.gate, ["status", id, "--db", db], options(id, mode))
      const control = yield* status(copy, "record")
      expect(yield* control.exit, control.err.join("\n")).toBe(0)
      expect(control.out[0]).toMatch(/^failed execution_lost /)
      expect(yield* exists(f.at("repair-transaction"))).toBe(true)

      const reader = yield* status(f.db, "status")
      yield* Effect.addFinalizer(() => Effect.ignore(touch(f.at("status-resume"))))
      yield* atGate(reader, f.at("status-ready"))
      const server = yield* spindle(f.gate, serveArgs(f.db), options(id, "serve"))
      yield* Effect.addFinalizer(() => Effect.ignore(touch(f.at("serve-resume"))))
      // The server owns the database, but its own startup recovery has yet to run.
      yield* atGate(server, f.at("serve-ready"))
      expect(yield* stored(f.db, id)).toEqual(before)
      yield* touch(f.at("status-resume"))
      expect(yield* reader.exit, reader.err.join("\n")).toBe(0)
      expect.soft(reader.out[0]).toMatch(/^running /)
      expect(yield* stored(f.db, id)).toEqual(before)
    }),
  )
})
