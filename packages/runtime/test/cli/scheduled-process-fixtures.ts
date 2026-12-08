import { expect } from "@effect/vitest"
import { Effect, FileSystem, Option } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { RunStore } from "#runtime/store/RunStore.ts"
import { entries, exists, lines, query, setup, until } from "#runtime/test/cli/processes.ts"
import { seedEffect, seedSchema } from "#runtime/test/execution/scheduled-fixtures.ts"
import { seed } from "#runtime/test/server/live.ts"
import type { Files } from "#runtime/test/server/live.ts"
import { storeAt } from "#runtime/test/store/contract-fixtures.ts"

export const prepare = Effect.gen(function* prepare() {
  const files = yield* setup
  const thread = yield* seed(files)
  yield* seedSchema.pipe(Effect.provide(storeAt(files.db)))
  return { ...files, thread, key: crypto.randomUUID() }
})

type Prepared = Effect.Success<typeof prepare>
export const schedule = (
  f: Prepared,
  options: { due?: number; key?: string; hold?: boolean | "forever"; target?: string; thread?: string } = {}
) =>
  seedEffect(options.thread ?? f.thread, {
    args: { key: options.key ?? f.key, hold: options.hold ?? false },
    target: options.target ?? "alarm",
    due: options.due ?? 0,
  }).pipe(Effect.provide(storeAt(f.db)))

export const lease = (f: Files, id: string) => query(f.db, "SELECT flow_id FROM effects WHERE id=?", [id])
export const attempts = (f: Files) =>
  Effect.gen(function* attempts() {
    if (!(yield* exists(f.at("attempts")))) {
      return []
    }
    return (yield* lines(f.at("attempts"))).map(
      (line) => JSON.parse(line) as { pid: number; flow: string; key: string }
    )
  })

export const acted = (f: Files, pid: number) => exists(f.at(`acted-${pid}`))
export const content = (f: Files, name: string) => FileSystem.FileSystem.use((fs) => fs.readFileString(f.at(name)))

// Bound a missing base behavior, then assert on the actual record. The timeout only stops waiting.
export const observe = <E, R>(what: string, condition: Effect.Effect<boolean, E, R>) =>
  until(what, condition).pipe(Effect.timeoutOption("5 seconds"), Effect.map(Option.isSome))

export const waitForReceipt = (f: Files, id: string) =>
  Effect.gen(function* waitForReceipt() {
    yield* observe(
      "the effect receipt",
      Effect.map(lease(f, id), (rows) => rows.length === 0)
    )
    expect(yield* lease(f, id)).toEqual([])
  })

export const heldAction = (f: Files) =>
  observe(
    "an external action",
    Effect.map(entries(f.gate), (names) => names.some((name) => name.startsWith("acted-")))
  )

// A committed direct claim, before any handler could enter, owned by a live real process.
// The force command must handle this durable boundary without access to that process's callbacks.
export const claimBeforeEntry = Effect.fn(function* claimBeforeEntry(f: Prepared, pid: number) {
  const sql = yield* SqlClient
  const [owner] = yield* sql<{ id: string }>`SELECT id FROM holders WHERE pid=${pid}`
  expect.assert(owner)
  const flow = crypto.randomUUID()
  const runs = yield* RunStore
  const id = yield* sql.withTransaction(
    Effect.gen(function* id() {
      yield* runs.claimDirect(f.thread, { holder: owner.id, flowId: flow })
      return yield* seedEffect(f.thread, { args: { key: f.key }, flow })
    })
  )
  return { flow, id }
})
