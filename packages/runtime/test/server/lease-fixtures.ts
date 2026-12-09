import { expect, it } from "@effect/vitest"
import { DateTime, Effect } from "effect"
import type { Layer, Scope } from "effect"
import { PlatformLive } from "#platform"
import { exists, query, setupWithPrefix, spindle, touch, until } from "#runtime/test/cli/processes.ts"
import type { Child } from "#runtime/test/cli/processes.ts"
import { endpointFixture as fixture } from "#runtime/test/server/app.ts"
import type { Files } from "#runtime/test/server/live.ts"

type Services = Layer.Success<typeof PlatformLive> | Scope.Scope

export const leaseTest = (title: string, body: (files: Files) => Effect.Effect<void, unknown, Services>) =>
  it.live(
    title,
    () =>
      setupWithPrefix("spindle-m5-lease-").pipe(
        Effect.flatMap(body),
        Effect.timeout("35 seconds"),
        Effect.scoped,
        Effect.provide(PlatformLive),
      ),
    45_000,
  )

export const serveArgs = (db: string) => ["serve", "--port", "0", "--db", db, fixture]
export const sendArgs = (db: string, id: string) => ["send", id, "--db", db, "--dir", fixture, "-m", "lease witness"]

export const heldSend = Effect.fn(function* (files: Files, id: string) {
  yield* touch(files.at("hold-model"))
  const send = yield* spindle(files.gate, sendArgs(files.db, id))
  yield* until("send to enter the model", exists(files.at(`model-entered-${send.pid}-1`)))
  yield* Effect.addFinalizer(() => Effect.ignore(touch(files.at("release-model"))))
  return send
})

// An absent migration has zero leases. Read the row opaquely so the build can choose its column names.
export const leases = Effect.fn(function* (db: string) {
  const schema = yield* query(db, "SELECT name FROM sqlite_schema WHERE type='table' AND name='server_lease'")
  return schema.length ? yield* query(db, "SELECT * FROM server_lease") : []
})

// Waits for a gate file that the child writes, and fails with its output when the child exits first.
export const atGate = Effect.fn(function* (child: Child, file: string) {
  const exited = yield* Effect.forkScoped(child.exit)
  yield* until(
    file,
    Effect.map(exists(file), (ready) => ready || exited.pollUnsafe() !== undefined),
  )
  expect(yield* exists(file), child.err.join("\n")).toBe(true)
})

export const servingOrExited = Effect.fn(function* (cli: Child) {
  const exited = yield* Effect.forkScoped(cli.exit)
  const address = () =>
    cli.err
      .find((line) => line.startsWith("spindle: listening "))
      ?.split(" ")
      .at(-1)
  yield* until(
    "serve to listen or exit",
    Effect.sync(() => address() !== undefined || exited.pollUnsafe() !== undefined),
  )
  const url = address()
  return url ? { kind: "listening" as const, cli, url } : { kind: "exited" as const, cli, code: yield* cli.exit }
})

// M5-2 fix round 1, note 5: the refusal names the winning lease's pid and the start time that lease stored.
export const refusedBy = Effect.fn(function* (cli: Child, code: number, pid: number, db: string) {
  const refusal = cli.err.join("\n")
  expect(code, refusal).toBeGreaterThan(0)
  expect(refusal).toMatch(new RegExp(`\\b${pid}\\b`, "u"))
  const [lease] = yield* query(db, "SELECT pid, started_at FROM server_lease")
  expect(lease?.pid).toBe(pid)
  expect(refusal).toContain(DateTime.formatIso(DateTime.makeUnsafe(Math.floor(Number(lease?.started_at) / 1000))))
})
