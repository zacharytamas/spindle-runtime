import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { vi } from "vitest"
import { stateAtRest } from "#runtime/execution/trigger.ts"
import { processKey } from "#runtime/store/sealed.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { setup } from "#runtime/test/cli/processes.ts"
import { seedChild } from "#runtime/test/execution/tree-fixtures.ts"
import { appLayer, body, credential, json, missing, open, unauthorized } from "#runtime/test/server/app.ts"
import type { Options } from "#runtime/test/server/app.ts"
import {
  children,
  conflict,
  invalidValues,
  posted,
  requestCipher,
  requestStatus,
  seedPending,
  staged,
} from "#runtime/test/server/bootstrap-fixtures.ts"

const prepare = Effect.fn(function* (options?: Options) {
  const { gate } = yield* setup
  vi.stubEnv("SPINDLE_GATE_DIR", gate)
  yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()))
  const app = yield* open(options, "bootstrap_parent")
  const row = yield* seedPending(app.id)
  const { headers } = yield* credential
  const path = `variables/${row.id}`
  const value = crypto.randomUUID()
  const post = (values?: Record<string, unknown>) => app.call(path, posted(headers, values ?? { BOOT_VALUE: value }))
  return { app, row, path, headers, value, post }
})

const reply = (r: Response) => Effect.map(json(r), (value) => [r.status, value])
const secretAt = (id: string) =>
  Effect.flatMap(stateAtRest(id), (s) =>
    Effect.promise(() =>
      s.env("BOOT_VALUE").catch((error: unknown) => {
        if (error instanceof Error && error.message.includes("BOOT_VALUE has no value")) {
          return undefined
        }
        throw error
      }),
    ),
  )

describe("bootstrap routes", () => {
  it.live("returns only the required and currently missing names to a caller with access to this parent", () =>
    Effect.gen(function* () {
      let allowed = false
      const { app, headers, path } = yield* prepare({ prefix: "/svc", policy: () => allowed })
      for (const method of ["GET", "POST"]) {
        expect(yield* reply(yield* app.send(`unknown/${path}`, { method }))).toStrictEqual([401, unauthorized])
        expect(yield* reply(yield* app.call(path, { method, headers }))).toStrictEqual([
          403,
          body("forbidden", "Thread access denied."),
        ])
      }
      allowed = true
      const other = yield* ThreadStore.use((s) => s.createThread({ agentId: "bootstrap_parent" }))
      for (const method of ["GET", "POST"]) {
        expect(yield* reply(yield* app.send(`${other.id}/${path}`, { method, headers }))).toStrictEqual([404, missing])
      }
      const get = () => Effect.flatMap(app.call(path, { headers }), reply)
      expect(yield* get()).toStrictEqual([200, { required: ["BOOT_VALUE"], missing: ["BOOT_VALUE"] }])
      const state = yield* stateAtRest(app.id)
      yield* Effect.promise(() => state.setEnv("BOOT_VALUE", crypto.randomUUID()))
      expect(yield* get()).toStrictEqual([200, { required: ["BOOT_VALUE"], missing: [] }])
    }).pipe(Effect.provide(appLayer())),
  )

  it.live("rejects an unknown name or an incomplete or malformed value map without storing any part", () =>
    Effect.gen(function* () {
      const { app, headers, path, row, value } = yield* prepare()
      // An incomplete map is told the names it misses, as GET tells them.
      const incomplete = { error: { ...invalidValues.error, missing: ["BOOT_VALUE"] } }
      for (const [wire, refusal] of [
        [JSON.stringify({ values: { BOOT_VALUE: value, EXTRA: value } }), invalidValues],
        ['{"values":{}}', incomplete],
        ['{"values":{"BOOT_VALUE":11}}', invalidValues],
        ["null", invalidValues],
        ["{", invalidValues],
      ] as const) {
        const response = yield* app.call(path, {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: wire,
        })
        expect(yield* reply(response)).toStrictEqual([400, refusal])
        expect(yield* requestStatus(row.id)).toEqual([{ status: "pending", sealed_values: null }])
        expect(yield* children(app.id)).toStrictEqual([])
      }
      expect((yield* app.call(path, posted(headers, { BOOT_VALUE: value }))).status).toBe(201)
    }).pipe(Effect.provide(appLayer())),
  )
})

