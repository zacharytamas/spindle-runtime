import { defineEffect } from "@standardagents/spec"
import type { ThreadState } from "@standardagents/spec"
import { Effect, Function, Logger } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { z } from "zod"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { createThread, stateAtRest } from "#runtime/execution/trigger.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import type { ExtendedSetup } from "#runtime/test/spindle-driver.ts"

export const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu

// Give worker tests the on-disk input of a previous process, even on the tests-first base.
// Never repair a migrated file. The separate migration test opens a fresh store without this fixture.
export const seedSchema = Effect.gen(function* () {
  const sql = yield* SqlClient
  if ((yield* sql`SELECT 1 FROM spindle_schema_migrations WHERE migration_id=22`).length === 0) {
    yield* sql`CREATE TABLE IF NOT EXISTS effects (
      id TEXT PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES threads(id), name TEXT NOT NULL,
      target TEXT NOT NULL, args TEXT NOT NULL, scheduled_at INTEGER NOT NULL, created_at INTEGER NOT NULL,
      flow_id TEXT)`
  }
})

export const seedEffect = Effect.fn(function* (
  thread: string,
  values: {
    name?: string
    target?: string
    args?: Record<string, unknown>
    due?: number
    created?: number
    flow?: string
  } = {},
) {
  yield* seedSchema
  const sql = yield* SqlClient
  const id = crypto.randomUUID()
  const { name = "alarm", target = name, args = { label: "original" }, due = 0, created = 0, flow = null } = values
  yield* sql`INSERT INTO effects (id,thread_id,name,target,args,scheduled_at,created_at,flow_id)
    VALUES (${id},${thread},${name},${target},${JSON.stringify(args)},${due},${created},${flow})`
  return id
})

export const rowsOf = (id: string) =>
  SqlClient.use(
    (sql) =>
      sql`SELECT id,name,target,args,flow_id,scheduled_at,created_at FROM effects WHERE thread_id=${id} ORDER BY scheduled_at,created_at`,
  )

export const own = Effect.gen(function* () {
  const { id } = yield* createThread("assistant")
  return yield* stateAtRest(id)
})

export const alarm = (run: (state: ThreadState, label: string) => Promise<void> | void = Function.constVoid) =>
  defineEffect("Record the alarm", z.object({ label: z.string() }), (state: ThreadState, { label }) =>
    run(state, label),
  )

export const worker = (
  effects?: NonNullable<ExtendedSetup["effects"]>,
  setup: Partial<ExtendedSetup> = {},
  options: Parameters<typeof makeLayer>[1] = {},
) => makeLayer({ provider: new ScriptedProvider([]), effects: effects ?? { alarm: alarm() }, ...setup }, options)

// The messages of the warnings the runtime logs.
export const warnings = (messages: string[]) =>
  Logger.layer([
    Logger.make(({ logLevel, message }) => {
      if (logLevel === "Warn") {
        messages.push(Array.isArray(message) ? message.join(" ") : String(message))
      }
    }),
  ])
