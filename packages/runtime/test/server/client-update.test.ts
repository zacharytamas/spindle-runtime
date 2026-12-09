import { describe, expect, it } from "@effect/vitest"
import { Effect, Latch } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { stateAtRest } from "#runtime/execution/trigger.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { spindle } from "#runtime/test/cli/processes.ts"
import { appLayer, body, credential, json, open, unauthorized } from "#runtime/test/server/app.ts"
import { invalidTags, limitTags, writeBody } from "#runtime/test/server/client-write-fixtures.ts"
import { leaseTest } from "#runtime/test/server/lease-fixtures.ts"
import { listen, seed } from "#runtime/test/server/live.ts"

const updating = Effect.gen(function* () {
  const app = yield* open({ prefix: "/service/v1" })
  const { headers } = yield* credential
  const patch = (id: string, data: unknown) => app.send(id, writeBody("PATCH", data, headers))
  return { ...app, patch, headers }
})

describe("client thread update", () => {
  it.effect("checks authentication, existence, and ownership before decoding tags", () =>
    Effect.gen(function* () {
      const { send, patch } = yield* updating
      const sql = yield* SqlClient
      yield* sql`UPDATE api_keys SET scope='owner' WHERE name='operator'`
      yield* sql`INSERT INTO threads(id, agent_id, arguments, created_at, owner, purged_at)
        VALUES ('mine','assistant','{}',1,'key:operator',NULL),
               ('theirs','assistant','{}',1,'key:other',NULL),
               ('gone','assistant','{}',1,'key:other',123)`
      const forbidden = body("forbidden", "Thread access denied.")
      const missing = body("thread_not_found", "Thread not found.")
      for (const which of ["mine", "missing"]) {
        const r = yield* send(which, writeBody("PATCH", {}))
        expect.soft([r.status, yield* json(r)], which).toEqual([401, unauthorized])
      }
      for (const [which, status, expected] of [
        ["missing", 404, missing],
        ["gone", 404, missing],
        ["theirs", 403, forbidden],
      ] as const) {
        for (const data of [{}, { tags: ["updated"] }]) {
          const r = yield* patch(which, data)
          expect.soft([r.status, yield* json(r)], which).toEqual([status, expected])
        }
      }
      const own = yield* patch("mine", { tags: ["mine"] })
      expect.soft(own.status).toBe(200)
      yield* sql`UPDATE api_keys SET scope='admin' WHERE name='operator'`
      expect.soft((yield* patch("theirs", { tags: ["admin"] })).status).toBe(200)
    }).pipe(Effect.provide(appLayer())),
  )

  leaseTest("only an admin key can update a thread created by spindle run", (f) =>
    Effect.gen(function* () {
      const id = yield* seed(f)
      const server = yield* listen(f, ["--prefix", "/service"])
      for (const scope of ["owner", "admin"]) {
        const flags = scope === "admin" ? ["--admin"] : []
        const key = yield* spindle(f.gate, ["key", "add", scope, ...flags, "--db", f.db])
        expect(yield* key.exit, key.err.join("\n")).toBe(0)
        const headers = { authorization: `Bearer ${key.out[0]}` }
        const init = writeBody("PATCH", { tags: [scope] }, headers)
        const r = yield* Effect.promise((signal) => fetch(`${server.url}/service/threads/${id}`, { ...init, signal }))
        expect.soft(r.status, scope).toBe(scope === "admin" ? 200 : 403)
        if (scope === "admin") {
          expect.soft(yield* json(r)).toMatchObject({ id, user_id: null, tags: ["admin"] })
        }
      }
    }),
  )

  it.effect("replaces tags, projects current secrets, and floors created_at on a terminated thread", () =>
    Effect.gen(function* () {
      const { id, send, patch, headers } = yield* updating
      const sql = yield* SqlClient
      const marker = crypto.randomUUID()
      const state = yield* stateAtRest(id)
      yield* Effect.promise(() => state.setEnv("TAG_TOKEN", marker, { type: "secret" }))
      yield* sql`UPDATE threads SET owner='key:operator', tags='["old"]', created_at=1726123456987654,
        terminated_at=1726123456999999 WHERE id=${id}`
      const tags = [marker, ...limitTags.slice(1)]
      const projected = ["[redacted]", ...tags.slice(1)]
      const updated = yield* patch(id, { tags, ignored: true })
      expect([updated.status, yield* json(updated)]).toEqual([
        200,
        { id, agent_id: "assistant", user_id: "key:operator", tags: projected, created_at: 1_726_123_456 },
      ])
      expect((yield* (yield* ThreadStore).getThread(id)).tags).toEqual(tags)
      const read = yield* send(id, { headers })
      expect(read.status).toBe(200)
      expect(yield* json(read)).toMatchObject({ thread: { tags: projected, terminated: 1_726_123_456_999_999 } })
      const cleared = yield* patch(id, { tags: [] })
      expect(cleared.status).toBe(200)
      expect(yield* json(cleared)).toMatchObject({ tags: [] })
      expect(yield* json(yield* send(id, { headers }))).toMatchObject({ thread: { tags: [] } })
    }).pipe(Effect.provide(appLayer())),
  )

  it.effect("answers 423 and keeps the tags of a thread a deletion marked", () =>
    Effect.gen(function* () {
      const { id, patch } = yield* updating
      const sql = yield* SqlClient
      yield* sql`UPDATE threads SET owner='key:operator', tags='["old"]', terminated_at=2, deleting_at=2 WHERE id=${id}`
      const refused = yield* patch(id, { tags: ["late"] })
      expect([refused.status, yield* json(refused)]).toEqual([423, body("thread_terminated", "Thread is terminated.")])
      expect((yield* (yield* ThreadStore).getThread(id)).tags).toEqual(["old"])
    }).pipe(Effect.provide(appLayer())),
  )

  it.effect("answers with the row the update wrote when a handoff lands while the body arrives", () =>
    Effect.gen(function* () {
      const { id, handle, headers } = yield* updating
      const sql = yield* SqlClient
      const pulled = yield* Latch.make()
      const release = Promise.withResolvers<undefined>()
      const tags = new TextEncoder().encode(JSON.stringify({ tags: ["after"] }))
      const stream = new ReadableStream<Uint8Array>(
        {
          pull: async (controller) => {
            pulled.openUnsafe()
            await release.promise
            controller.enqueue(tags)
            controller.close()
          },
        },
        { highWaterMark: 0 },
      )
      const init = { method: "PATCH", headers, body: stream, duplex: "half" as const }
      const pending = handle(new Request(`http://test/service/v1/threads/${id}`, init))
      yield* pulled.await
      yield* sql`UPDATE threads SET agent_id='handed_off' WHERE id=${id}`
      release.resolve(undefined)
      const r = yield* Effect.promise(() => pending)
      expect([r.status, yield* json(r)]).toEqual([
        200,
        expect.objectContaining({ id, agent_id: "handed_off", tags: ["after"] }),
      ])
    }).pipe(Effect.provide(appLayer())),
  )

  it.effect("refuses a response whose stable identifier would redact and keeps the earlier tags", () =>
    Effect.gen(function* () {
      const { id, patch } = yield* updating
      const sql = yield* SqlClient
      yield* sql`UPDATE threads SET tags = '["before"]' WHERE id = ${id}`
      const state = yield* stateAtRest(id)
      yield* Effect.promise(() => state.setEnv("ID_PART", id.slice(0, 12), { type: "secret" }))
      const r = yield* patch(id, { tags: ["sample"] })
      expect([r.status, yield* json(r)]).toEqual([500, body("internal_error", "Internal server error.")])
      expect(yield* sql`SELECT tags FROM threads WHERE id = ${id}`).toEqual([{ tags: '["before"]' }])
    }).pipe(Effect.provide(appLayer())),
  )

  it.effect("rejects empty, unknown-only, and invalid tag updates and preserves existing tags", () =>
    Effect.gen(function* () {
      const { id, patch, send, headers } = yield* updating
      const sql = yield* SqlClient
      yield* sql`UPDATE threads SET tags='["keep"]' WHERE id=${id}`
      for (const [label, data] of [
        ["empty object", {}],
        ["unknown only", { other: [] }],
        ...invalidTags.map(([name, tags]) => [name, { tags }]),
      ] as const) {
        const r = yield* patch(id, data)
        expect.soft(r.status, String(label)).toBe(400)
      }
      expect(yield* json(yield* send(id, { headers }))).toMatchObject({ thread: { tags: ["keep"] } })
    }).pipe(Effect.provide(appLayer())),
  )
})
