import { describe, expect } from "@effect/vitest"
import { Context, Effect } from "effect"
import { z } from "zod"
import { external } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { exists, touch, until } from "#runtime/test/cli/processes.ts"
import { text } from "#runtime/test/server/app.ts"
import { receipt } from "#runtime/test/server/client-send-fixtures.ts"
import { nextFrame } from "#runtime/test/server/durable-frame-fixtures.ts"
import { deleteWithStreams, purgeServer, responseBody, seedNote, tree } from "#runtime/test/server/purge-fixtures.ts"
import { openStream, path, streamTest, withTicket } from "#runtime/test/server/stream-fixtures.ts"

// The fields of a live frame that a provider turn's assertions read.
const turnFrame = z.looseObject({
  type: z.string(),
  message_id: z.string().optional(),
  chunk: z.string().optional(),
  data: z.looseObject({ role: z.string(), status: z.string().nullable() }).optional(),
})

describe("Client API deletion lifecycle", () => {
  streamTest(
    "serves every Client API thread route on a terminated thread and refuses only send",
    Effect.gen(function* () {
      const s = yield* purgeServer()
      yield* tree(s)
      yield* seedNote(s, "P")
      yield* s.sql`INSERT INTO messages(id,thread_id,role,content,created_at,status) VALUES ('record','P','user','kept',1,'completed')`
      const terminated = yield* Context.get(s.stores, RunStore).terminate("P", external)
      expect(yield* responseBody(yield* s.request("threads"), 200)).toMatchObject({
        threads: expect.arrayContaining([expect.objectContaining({ id: "P", terminated })]),
      })
      expect(yield* responseBody(yield* s.request("threads/P"), 200)).toMatchObject({
        thread: { id: "P", terminated },
      })
      expect(
        yield* responseBody(yield* s.request("threads/P", "PATCH", s.owner, { tags: ["ended"] }), 200),
      ).toMatchObject({ id: "P", tags: ["ended"] })
      expect(yield* responseBody(yield* s.request("threads/P/messages"), 200)).toMatchObject({
        messages: [{ id: "record", content: "kept" }],
      })
      expect(yield* responseBody(yield* s.request("threads/P/messages/record", "DELETE"), 200)).toEqual({
        success: true,
      })
      expect(yield* responseBody(yield* s.request("threads/P/messages"), 200)).toMatchObject({ messages: [] })
      const file = yield* s.request("threads/P/fs/note")
      expect([file.status, yield* text(file)]).toEqual([200, "note"])
      expect(
        yield* responseBody(
          yield* s.request("threads/P/messages", "POST", s.owner, { role: "user", content: "too late" }),
          423,
        ),
      ).toMatchObject({ error: { code: "thread_terminated" } })
      expect(yield* responseBody(yield* s.request("threads/P/stop", "POST"), 200)).toEqual({ status: "stopped" })
      const peer = yield* openStream(s.port, path("P"), s.owner)
      expect(yield* nextFrame(peer, "terminated thread snapshot")).toEqual({
        type: "thread_status",
        status: { state: "idle", since: 0, reason: null },
      })
      yield* deleteWithStreams(s, ["P", "C", "G"], [peer], s.owner)
    }),
  )

  streamTest(
    "runs the owner and admin lifecycle through spindle serve and closes the ticketed stream on delete",
    Effect.gen(function* () {
      const s = yield* purgeServer()
      yield* s.sql`INSERT INTO threads(id,agent_id,arguments,created_at,owner)
        VALUES ('other-owner','assistant','{}',1,'key:other')`
      expect(yield* responseBody(yield* s.request("agents"), 200)).toMatchObject({
        agents: expect.arrayContaining([expect.objectContaining({ id: "assistant" })]),
      })
      const created = yield* responseBody(yield* s.request("threads", "POST", s.owner, { agent_id: "assistant" }), 200)
      const { threadId } = z.object({ threadId: z.string(), agent_id: z.literal("assistant") }).parse(created)
      const root = `threads/${threadId}`
      const pathname = path(threadId)
      const issued = yield* responseBody(yield* s.request("auth/websocket-ticket", "POST", s.owner, { pathname }), 200)
      const { ticket } = z.object({ ticket: z.string().min(1) }).parse(issued)
      const peer = yield* openStream(s.port, `${withTicket(ticket, pathname)}&includeSilent=true`)
      expect(yield* nextFrame(peer, "initial snapshot")).toMatchObject({
        type: "thread_status",
        status: { state: "idle" },
      })

      yield* touch(s.files.at("hold-model"))
      yield* Effect.addFinalizer(() => Effect.ignore(touch(s.files.at("release-model"))))
      const content = "read the attached note"
      const messageId = yield* receipt(
        yield* s.request(`${root}/messages`, "POST", s.owner, {
          role: "user",
          content,
          attachments: [{ name: "note.txt", mimeType: "text/plain", data: btoa("attached bytes") }],
        }),
      )
      for (const status of ["pending", "completed"]) {
        let record = yield* nextFrame(peer, status)
        while (record.type === "thread_status") {
          record = yield* nextFrame(peer, status)
        }
        expect(record).toMatchObject({
          type: "message_data",
          message_id: messageId,
          data: { id: messageId, role: "user", content, status },
        })
      }
      expect(yield* responseBody(yield* s.request(root, "PATCH", s.owner, { tags: ["live"] }), 200)).toMatchObject({
        id: threadId,
        tags: ["live"],
      })
      const page = yield* responseBody(yield* s.request(`${root}/messages`), 200)
      const { messages } = z
        .object({
          messages: z.array(
            z.object({ id: z.string(), attachments: z.array(z.object({ path: z.string() })).nullable() }),
          ),
        })
        .parse(page)
      const file = messages.find((message) => message.id === messageId)?.attachments?.[0]
      expect.assert(file)
      const downloaded = yield* s.request(`${root}/fs${file.path}`)
      expect([downloaded.status, yield* text(downloaded)]).toEqual([200, "attached bytes"])
      expect(yield* responseBody(yield* s.request(`${root}/messages/${messageId}`, "DELETE"), 200)).toEqual({
        success: true,
      })
      yield* until(
        "the scripted provider to be running before stop",
        exists(s.files.at(`model-entered-${s.cli.pid}-1`)),
      )
      expect(yield* responseBody(yield* s.request(`${root}/stop`, "POST"), 200)).toEqual({ status: "stopped" })
      yield* until(
        "the stopped run to settle",
        Effect.gen(function* () {
          const result = yield* responseBody(yield* s.request(root), 200)
          return z
            .object({ status: z.object({ state: z.literal("idle"), reason: z.literal("aborted_by_user") }) })
            .safeParse(result).success
        }),
      )
      const own = { id: threadId, user_id: "key:owner", tags: ["live"] }
      expect(yield* responseBody(yield* s.request("threads", "GET", s.owner), 200)).toMatchObject({
        threads: [own],
        total: 1,
      })
      expect(yield* responseBody(yield* s.request("threads", "GET", s.admin), 200)).toMatchObject({
        threads: expect.arrayContaining([
          expect.objectContaining(own),
          expect.objectContaining({ id: "other-owner", user_id: "key:other" }),
        ]),
        total: 2,
      })
      yield* deleteWithStreams(s, [threadId], [peer], s.admin)
    }),
  )

  // M5-5: an unheld provider turn streams its draft's chunks through spindle serve before the stored record.
  streamTest(
    "streams a provider message_chunk through spindle serve before the stored assistant record",
    Effect.gen(function* () {
      const s = yield* purgeServer()
      const created = yield* responseBody(yield* s.request("threads", "POST", s.owner, { agent_id: "assistant" }), 200)
      const { threadId } = z.object({ threadId: z.string() }).parse(created)
      const peer = yield* openStream(s.port, path(threadId), s.owner)
      yield* nextFrame(peer, "initial snapshot")
      yield* receipt(yield* s.request(`threads/${threadId}/messages`, "POST", s.owner, { role: "user", content: "hi" }))
      const frames: z.infer<typeof turnFrame>[] = []
      let done = false
      while (!done) {
        const frame = turnFrame.parse(yield* nextFrame(peer, "the provider turn"))
        frames.push(frame)
        done = frame.type === "message_data" && frame.data?.role === "assistant" && frame.data.status === "completed"
      }
      const record = frames.at(-1)
      const chunks = frames.filter((frame) => frame.type === "message_chunk")
      expect.assert(typeof record?.message_id === "string" && record.message_id.length > 0)
      expect({
        text: chunks.map((frame) => frame.chunk).join(""),
        ids: [...new Set(chunks.map((frame) => frame.message_id))],
      }).toEqual({ text: "ack: hi", ids: [record.message_id] })
      yield* deleteWithStreams(s, [threadId], [peer], s.owner)
    }),
  )
})
