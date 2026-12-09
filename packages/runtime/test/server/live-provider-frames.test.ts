import { describe, expect } from "@effect/vitest"
import { defineHook, definePrompt } from "@standardagents/spec"
import { Effect } from "effect"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { external } from "#runtime/store/model.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import {
  chunks,
  content,
  finish,
  liveServer,
  pause,
  reasoning,
  records,
  transcript,
} from "#runtime/test/server/live-frame-fixtures.ts"
import type { Wire } from "#runtime/test/server/live-frame-fixtures.ts"
import { bearer, prefix, streamTest } from "#runtime/test/server/stream-fixtures.ts"
import { storeAt } from "#runtime/test/store/contract-fixtures.ts"

const reply = { chunks: [content("one "), reasoning("think "), content("two"), reasoning("twice"), finish] }
const lifecycle = (frames: Wire[]) => records(frames).map(({ data }) => [data.id, data.status])

describe("live provider frames", () => {
  for (const [side, role, inbound] of [
    ["A", "assistant", "user"],
    ["B", "user", "assistant"],
  ] as const) {
    streamTest(
      `streams side ${side}'s ${role} draft, ordered chunks and final record with reasoning opt-in`,
      Effect.gen(function* () {
        const s = yield* liveServer({ provider: new ScriptedProvider([reply]), humanOn: side === "A" ? "b" : "a" })
        const ordinary = yield* s.subscribe()
        const opted = yield* s.subscribe("?reasoning=1")
        const sent = yield* s.post(inbound)
        const optedFrames = yield* transcript(opted, sent)
        const stored = records(optedFrames).at(-1)
        expect.assert(stored?.data.content === "one two", "provider response was committed")
        const { message_id: id } = stored
        for (const frame of optedFrames.filter((f) => "message_id" in f)) {
          expect(frame).toMatchObject({ message_id: id, depth: 0 })
        }
        expect(lifecycle(optedFrames)).toEqual([
          [id, "pending"],
          [id, "completed"],
        ])
        const messageFrames = optedFrames.filter((frame) => "message_id" in frame)
        expect(messageFrames[0]).toMatchObject({ type: "message_data", data: { id, role, status: "pending" } })
        expect(messageFrames.at(-1)).toMatchObject({ type: "message_data", data: { id, role, status: "completed" } })
        expect(chunks(optedFrames, "message_chunk")).toBe("one two")
        expect(chunks(optedFrames, "reasoning_chunk")).toBe("think twice")
        const frames = yield* transcript(ordinary, sent)
        expect(lifecycle(frames)).toEqual([
          [stored.message_id, "pending"],
          [stored.message_id, "completed"],
        ])
        expect(chunks(frames, "message_chunk")).toBe("one two")
        expect(frames.filter((f) => f.type === "reasoning_chunk")).toEqual([])
        // Messages §1.3 keeps assembled reasoning separately. Transient fragments never become visible content or extra messages.
        expect(yield* s.sql`SELECT id,content FROM messages WHERE thread_id='mine' ORDER BY seq`).toEqual([
          { id: sent, content: "go" },
          { id: stored.message_id, content: "one two" },
        ])
      }),
    )
  }

  streamTest(
    "withholds reasoning chunks for an empty, 0 or false reasoning value and sends them for any other value",
    Effect.gen(function* () {
      const s = yield* liveServer({ provider: new ScriptedProvider([reply]) })
      const declined = [
        yield* s.subscribe("?reasoning="),
        yield* s.subscribe("?reasoning=0"),
        yield* s.subscribe("?reasoning=false"),
      ]
      const opted = yield* s.subscribe("?reasoning=no")
      const sent = yield* s.post()
      for (const peer of declined) {
        const frames = yield* transcript(peer, sent)
        expect(chunks(frames, "message_chunk")).toBe("one two")
        expect(frames.filter((f) => f.type === "reasoning_chunk")).toEqual([])
      }
      expect(chunks(yield* transcript(opted, sent), "reasoning_chunk")).toBe("think twice")
    }),
  )

  streamTest(
    "supersedes the streamed chunks with the record a create hook edited under the same id",
    Effect.gen(function* () {
      const hook = defineHook({
        id: "edit",
        hook: "before_create_message",
        execute: async (_, m) => (m.role === "assistant" ? { ...m, content: "edited" } : m),
      })
      const s = yield* liveServer({
        provider: new ScriptedProvider([reply]),
        prompt: { hooks: ["edit"] },
        hooks: [hook],
      })
      const peer = yield* s.subscribe("?includeSilent=true")
      const frames = yield* transcript(peer, yield* s.post())
      const id = records(frames)[0]?.message_id
      expect(lifecycle(frames)).toEqual([
        [id, "pending"],
        [id, "completed"],
      ])
      expect(frames.filter((f) => f.type === "message_chunk").map((f) => f.message_id)).toEqual([id, id])
      expect(chunks(frames, "message_chunk")).toBe("one two")
      expect(records(frames).at(-1)?.data.content).toBe("edited")
    }),
  )

  streamTest(
    "ends a rejected attempt failed and completes the retry under a fresh draft id",
    Effect.gen(function* () {
      const provider = new ScriptedProvider([{ text: " " }, { text: "retry succeeded" }])
      const s = yield* liveServer({ provider })
      const peer = yield* s.subscribe()
      const frames = yield* transcript(peer, yield* s.post())
      expect(provider.requests).toHaveLength(2)
      const rows = records(frames)
      const first = rows[0]?.message_id
      const last = rows.at(-1)?.message_id
      expect(lifecycle(frames)).toEqual([
        [first, "pending"],
        [first, "failed"],
        [last, "pending"],
        [last, "completed"],
      ])
      expect(first).not.toBe(last)
      expect(rows.at(-1)?.data.content).toBe("retry succeeded")
      expect(yield* s.sql`SELECT id FROM messages WHERE role='assistant'`).toEqual([{ id: last }])
    }),
  )

  streamTest(
    "ends an aborted in-flight provider draft failed after flushing held text, without storing it",
    Effect.gen(function* () {
      const hold = pause()
      const s = yield* liveServer({
        provider: new ScriptedProvider([{ chunks: [content("shown "), content("partial"), hold.wait, finish] }]),
      })
      yield* Effect.addFinalizer(() => Effect.sync(hold.release))
      // "partial" could start this secret, so the redactor holds it back until the channel ends.
      yield* ThreadStore.use((store) => store.setEnv("mine", "HELD", "partial-secret", "secret", external)).pipe(
        Effect.provide(storeAt(s.db)),
      )
      const peer = yield* s.subscribe()
      const sent = yield* s.post()
      yield* hold.entered
      const stopped = yield* s.request(`${prefix}/threads/mine/stop`, { method: "POST", headers: bearer(s.key) })
      expect(stopped.status).toBe(200)
      hold.release()
      const frames = yield* transcript(peer, sent)
      const id = records(frames)[0]?.message_id
      expect(lifecycle(frames)).toEqual([
        [id, "pending"],
        [id, "failed"],
      ])
      expect(chunks(frames, "message_chunk")).toBe("shown partial")
      expect(frames.findLastIndex((f) => f.type === "message_chunk")).toBeLessThan(
        frames.findIndex((f) => f.type === "message_data" && f.data.status === "failed"),
      )
      expect(yield* s.sql`SELECT id FROM messages WHERE role='assistant'`).toEqual([])
    }),
  )

  streamTest(
    "withholds a hooked draft from ordinary subscribers and fails its old id on rename",
    Effect.gen(function* () {
      const hook = defineHook({
        id: "rename",
        hook: "before_create_message",
        execute: async (_, m) =>
          m.role === "assistant" ? { ...m, id: "renamed-response", reasoning_content: "reviewed" } : m,
      })
      const s = yield* liveServer({
        provider: new ScriptedProvider([
          { chunks: [reasoning("transient-one"), content("renamed"), reasoning("transient-two"), finish] },
        ]),
        prompt: { hooks: ["rename"] },
        hooks: [hook],
      })
      const ordinary = yield* s.subscribe()
      const inclusive = yield* s.subscribe("?includeSilent=true&reasoning=true")
      const sent = yield* s.post()
      expect(lifecycle(yield* transcript(ordinary, sent))).toEqual([["renamed-response", "completed"]])
      const frames = yield* transcript(inclusive, sent)
      const stored = records(frames).find((f) => f.message_id === "renamed-response")
      expect(stored?.data).toMatchObject({ content: "renamed", reasoning_content: "reviewed" })
      const rows = yield* s.sql`SELECT * FROM messages WHERE thread_id='mine' ORDER BY seq`
      expect(rows).toHaveLength(2)
      expect(JSON.stringify(rows)).not.toContain("transient-")
      const id = records(frames)[0]?.message_id
      expect(id).not.toBe("renamed-response")
      expect(chunks(frames, "reasoning_chunk")).toBe("transient-onetransient-two")
      expect(lifecycle(frames)).toEqual([
        [id, "pending"],
        [id, "failed"],
        ["renamed-response", "completed"],
      ])
    }),
  )

  streamTest(
    "stores a provider message completed when a create hook returns it pending",
    Effect.gen(function* () {
      const hook = defineHook({
        id: "hold",
        hook: "before_create_message",
        execute: async (_, m) => (m.role === "assistant" ? { ...m, status: "pending" } : m),
      })
      const s = yield* liveServer({
        provider: new ScriptedProvider([reply]),
        prompt: { hooks: ["hold"] },
        hooks: [hook],
      })
      const peer = yield* s.subscribe("?includeSilent=true")
      const frames = yield* transcript(peer, yield* s.post())
      const id = records(frames)[0]?.message_id
      expect(lifecycle(frames)).toEqual([
        [id, "pending"],
        [id, "completed"],
      ])
      expect(yield* s.sql`SELECT status FROM messages WHERE role='assistant'`).toEqual([{ status: "completed" }])
    }),
  )

  streamTest(
    "filters nested drafts and both chunk channels at the stored depth and parent",
    Effect.gen(function* () {
      const provider = new ScriptedProvider([
        { toolCalls: [{ name: "inner", arguments: {} }] },
        reply,
        { text: "outer done" },
      ])
      const s = yield* liveServer({
        provider,
        prompt: { tools: ["inner"] },
        prompts: [
          definePrompt({ name: "inner", model: "scripted", prompt: "answer", toolDescription: "nested answer" }),
        ],
      })
      const root = yield* s.subscribe("?depth=0&reasoning=true")
      const nested = yield* s.subscribe("?depth=1&reasoning=true")
      const sent = yield* s.post()
      const frames = yield* transcript(nested, sent)
      const [row] = yield* s.sql<{
        id: string
        parent_id: string
      }>`SELECT id,parent_id FROM messages WHERE depth=1 AND content='one two'`
      expect.assert(row?.parent_id, "nested provider reply has a stored parent")
      const owned = frames.filter((f) => "message_id" in f && f.message_id === row.id)
      expect(owned[0]).toMatchObject({
        type: "message_data",
        depth: 1,
        data: { id: row.id, parent_id: row.parent_id, status: "pending" },
      })
      expect(owned.at(-1)).toMatchObject({
        type: "message_data",
        depth: 1,
        data: { id: row.id, parent_id: row.parent_id, status: "completed" },
      })
      expect(chunks(owned, "message_chunk")).toBe("one two")
      expect(chunks(owned, "reasoning_chunk")).toBe("think twice")
      for (const frame of owned) {
        expect(frame).toMatchObject({ depth: 1 })
      }
      const shallow = yield* transcript(root, sent)
      expect(shallow.filter((f) => "message_id" in f && (f.depth > 0 || f.message_id === row.id))).toEqual([])
      expect(records(shallow).at(-1)?.data.content).toBe("outer done")
    }),
  )
})
