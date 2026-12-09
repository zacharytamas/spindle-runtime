import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { appLayer, body, credential, json, open, unauthorized } from "#runtime/test/server/app.ts"
import { insert, terminate } from "#runtime/test/server/message-file-fixtures.ts"

describe("POST thread stop", () => {
  it.effect("checks bearer authentication, existence, and ownership before the body", () =>
    Effect.gen(function* () {
      const { id, send } = yield* open({ prefix: "/api" })
      const { headers } = yield* credential
      const sql = yield* SqlClient
      yield* sql`UPDATE api_keys SET scope='owner' WHERE name='operator'`
      yield* sql`UPDATE threads SET owner='key:other' WHERE id=${id}`
      yield* sql`INSERT INTO threads(id,agent_id,arguments,owner,purged_at,created_at)
        VALUES ('gone','assistant','{}','key:other',1,0)`
      const post = { method: "POST", body: "{}" }
      for (const thread of [id, "absent", "gone"]) {
        const r = yield* send(`${thread}/stop`, post)
        expect.soft([r.status, yield* json(r)], thread).toEqual([401, unauthorized])
      }
      for (const thread of ["absent", "gone"]) {
        const r = yield* send(`${thread}/stop`, { ...post, headers })
        expect.soft([r.status, yield* json(r)], thread).toEqual([404, body("thread_not_found", "Thread not found.")])
      }
      const denied = yield* send(`${id}/stop`, { ...post, headers })
      expect.soft([denied.status, yield* json(denied)]).toEqual([403, body("forbidden", "Thread access denied.")])
    }).pipe(Effect.provide(appLayer())),
  )

  for (const state of ["idle", "terminated"]) {
    it.effect(
      `repeated empty stops on an ${state === "idle" ? "idle" : "already terminated"} thread write nothing`,
      () =>
        Effect.gen(function* () {
          const { id, call } = yield* open({ prefix: "/api" })
          const { headers } = yield* credential
          const sql = yield* SqlClient
          yield* insert(id, "kept")
          yield* sql`UPDATE api_keys SET scope='owner' WHERE name='operator'`
          yield* sql`UPDATE threads SET owner='key:operator', work_held=1, run_since=1234, run_reason='handler_idle' WHERE id=${id}`
          if (state === "terminated") {
            yield* terminate(id)
          }
          const snapshot = Effect.gen(function* () {
            return {
              thread: yield* sql`SELECT * FROM threads WHERE id=${id}`,
              messages: yield* sql`SELECT * FROM messages WHERE thread_id=${id} ORDER BY seq`,
            }
          })
          const before = yield* snapshot
          yield* sql`CREATE TEMP TRIGGER no_idle_write BEFORE UPDATE ON threads
          BEGIN SELECT raise(ABORT,'stop updated a resting thread'); END`
          for (const content of [undefined, ""]) {
            const r = yield* call("stop", { method: "POST", headers, ...(content !== undefined && { body: content }) })
            expect([r.status, yield* json(r)]).toEqual([200, { status: "stopped" }])
            expect(yield* snapshot).toStrictEqual(before)
          }
          expect(before.thread[0]).toHaveProperty("stop_flow", null)
        }).pipe(Effect.provide(appLayer())),
    )
  }

  it.effect("rejects a nonempty stop body with 400", () =>
    Effect.gen(function* () {
      const { call } = yield* open({ prefix: "/api" })
      const { headers } = yield* credential
      for (const content of ["{}", " "]) {
        const r = yield* call("stop", { method: "POST", headers, body: content })
        expect(r.status, JSON.stringify(content)).toBe(400)
      }
    }).pipe(Effect.provide(appLayer())),
  )
})