describe("bootstrap staged values", () => {
  it.live("accepts exactly the names GET reports missing when a value is already staged", () =>
    Effect.gen(function* () {
      const app = yield* open({}, "bootstrap_parent")
      const value = crypto.randomUUID()
      const row = yield* staged(app.id, null, value)
      const { headers } = yield* credential
      const path = `variables/${row.id}`
      expect(yield* reply(yield* app.call(path, { headers }))).toStrictEqual([
        200,
        { required: ["BOOT_VALUE"], missing: [] },
      ])
      const boot = yield* app.call(path, posted(headers, {}))
      const [child] = yield* children(app.id)
      expect.assert(child, "the staged answer booted no child")
      expect(yield* reply(boot)).toStrictEqual([201, { reference: child.id }])
      expect(yield* secretAt(child.id)).toBe(value)
      expect(yield* requestStatus(row.id)).toEqual([{ status: "consumed", sealed_values: null }])
    }).pipe(Effect.provide(appLayer())),
  )
})

describe("bootstrap transfer", () => {
  it.live("boots with the stored payload and leaves the posted value only in the child's environment", () =>
    Effect.gen(function* () {
      const { app, row, path, headers, value, post } = yield* prepare()
      const store = yield* ThreadStore
      const sibling = yield* seedChild(app.id, "bootstrap_worker")
      const sql = yield* SqlClient
      yield* sql`UPDATE subagents SET relationship='work' WHERE reference=${sibling.id}`
      yield* sql`UPDATE threads SET initialized_at=1 WHERE id=${sibling.id}`
      const r = yield* post()
      const created = (yield* children(app.id)).filter((c) => c.id !== sibling.id)
      expect(created, "children added by this POST").toHaveLength(1)
      const [child] = created
      expect.assert(child)
      expect(yield* reply(r)).toStrictEqual([201, { reference: child.id }])
      expect(yield* store.getThread(child.id)).toMatchObject({
        agentId: "bootstrap_worker",
        creationArguments: { topic: "original topic" },
      })
      expect(yield* sql`SELECT thread_name FROM subagents WHERE reference=${child.id}`).toEqual([
        { thread_name: "original name" },
      ])
      expect([yield* secretAt(app.id), yield* secretAt(sibling.id), yield* secretAt(child.id)]).toStrictEqual([
        undefined,
        undefined,
        value,
      ])
      expect(yield* requestStatus(row.id)).toEqual([{ status: "consumed", sealed_values: null }])
      expect(yield* reply(yield* app.call(path, { headers }))).toStrictEqual([404, missing])
    }).pipe(Effect.provide(appLayer())),
  )
})

describe("bootstrap atomicity", () => {
  it.live("concurrent POSTs commit one child with one wake and give the loser a conflict", () =>
    Effect.gen(function* () {
      const { app, post, row } = yield* prepare()
      const sql = yield* SqlClient
      yield* sql`CREATE TABLE births(thread TEXT, wake INTEGER, payload TEXT)`
      yield* sql`CREATE TRIGGER observe_wake AFTER INSERT ON queue BEGIN INSERT INTO births VALUES(NEW.thread_id,NEW.wake,NEW.payload); END`
      const a = crypto.randomUUID()
      const b = crypto.randomUUID()
      const replies = yield* Effect.all([post({ BOOT_VALUE: a }), post({ BOOT_VALUE: b })], { concurrency: 2 })
      expect(yield* sql`SELECT wake,json_extract(payload,'$.content') AS content FROM births`).toEqual([
        { wake: 1, content: "original topic" },
      ])
      const made = yield* children(app.id)
      expect(made).toHaveLength(1)
      const [child] = made
      expect.assert(child)
      const results = yield* Effect.forEach(replies, reply, { concurrency: 1 })
      expect(results.toSorted((a, b) => Number(a[0]) - Number(b[0]))).toStrictEqual([
        [201, { reference: child.id }],
        [409, conflict],
      ])
      expect(yield* secretAt(child.id)).toBe(replies[0].status === 201 ? a : b)
      expect(yield* requestStatus(row.id)).toEqual([{ status: "consumed", sealed_values: null }])
    }).pipe(Effect.provide(appLayer())),
  )

  it.live("rolls back a rejected boot at commit and lets the same pending request succeed on retry", () =>
    Effect.gen(function* () {
      const { app, row, post } = yield* prepare()
      const sql = yield* SqlClient
      yield* sql`CREATE TABLE allowed(n INTEGER PRIMARY KEY)`
      yield* sql`CREATE TABLE blocked(n INTEGER REFERENCES allowed(n) DEFERRABLE INITIALLY DEFERRED)`
      yield* sql`CREATE TRIGGER abort_boot AFTER INSERT ON subagents BEGIN INSERT INTO blocked VALUES(1); END`
      const failed = yield* post()
      expect(yield* requestStatus(row.id)).toEqual([{ status: "pending", sealed_values: null }])
      expect(yield* children(app.id)).toStrictEqual([])
      expect(yield* sql`SELECT * FROM queue`).toStrictEqual([])
      expect(yield* sql`SELECT * FROM thread_env`).toStrictEqual([])
      yield* sql`DROP TRIGGER abort_boot`
      const retried = yield* post()
      expect(yield* children(app.id), "one committed child after removing the fault").toHaveLength(1)
      expect(yield* reply(failed)).toStrictEqual([500, body("internal_error", "Internal server error.")])
      expect(retried.status).toBe(201)
      expect(yield* requestStatus(row.id)).toEqual([{ status: "consumed", sealed_values: null }])
    }).pipe(Effect.provide(appLayer())),
  )
})

