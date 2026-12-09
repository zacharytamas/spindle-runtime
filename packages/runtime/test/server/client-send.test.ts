import { describe, expect, it } from "@effect/vitest"
import { Effect, Result } from "effect"
import { Base64 } from "effect/encoding"
import { SqlClient } from "effect/sql/SqlClient"
import { vi } from "vitest"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { appLayer, body, json, unauthorized } from "#runtime/test/server/app.ts"
import { delivered, receipt, sendClient, sendLayer } from "#runtime/test/server/client-send-fixtures.ts"
import { classify, terminate } from "#runtime/test/server/message-file-fixtures.ts"

const note = { name: "note.bin", mimeType: "application/octet-stream", data: "AP8K" }
const png = {
  name: "pixel.png",
  mimeType: "image/png",
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jZU0AAAAASUVORK5CYII=",
  width: 1,
  height: 1,
}
const clean = Effect.fn(function* (id: string) {
  const sql = yield* SqlClient
  expect(yield* sql`SELECT path FROM files WHERE thread_id=${id}`).toEqual([])
  expect(yield* sql`SELECT seq FROM queue WHERE thread_id=${id}`).toEqual([])
  expect(yield* sql`SELECT id FROM messages WHERE thread_id=${id}`).toEqual([])
})

describe("POST thread messages", () => {
  it.live("checks caller, missing and tombstoned threads, and owner access before parsing the body", () =>
    Effect.gen(function* () {
      const app = yield* sendClient
      const sql = yield* SqlClient
      const gone = yield* ThreadStore.use((s) => s.createThread({ agentId: "assistant" }))
      yield* sql`UPDATE threads SET owner='key:other'`
      yield* sql`UPDATE threads SET purged_at=1 WHERE id=${gone.id}`
      yield* sql`UPDATE api_keys SET scope='owner' WHERE name='operator'`
      const malformed = { method: "POST", body: "{", headers: { "content-type": "application/json" } }
      const identified = { ...malformed, headers: { ...malformed.headers, ...app.headers } }
      for (const id of [app.id, "missing", gone.id]) {
        for (const suffix of ["", `?access_token=${app.key}`]) {
          const r = yield* app.send(`${id}/messages${suffix}`, malformed)
          expect.soft([r.status, yield* json(r)], id).toEqual([401, unauthorized])
        }
      }
      for (const id of ["missing", gone.id]) {
        const r = yield* app.send(`${id}/messages`, identified)
        expect.soft([r.status, yield* json(r)], id).toEqual([404, body("thread_not_found", "Thread not found.")])
      }
      const denied = yield* app.call("messages", identified)
      expect.soft([denied.status, yield* json(denied)]).toEqual([403, body("forbidden", "Thread access denied.")])
      yield* sql`UPDATE threads SET owner='key:operator' WHERE id=${app.id}`
      expect.soft((yield* app.post({ role: "user", content: "from owner" })).status).toBe(202)
      yield* sql`UPDATE threads SET owner='key:other' WHERE id=${app.id}`
      yield* sql`UPDATE api_keys SET scope='admin' WHERE name='operator'`
      expect((yield* app.post({ role: "user", content: "from admin" })).status).toBe(202)
    }).pipe(Effect.provide(sendLayer({ provider: new ScriptedProvider([{ text: "ok" }, { text: "ok" }]) }))),
  )

  it.effect("refuses a missing or invalid role and blank content without attachments", () =>
    Effect.gen(function* () {
      const { id, post } = yield* sendClient
      for (const fields of [
        { content: "valid text" },
        { role: "tool", content: "valid text" },
        { role: "user" },
        { role: "user", content: "" },
        { role: "assistant", content: "   \n\t ", attachments: [] },
      ]) {
        expect.soft((yield* post(fields)).status, JSON.stringify(fields)).toBe(400)
      }
      yield* clean(id)
    }).pipe(Effect.provide(appLayer())),
  )

  it.effect("refuses malformed attachments and invalid base64 data or thumbnails", () =>
    Effect.gen(function* () {
      const { id, post } = yield* sendClient
      for (const attachments of [
        "not an array",
        [null],
        [{ name: note.name, data: note.data }],
        [note, { ...png, data: "!@#$" }],
        [note, { ...png, thumbnail: "!@#$" }],
      ]) {
        expect
          .soft(
            (yield* post({ role: "user", content: "still invalid", attachments })).status,
            JSON.stringify(attachments),
          )
          .toBe(400)
      }
      yield* clean(id)
    }).pipe(Effect.provide(appLayer())),
  )

  it.effect("returns 423 on a terminated thread and leaves files, queue and history empty", () =>
    Effect.gen(function* () {
      const { id, post } = yield* sendClient
      yield* terminate(id)
      const r = yield* post({ role: "user", attachments: [note] })
      yield* clean(id)
      expect(r.status).toBe(423)
    }).pipe(Effect.provide(appLayer())),
  )

  for (const content of [undefined, "two attachments"]) {
    it.live(`stores readable attachment references ${content === undefined ? "without content" : "with content"}`, () =>
      Effect.gen(function* () {
        const app = yield* sendClient
        const input = [note, { ...png, thumbnail: png.data }]
        const id = yield* receipt(yield* app.post({ role: "user", content, attachments: input, ignored: 42 }))
        const message = yield* delivered(app.id, id)
        if (content !== undefined) {
          expect(message.content).toBe(content)
        }
        expect(message.attachments).toHaveLength(2)
        for (const item of input) {
          const ref = message.attachments?.find((r) => r.name === item.name)
          expect.assert(ref)
          const bytes = Result.getOrThrow(Base64.decode(item.data))
          expect(ref).toMatchObject({
            type: "file",
            id: expect.stringMatching(/.+/u),
            name: item.name,
            mimeType: item.mimeType,
            size: bytes.length,
            ...(item.name === png.name && { width: png.width, height: png.height }),
          })
          const path = ref.path.split("/").map(encodeURIComponent).join("/")
          const r = yield* app.call(`fs${path}`, { headers: app.headers })
          expect([r.status, r.headers.get("content-type")]).toEqual([200, item.mimeType])
          expect(new Uint8Array(yield* Effect.promise(() => r.arrayBuffer()))).toEqual(bytes)
        }
      }).pipe(Effect.provide(sendLayer({ provider: new ScriptedProvider([{ text: "done" }]) }))),
    )
  }

  for (const [title, trigger] of [
    [
      "rolls back the first file, queue entry and delivery when the second file cannot be stored",
      `CREATE TRIGGER refuse_second BEFORE INSERT ON files
       WHEN NEW.is_directory=0 AND EXISTS (SELECT 1 FROM files WHERE thread_id=NEW.thread_id AND is_directory=0)
       BEGIN SELECT RAISE(ABORT, 'second file refused'); END`,
    ],
    [
      "rolls back attachments and preserves the hold when the queue write fails",
      `CREATE TRIGGER refuse_queue BEFORE INSERT ON queue
       BEGIN SELECT RAISE(ABORT, 'queue unavailable'); END`,
    ],
  ] as const) {
    it.live(title, () => {
      const provider = new ScriptedProvider([{ text: "unexpected delivery" }])
      return Effect.gen(function* () {
        const { id, post } = yield* sendClient
        const sql = yield* SqlClient
        yield* sql`UPDATE threads SET work_held=1 WHERE id=${id}`
        yield* sql.unsafe(trigger)
        const r = yield* post({ role: "user", content: "must not arrive", attachments: [note, png] })
        expect.soft(r.status).toBeGreaterThanOrEqual(500)
        expect.soft(r.status).toBeLessThan(600)
        yield* clean(id)
        expect(yield* sql`SELECT idx FROM file_chunks`).toEqual([])
        expect(yield* sql`SELECT work_held FROM threads WHERE id=${id}`).toEqual([{ work_held: 1 }])
        expect(provider.requests).toHaveLength(0)
      }).pipe(Effect.provide(sendLayer({ provider })))
    })
  }

  // Fix round 1, finding 1: the writer drops a reference whose path the thread classifies. A client send that would lose
  // an attachment is not accepted, so it answers 500 and commits no file, entry or message.
  it.effect("answers 500 and commits nothing when the writer would drop an attachment", () =>
    Effect.gen(function* () {
      const { id, post } = yield* sendClient
      yield* classify(id, "deadbeef")
      const random = crypto.randomUUID.bind(crypto)
      const ids = vi.spyOn(crypto, "randomUUID").mockImplementation(() => {
        if (new Error("stack").stack?.includes("newFile")) {
          return `deadbeef-1234-4567-89ab-${random().slice(-12)}`
        }
        return random()
      })
      try {
        const r = yield* post({ role: "user", content: "keep both files", attachments: [note, png] })
        expect(ids.mock.results.some((result) => String(result.value).startsWith("deadbeef"))).toBe(true)
        yield* clean(id)
        expect([r.status, yield* json(r)]).toEqual([500, body("internal_error", "Internal server error.")])
      } finally {
        ids.mockRestore()
      }
    }).pipe(Effect.provide(appLayer())),
  )

  it.effect("refuses a messageId that the thread would redact before admission commits", () =>
    Effect.gen(function* () {
      const { id, post } = yield* sendClient
      const marker = "deadbeef"
      yield* classify(id, marker)
      const random = crypto.randomUUID.bind(crypto)
      const ids = vi.spyOn(crypto, "randomUUID").mockImplementation(() => {
        const suffix = random().slice(-12)
        return `deadbeef-1234-4567-89ab-${suffix}`
      })
      try {
        const r = yield* post({ role: "user", content: "cannot publish the receipt" })
        yield* clean(id)
        expect(r.status).toBe(500)
      } finally {
        ids.mockRestore()
      }
    }).pipe(Effect.provide(appLayer())),
  )
})
