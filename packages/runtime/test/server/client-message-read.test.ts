import { describe, expect, it } from "@effect/vitest"
import { defineHook } from "@standardagents/spec"
import { Effect } from "effect"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { stateAtRest } from "#runtime/execution/trigger.ts"
import { appLayer, json } from "#runtime/test/server/app.ts"
import { classify, client, insert, terminate, writeFile } from "#runtime/test/server/message-file-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"

const created = 1_726_123_456_987_654
const reading = Effect.fn(function* () {
  const { id, request } = yield* client()
  return {
    id,
    page: Effect.fn(function* (query = "") {
      const response = yield* request(`messages${query}`)
      expect(response.status, query).toBe(200)
      return yield* json(response)
    }),
  }
})

interface Page {
  messages: { id: string }[]
  total: number
  hasMore: boolean
}

const pageOf = (ids: string[], total = ids.length, hasMore = false) => ({
  messages: ids.map((id) => expect.objectContaining({ id })),
  total,
  hasMore,
})

describe("client message read", () => {
  it.effect("reads hook-backdated messages by created_at and insertion sequence on repeated reads", () => {
    const hook = defineHook({
      id: "backdate",
      hook: "before_create_message",
      execute: async (_state, message) => ({
        ...message,
        id: message.content ?? message.id,
        created_at: message.content === "newest" ? created : created - 1,
      }),
    })
    return Effect.gen(function* () {
      const { id, page } = yield* reading()
      const state = yield* stateAtRest(id)
      for (const content of ["newest", "z-first-tie", "a-second-tie"]) {
        const persisted = yield* Effect.promise(() => state.injectMessage({ role: "user", content }))
        expect([persisted.id, persisted.created_at]).toEqual([content, content === "newest" ? created : created - 1])
      }
      for (const query of ["?order=asc", "?order=desc", "?order=asc", "?order=desc"]) {
        expect(yield* page(query)).toEqual(pageOf(["z-first-tie", "a-second-tie", "newest"]))
      }
      expect(yield* page("?order=desc&offset=1&limit=1")).toEqual(pageOf(["a-second-tie"], 3, true))
    }).pipe(
      Effect.provide(makeLayer({ provider: new ScriptedProvider([]), hooks: [hook], agent: { hooks: [hook.id] } })),
    )
  })

  it.effect("pages from the requested end and returns each selected page oldest first with exact counts", () =>
    Effect.gen(function* () {
      const { id, page } = yield* reading()
      for (const n of [3, 5, 1, 4, 2, 6]) {
        yield* insert(id, String(n), n)
      }
      yield* insert(id, "silent", 9, { silent: true })
      for (const query of ["?order=desc&offset=1&limit=2", "?offset=1&limit=2"]) {
        expect(yield* page(query)).toEqual(pageOf(["4", "5"], 6, true))
      }
      expect(yield* page("?order=asc&offset=1&limit=2")).toEqual(pageOf(["2", "3"], 6, true))
      expect(yield* page("?order=desc&offset=4&limit=2")).toEqual(pageOf(["1", "2"], 6, false))
      expect(yield* page("?order=asc&offset=7")).toEqual(pageOf([], 6, false))
    }).pipe(Effect.provide(appLayer())),
  )

  it.effect("includes silent rows only for literal true and treats depth as an inclusive maximum", () =>
    Effect.gen(function* () {
      const { id, page } = yield* reading()
      yield* insert(id, "root")
      yield* insert(id, "quiet", 2, { silent: true })
      yield* insert(id, "child", 3, { depth: 1, parent_id: "root" })
      yield* insert(id, "grandchild", 4, { depth: 2, parent_id: "child" })
      for (const query of ["", "?includeSilent=TRUE", "?includeSilent=1", "?includeSilent=false"]) {
        expect(yield* page(query)).toEqual(pageOf(["root"]))
      }
      expect(yield* page("?includeSilent=true")).toEqual(pageOf(["root", "quiet"]))
      expect(yield* page("?depth=1")).toEqual(pageOf(["root", "child"]))
      expect(yield* page("?depth=2&includeSilent=true&limit=2")).toEqual(pageOf(["child", "grandchild"], 4, true))
    }).pipe(Effect.provide(appLayer())),
  )

  it.effect(
    "returns decoded records in microseconds and projects content, metadata and attachment MIME at read time",
    () =>
      Effect.gen(function* () {
        const { id, page } = yield* reading()
        const secret = "private-token"
        const mime = `application/${secret}`
        yield* writeFile(id, "/sample.bin", new Uint8Array([1]).buffer, mime)
        const attachment = {
          type: "file" as const,
          id: "",
          path: "/sample.bin",
          name: "sample.bin",
          size: 1,
          mimeType: mime,
        }
        const { message: first } = yield* insert(id, "plain", created)
        const { message: second } = yield* insert(id, "attached", created + 1, {
          silent: true,
          content: `text ${secret}`,
          metadata: { nested: [secret] },
          attachments: [attachment],
        })
        const refs = second.attachments
        expect(refs).toMatchObject([{ mimeType: mime }])
        expect(first).toMatchObject({ silent: false, attachments: null, created_at: created })
        expect(second).toMatchObject({ silent: true, created_at: created + 1, metadata: { nested: [secret] } })
        expect(yield* page("?includeSilent=true")).toEqual({ messages: [first, second], total: 2, hasMore: false })
        yield* classify(id, secret)
        expect(yield* page("?includeSilent=true")).toEqual({
          messages: [
            first,
            {
              ...second,
              content: "text [redacted]",
              metadata: { nested: ["[redacted]"] },
              attachments: refs?.map((ref) => ({ ...ref, mimeType: "application/octet-stream" })),
            },
          ],
          total: 2,
          hasMore: false,
        })
      }).pipe(Effect.provide(appLayer())),
  )

  it.effect("refuses a page containing a currently classified message id without disclosing it", () =>
    Effect.gen(function* () {
      const { id, request } = yield* client()
      const secret = "classified-id"
      yield* insert(id, `public-${secret}`)
      yield* classify(id, secret)
      const r = yield* request("messages")
      expect(r.status).toBe(500)
      const error = yield* json(r)
      expect(error).toMatchObject({ error: { code: expect.any(String), message: expect.any(String) } })
      expect(JSON.stringify(error)).not.toContain(secret)
    }).pipe(Effect.provide(appLayer())),
  )

  it.effect("rejects invalid limits, offsets, depths and order with 400", () =>
    Effect.gen(function* () {
      const { request } = yield* client()
      for (const query of [
        "limit=-1",
        "limit=abc",
        "limit=2.5",
        "offset=-1",
        "offset=1e2",
        "depth=-1",
        "depth=9007199254740992",
        "order=sideways",
      ]) {
        expect.soft((yield* request(`messages?${query}`)).status, query).toBe(400)
      }
    }).pipe(Effect.provide(appLayer())),
  )

  // Spindle's page limit (DIVERGENCES.md): a larger limit reads as 1,000, with exact total and hasMore.
  it.effect("reads 100 messages by default and clamps a limit above 1,000 to a full page of 1,000", () =>
    Effect.gen(function* () {
      const { id, page } = yield* reading()
      for (let n = 1; n <= 1001; n++) {
        yield* insert(id, `m${n}`, n)
      }
      for (const query of ["?order=asc&limit=1001", "?order=asc&limit=9007199254740991"]) {
        const { messages, total, hasMore } = (yield* page(query)) as Page
        expect.soft([messages.length, messages.at(-1)?.id, total, hasMore], query).toEqual([1000, "m1000", 1001, true])
      }
      expect(((yield* page("?limit=1000")) as Page).messages).toHaveLength(1000)
      const { messages } = (yield* page()) as Page
      expect([messages.length, messages[0]?.id, messages.at(-1)?.id], "default").toEqual([100, "m902", "m1001"])
    }).pipe(Effect.provide(appLayer())),
  )

  it.effect("reads stored messages after the thread terminates", () =>
    Effect.gen(function* () {
      const { id, page } = yield* reading()
      yield* insert(id, "last")
      yield* terminate(id)
      expect(yield* page()).toEqual(pageOf(["last"]))
    }).pipe(Effect.provide(appLayer())),
  )

  it.effect("keeps URL normalization on GET messages when dot segments surround messages", () =>
    Effect.gen(function* () {
      const { id, raw } = yield* client()
      yield* insert(id, "kept")
      for (const path of ["./messages", "messages/."]) {
        const r = yield* raw(path)
        expect.soft([r.status, yield* json(r)], path).toEqual([200, pageOf(["kept"])])
      }
    }).pipe(Effect.provide(appLayer())),
  )
})
