import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { appLayer, body, credential, json, open, unauthorized } from "#runtime/test/server/app.ts"
import { insert, writeFile } from "#runtime/test/server/message-file-fixtures.ts"

describe("message and file route access", () => {
  for (const [method, path] of [
    ["GET", "messages"],
    ["GET", "fs/note"],
    ["DELETE", "messages/record"],
  ] as const) {
    it.effect(`${method} ${path} checks caller, thread existence and owner scope in order`, () =>
      Effect.gen(function* () {
        const app = yield* open({ prefix: "/api" })
        const { headers } = yield* credential
        const sql = yield* SqlClient
        const tombstone = yield* ThreadStore.use((store) => store.createThread({ agentId: "assistant" }))
        yield* sql`UPDATE threads SET owner='key:other', purged_at=123 WHERE id=${tombstone.id}`
        yield* sql`UPDATE threads SET owner='key:other' WHERE id=${app.id}`
        yield* sql`UPDATE api_keys SET scope='owner' WHERE name='operator'`
        yield* insert(app.id, "record")
        yield* writeFile(app.id, "/note", "readable", "text/plain")

        // An invalid query must not reveal thread existence or take precedence over access.
        const suffix = path === "messages" ? `${path}?limit=-1` : path
        for (const id of [app.id, "absent", tombstone.id]) {
          const r = yield* app.send(`${id}/${suffix}`, { method })
          expect.soft([r.status, yield* json(r)], id).toEqual([401, unauthorized])
        }
        for (const id of ["absent", tombstone.id]) {
          const r = yield* app.send(`${id}/${suffix}`, { method, headers })
          expect.soft([r.status, yield* json(r)], id).toEqual([404, body("thread_not_found", "Thread not found.")])
        }
        const denied = yield* app.call(suffix, { method, headers })
        expect.soft([denied.status, yield* json(denied)]).toEqual([403, body("forbidden", "Thread access denied.")])

        yield* sql`UPDATE threads SET owner='key:operator' WHERE id=${app.id}`
        expect.soft((yield* app.call(path, { method, headers })).status, "own thread").toBe(200)
        yield* sql`UPDATE api_keys SET scope='admin' WHERE name='operator'`
        yield* sql`UPDATE threads SET owner='key:other' WHERE id=${app.id}`
        if (method === "DELETE") {
          yield* insert(app.id, "second")
        }
        const adminPath = method === "DELETE" ? "messages/second" : path
        expect((yield* app.call(adminPath, { method, headers })).status, "admin on another owner's thread").toBe(200)
      }).pipe(Effect.provide(appLayer())),
    )
  }
})
