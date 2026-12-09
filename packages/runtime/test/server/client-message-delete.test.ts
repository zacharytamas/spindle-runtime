import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { startRun } from "#runtime/scripts/store-fixtures.ts"
import { MessageStore } from "#runtime/store/MessageStore.ts"
import { external } from "#runtime/store/model.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { appLayer, json } from "#runtime/test/server/app.ts"
import { client, insert, terminate } from "#runtime/test/server/message-file-fixtures.ts"
import { claim, toolCalls } from "#runtime/test/store/contract-fixtures.ts"

describe("client message delete", () => {
  it.effect("deletes the caller and its tool result at rest and returns 404 for a missing or foreign message", () =>
    Effect.gen(function* () {
      const { id, request } = yield* client()
      const store = yield* MessageStore
      yield* insert(id, "caller", 1, { role: "assistant", content: null, tool_calls: toolCalls("lookup") })
      yield* insert(id, "result", 2, { role: "tool", tool_call_id: "lookup", tool_status: "success" })
      const { message: kept } = yield* insert(id, "keep")
      const other = yield* ThreadStore.use((threads) => threads.createThread({ agentId: "assistant" }))
      const { message: foreign } = yield* insert(other.id, "foreign")
      expect((yield* request("messages/foreign", "DELETE")).status).toBe(404)
      expect(yield* store.getMessage(other.id, "foreign")).toEqual(foreign)
      const r = yield* request("messages/caller", "DELETE")
      expect([r.status, yield* json(r)]).toEqual([200, { success: true }])
      expect(yield* store.getMessage(id, "caller")).toBeNull()
      expect(yield* store.getMessage(id, "result")).toBeNull()
      expect(yield* store.getMessage(id, "keep")).toEqual(kept)
      expect((yield* request("messages/caller", "DELETE")).status).toBe(404)
    }).pipe(Effect.provide(appLayer())),
  )

  it.effect("returns 409 for an open tool call and leaves its caller intact", () =>
    Effect.gen(function* () {
      const { id, request } = yield* client()
      yield* startRun(id, claim)
      const store = yield* MessageStore
      const { message } = yield* store.insertMessage(
        id,
        {
          role: "assistant",
          id: "calling",
          content: null,
          created_at: 1,
          tool_calls: toolCalls("pending-call"),
        },
        { kind: "flow", flowId: claim.flowId },
      )
      const r = yield* request("messages/calling", "DELETE")
      expect.soft(r.status).toBe(409)
      expect(yield* store.getMessage(id, message.id)).toEqual(message)
    }).pipe(Effect.provide(appLayer())),
  )

  it.effect("commits deletion on a terminated thread while an update remains refused", () =>
    Effect.gen(function* () {
      const { id, request } = yield* client()
      const { message } = yield* insert(id, "ended")
      yield* terminate(id)
      const store = yield* MessageStore
      const error = yield* Effect.flip(store.updateMessage(id, message.id, { content: "changed" }, external))
      expect(error._tag).toBe("ThreadTerminated")
      expect(yield* store.getMessage(id, message.id)).toEqual(message)
      const r = yield* request("messages/ended", "DELETE")
      expect([r.status, yield* json(r)]).toEqual([200, { success: true }])
      expect(yield* store.getMessage(id, message.id)).toBeNull()
    }).pipe(Effect.provide(appLayer())),
  )

  it.effect("deletes a message whose stored id holds a slash or a backslash through its percent-encoded spelling", () =>
    Effect.gen(function* () {
      const { id, request } = yield* client()
      const store = yield* MessageStore
      for (const [stored, spelled] of [
        ["issue/42", "issue%2F42"],
        ["a\\b", "a%5Cb"],
      ] as const) {
        yield* insert(id, stored)
        const listed = (yield* json(yield* request("messages"))) as { messages: Array<{ id: string }> }
        expect(listed.messages.map((message) => message.id)).toContain(stored)
        const r = yield* request(`messages/${spelled}`, "DELETE")
        expect([r.status, yield* json(r)], stored).toEqual([200, { success: true }])
        expect(yield* store.getMessage(id, stored), stored).toBeNull()
      }
    }).pipe(Effect.provide(appLayer())),
  )

  it.effect("deletes messages whose ids are dot segments through the raw request target", () =>
    Effect.gen(function* () {
      const { id, raw } = yield* client()
      const store = yield* MessageStore
      for (const [stored, spelled] of [
        ["..", "%2e%2e"],
        [".", "."],
      ] as const) {
        yield* insert(id, stored)
        const r = yield* raw(`messages/${spelled}`, "DELETE")
        expect([r.status, yield* json(r)], stored).toEqual([200, { success: true }])
        expect(yield* store.getMessage(id, stored), stored).toBeNull()
      }
    }).pipe(Effect.provide(appLayer())),
  )
})
