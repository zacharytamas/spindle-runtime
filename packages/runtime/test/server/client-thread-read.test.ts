import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { stateAtRest } from "#runtime/execution/trigger.ts"
import { publicMessages } from "#runtime/index.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { appLayer, body, credential, json, open } from "#runtime/test/server/app.ts"

const sample = decodeURIComponent(new URL("../../../conformance/fixtures/client-api", import.meta.url).pathname)
const internalError = body("internal_error", "Internal server error.")
const created = 1_726_123_456_987_654
const since = created + 93_011
const ended = since + 341

// These reads isolate the representation. The scope matrix exercises the production policy separately.
const reading = Effect.fn(function* (agentId = "assistant") {
  const app = yield* open({ prefix: "/service", policy: () => true }, agentId)
  const { headers } = yield* credential
  return { id: app.id, get: (id = app.id) => app.send(id, { headers }) }
})

describe("client thread read", () => {
  it.effect(
    "returns the exact ownerless ThreadRead with whole-second created_at and state.status() in microseconds",
    () =>
      Effect.gen(function* () {
        const { id, get } = yield* reading()
        const sql = yield* SqlClient
        yield* sql`UPDATE threads SET created_at=${created}, run_since=${since} WHERE id=${id}`
        const state = yield* stateAtRest(id)
        const status = yield* Effect.promise(() => state.status())
        expect(status).toEqual({ state: "idle", since, reason: null })
        const r = yield* get()
        expect([r.status, yield* json(r)]).toEqual([
          200,
          {
            thread: {
              id,
              agent_id: "assistant",
              user_id: null,
              tags: [],
              parent: null,
              terminated: null,
              created_at: 1_726_123_456,
            },
            agent: { id: "assistant", title: "assistant", side_a_backing: "prompt", side_b_backing: "human" },
            status,
          },
        ])
        expect(r.headers.get("content-type")).toMatch(/^application\/json\b/u)
      }).pipe(Effect.provide(appLayer())),
  )

  it.effect("reads an owned terminated child with its parent, tags, raw handoff reason, and microsecond times", () =>
    Effect.gen(function* () {
      const { id, get } = yield* reading()
      const sql = yield* SqlClient
      yield* sql`INSERT INTO threads(id, parent_id, agent_id, arguments, owner, tags,
          created_at, terminated_at, run_since, run_reason)
        VALUES ('child', ${id}, 'assistant', '{}', 'key:operator', '["one","two"]', ${created}, ${ended}, ${since}, 'handoff')`
      const state = yield* stateAtRest("child")
      const status = yield* Effect.promise(() => state.status())
      expect(status).toEqual({ state: "idle", since, reason: "handoff" })
      const r = yield* get("child")
      expect([r.status, yield* json(r)]).toEqual([
        200,
        {
          thread: {
            id: "child",
            agent_id: "assistant",
            user_id: "key:operator",
            tags: ["one", "two"],
            parent: id,
            terminated: ended,
            created_at: 1_726_123_456,
          },
          agent: { id: "assistant", title: "assistant", side_a_backing: "prompt", side_b_backing: "human" },
          status,
        },
      ])
    }).pipe(Effect.provide(appLayer())),
  )

  it.effect("returns agent null and the raw unknown reason when the definition has gone", () =>
    Effect.gen(function* () {
      const { id, get } = yield* reading("retired_agent")
      yield* SqlClient.use(
        (sql) => sql`UPDATE threads SET run_state='failed', run_reason='vendor.future-Reason',
        run_since=${since} WHERE id=${id}`,
      )
      const r = yield* get()
      expect(r.status).toBe(200)
      expect(yield* json(r)).toMatchObject({
        thread: { id, agent_id: "retired_agent" },
        agent: null,
        status: { state: "failed", reason: "vendor.future-Reason", since },
      })
    }).pipe(Effect.provide(appLayer())),
  )

  it.effect("projects tags, title, description, and icon with the reading thread's current secrets", () =>
    Effect.gen(function* () {
      const { id, get } = yield* reading("sample/labeled")
      const sibling = yield* ThreadStore.use((store) => store.createThread({ agentId: "sample/labeled" }))
      const marker = "fixture-label"
      const state = yield* stateAtRest(id)
      const sql = yield* SqlClient
      yield* sql`UPDATE threads SET tags=${JSON.stringify(["visible", marker])} WHERE id IN (${id}, ${sibling.id})`
      const check = Effect.fn(function* (which: string, label: string) {
        const r = yield* get(which)
        expect(r.status).toBe(200)
        expect(yield* json(r)).toMatchObject({
          thread: { tags: ["visible", label] },
          agent: {
            id: "sample/labeled",
            title: label,
            description: `Description with ${label}`,
            icon: label,
            side_a_backing: "human",
            side_b_backing: "handler",
          },
        })
      })
      yield* check(id, marker)
      yield* Effect.promise(() => state.setEnv("CURRENT_LABEL", marker, { type: "secret" }))
      yield* check(id, "[redacted]")
      yield* check(sibling.id, marker)
    }).pipe(Effect.provide(appLayer([], sample))),
  )

  it.effect("refuses a thread read when a stable identifier contains a currently classified value", () =>
    Effect.gen(function* () {
      const { id, get } = yield* reading()
      const state = yield* stateAtRest(id)
      const classified = id.slice(0, 12)
      yield* Effect.promise(() => state.setEnv("ID_PART", classified, { type: "secret" }))
      const r = yield* get()
      const value = yield* json(r)
      expect([r.status, value]).toEqual([500, { error: { code: expect.any(String), message: expect.any(String) } }])
      expect(JSON.stringify(value)).not.toContain(classified)
    }).pipe(Effect.provide(appLayer())),
  )

  it.effect("maps a thread store failure to a fixed 500 envelope without exposing its text", () =>
    Effect.gen(function* () {
      const { id, get } = yield* reading()
      const sql = yield* SqlClient
      // SQLite itself rejects a read of this view. The missing source name appears in the store error.
      yield* sql`ALTER TABLE threads RENAME TO saved_threads`
      yield* sql`CREATE VIEW threads AS SELECT * FROM private_store_diagnostic`
      const broken = yield* Effect.result(sql`SELECT * FROM threads WHERE id=${id}`)
      expect(broken).toMatchObject({ _tag: "Failure" })
      const r = yield* get()
      expect([r.status, yield* json(r)]).toEqual([500, internalError])
    }).pipe(Effect.provide(appLayer())),
  )

  it.effect("publicMessages replaces only a classified attachment MIME type with application/octet-stream", () =>
    Effect.gen(function* () {
      const { id } = yield* open()
      const state = yield* stateAtRest(id)
      const marker = "mime-marker"
      const attachment = {
        type: "file",
        id: "sample",
        path: "/sample.bin",
        name: "sample.bin",
        size: 1,
        mimeType: `application/${marker}`,
      }
      const refs = [
        attachment,
        { ...attachment, id: "plain", path: "/sample.txt", name: "sample.txt", mimeType: "text/plain" },
      ]
      const record = yield* Effect.promise(() => state.injectMessage({ role: "user", content: "two attachments" }))
      yield* SqlClient.use((sql) => sql`UPDATE messages SET attachments=${JSON.stringify(refs)} WHERE id=${record.id}`)
      const types = (attachments: typeof record.attachments) => attachments?.map((a) => a.mimeType)
      expect(types((yield* Effect.promise(() => state.getMessage(record.id)))?.attachments)).toEqual([
        attachment.mimeType,
        "text/plain",
      ])
      yield* Effect.promise(() => state.setEnv("MIME_MARKER", marker, { type: "secret" }))
      const page = yield* Effect.promise(() => publicMessages(state))
      expect(types(page.messages.find((m) => m.id === record.id)?.attachments)).toEqual([
        "application/octet-stream",
        "text/plain",
      ])
      expect(types((yield* Effect.promise(() => state.getMessage(record.id)))?.attachments)).toEqual([
        attachment.mimeType,
        "text/plain",
      ])
    }).pipe(Effect.provide(appLayer())),
  )

  it.effect("publicMessages refuses when an attachment path or id holds a classified value", () =>
    Effect.gen(function* () {
      const { id } = yield* open()
      const state = yield* stateAtRest(id)
      const dirSecret = "secret-vault-dir"
      const idSecret = "secret-version-id"
      const record = yield* Effect.promise(() => state.injectMessage({ role: "user", content: "attached" }))
      const byPath = [
        {
          type: "file",
          id: "att-1",
          path: `/${dirSecret}/report.txt`,
          name: "report.txt",
          size: 1,
          mimeType: "text/plain",
        },
      ]
      yield* SqlClient.use(
        (sql) => sql`UPDATE messages SET attachments=${JSON.stringify(byPath)} WHERE id=${record.id}`,
      )
      yield* Effect.promise(() => state.setEnv("DIR_SECRET", dirSecret, { type: "secret" }))
      yield* Effect.promise(() => expect(publicMessages(state)).rejects.toThrow(/attachment identifier/u))
      const byId = [
        {
          type: "file",
          id: idSecret,
          path: "/clean/report.txt",
          name: "report.txt",
          size: 1,
          mimeType: "text/plain",
        },
      ]
      yield* SqlClient.use((sql) => sql`UPDATE messages SET attachments=${JSON.stringify(byId)} WHERE id=${record.id}`)
      yield* Effect.promise(() => state.setEnv("ID_SECRET", idSecret, { type: "secret" }))
      yield* Effect.promise(() => expect(publicMessages(state)).rejects.toThrow(/attachment identifier/u))
    }).pipe(Effect.provide(appLayer())),
  )
})
