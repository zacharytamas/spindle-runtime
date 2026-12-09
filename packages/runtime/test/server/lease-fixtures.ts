import { expect, it } from "@effect/vitest"
import { Effect, type Layer, type Scope } from "effect"
import { PlatformLive } from "#platform"
import { type Child, exists, query, setupWithPrefix, spindle, touch, until } from "#runtime/test/cli/processes.ts"
import { fixture } from "#runtime/test/server/app.ts"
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

export const refusedBy = (cli: Child, code: number, pid: number) => {
  const refusal = cli.err.join("\n")
  expect(code, refusal).toBeGreaterThan(0)
  expect(refusal).toMatch(new RegExp(`\\b${pid}\\b`))
  // Accept a calendar date, time of day, or numeric epoch timestamp in the operator's diagnostic.
  expect(refusal.replace(String(pid), "")).toMatch(/\b(?:\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}:\d{2}|\d{10,})\b/)
}