const storedText = SqlClient.use((sql) =>
  Effect.gen(function* () {
    const tables = yield* sql<{ name: string }>`SELECT name FROM sqlite_schema WHERE type='table'`
    const chunks: string[] = []
    for (const { name } of tables) {
      for (const row of yield* sql`SELECT * FROM ${sql(name)}`) {
        for (const value of Object.values(row)) {
          chunks.push(value instanceof Uint8Array ? new TextDecoder().decode(value) : String(value))
        }
      }
    }
    return chunks.join("\n")
  }),
)

describe("bootstrap confidentiality", () => {
  it.live("refuses plaintext and envelopes copied from another request or field", () =>
    Effect.gen(function* () {
      const { app, row, post, value } = yield* prepare()
      const other = yield* seedPending(app.id)
      const sql = yield* SqlClient
      for (const replacement of [JSON.stringify({ topic: value }), other.sealed_validated, row.sealed_input]) {
        yield* sql`UPDATE env_requests SET sealed_validated = ${replacement} WHERE id = ${row.id}`
        expect(yield* reply(yield* post())).toStrictEqual([500, body("internal_error", "Internal server error.")])
      }
      expect(yield* requestStatus(row.id)).toEqual([{ status: "pending", sealed_values: null }])
      expect(yield* children(app.id)).toEqual([])
    }).pipe(Effect.provide(appLayer())),
  )

  it.live("binds the sealed values to the request and keeps plaintext out of responses, logs and stored rows", () => {
    const logs: string[] = []
    return Effect.gen(function* () {
      const { app, row, path, post, value, headers } = yield* prepare()
      const sql = yield* SqlClient
      yield* sql`CREATE TABLE observed(sealed TEXT)`
      for (const op of ["INSERT", "UPDATE"]) {
        yield* sql.unsafe(`CREATE TRIGGER capture_${op} AFTER ${op} ON env_requests WHEN NEW.sealed_values IS NOT NULL
          BEGIN INSERT INTO observed VALUES(NEW.sealed_values); END`)
      }
      const before = yield* app.call(path, { headers })
      const rejected = yield* app.call(path, posted(headers, { BOOT_VALUE: value, [value]: value }))
      yield* sql`CREATE TRIGGER refuse_birth BEFORE INSERT ON subagents BEGIN SELECT RAISE(ABORT, 'boot refused'); END`
      const failed = yield* post()
      yield* sql`DROP TRIGGER refuse_birth`
      const accepted = yield* post()
      const replay = yield* post()
      const after = yield* app.call(path, { headers })
      const [saved] = yield* sql<{ sealed: string }>`SELECT sealed FROM observed`
      expect.assert(saved, "no request-bound ciphertext was written")
      const cipher = yield* Effect.promise(() => requestCipher(row.id, processKey))
      expect(yield* Effect.promise(() => cipher.open(saved.sealed))).toStrictEqual({ BOOT_VALUE: value })
      const other = yield* Effect.promise(() => requestCipher(crypto.randomUUID(), processKey))
      yield* Effect.promise(() => expect(other.open(saved.sealed)).rejects.toThrow(Error))
      expect(yield* requestStatus(row.id)).toEqual([{ status: "consumed", sealed_values: null }])
      const outputs = yield* Effect.forEach([before, rejected, failed, accepted, replay, after], reply, {
        concurrency: 1,
      })
      expect(outputs.map(([status]) => status)).toStrictEqual([200, 400, 500, 201, 409, 404])
      expect(outputs[1]).toStrictEqual([400, invalidValues])
      expect(outputs[2]).toStrictEqual([500, body("internal_error", "Internal server error.")])
      expect(outputs[4]).toStrictEqual([409, conflict])
      expect(logs.some((line) => line.includes("500"))).toBe(true)
      expect(JSON.stringify(outputs)).not.toContain(value)
      expect(logs.join("\n")).not.toContain(value)
      expect(yield* storedText).not.toContain(value)
    }).pipe(Effect.provide(appLayer(logs)))
  })
})
