import { describe, expect } from "@effect/vitest"
import { defineAgent, defineHook, definePrompt, defineTool } from "@standardagents/spec"
import type { ThreadState } from "@standardagents/spec"
import { Effect } from "effect"
import { z } from "zod"
import { ok } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { external } from "#runtime/store/model.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { insertMessage } from "#runtime/test/server/durable-frame-fixtures.ts"
import {
  heldOpening,
  liveServer,
  pause,
  records,
  through,
  transcript,
} from "#runtime/test/server/live-frame-fixtures.ts"
import type { Wire } from "#runtime/test/server/live-frame-fixtures.ts"
import { bearer, idle, openStream, path, prefix, snapshot, streamTest } from "#runtime/test/server/stream-fixtures.ts"
import { storeAt } from "#runtime/test/store/contract-fixtures.ts"

const marker = "synthetic-event-marker"
const event = (name: string) => (f: Wire) => f.type === "event" && f.eventType === name
type Handle = "plain" | "relayed"
const emitter = Effect.fn(function* (kind: Handle, run: (target: ThreadState) => Promise<void>) {
  const notify = defineTool({
    description: "Emit on the chosen thread",
    execute: async (state: ThreadState) => {
      const target = kind === "plain" ? state : await state.getChildThread("child-thread")
      if (!target) {
        throw new Error("expected a relayed child handle")
      }
      await run(target)
      return ok("sent")
    },
  })
  const s = yield* liveServer({
    provider: new ScriptedProvider([{ toolCalls: [{ name: "notify", arguments: {} }] }, { text: "finished" }]),
    tools: { notify },
    side: { subagents: [{ agent: "child" }] },
    agents: [
      defineAgent({ name: "child", toolDescription: "Child", sideA: { prompt: "assistant" }, sideB: { human: true } }),
    ],
  })
  if (kind === "relayed") {
    yield* s.sql`INSERT INTO threads(id,parent_id,agent_id,owner,arguments,creation_arguments,initialized_at,created_at,run_since)
      VALUES ('child-thread','mine','child','key:alice','{}','{}',1,1,456)`
    yield* s.sql`INSERT INTO subagents(reference,side,relationship,agent,description,blocking,thread_name,parent_communication)
      VALUES ('child-thread','a','child','child','Child',0,'child','implicit')`
  }
  const subscribe = Effect.fn(function* () {
    if (kind === "plain") {
      return yield* s.subscribe()
    }
    const peer = yield* openStream(s.port, path("child-thread"), s.key)
    yield* snapshot(peer, { ...idle, since: 456 })
    return peer
  })
  return { ...s, targetStream: subscribe }
})

const validation = (state: ThreadState) => {
  const circle: Record<string, unknown> = {}
  circle.self = circle
  const returned = state.emit("without-data", undefined)
  const refused = [
    ["", null],
    [12, null],
    ["bigint", 1n],
    ["cycle", circle],
    ["nan", { value: Number.NaN }],
    ["infinite", [Number.POSITIVE_INFINITY]],
    ["negative-infinite", Number.NEGATIVE_INFINITY],
    ["function", { run: () => undefined }],
    ["symbol", [Symbol("item")]],
  ].map((args) => {
    try {
      Reflect.apply(state.emit, state, args)
      return false
    } catch {
      return true
    }
  })
  return { returned, refused }
}

describe("live thread events", () => {
  streamTest(
    "publishes tool_call_started with progress then tool_call_done with the stored status without tool hooks",
    Effect.gen(function* () {
      const work = defineTool({
        description: "Does the work",
        args: z.object({ label: z.string() }),
        progressArgument: "label",
        execute: async () => ok("done"),
      })
      const s = yield* liveServer({
        provider: new ScriptedProvider([
          { toolCalls: [{ id: "job", name: "work", arguments: { label: "checking" } }] },
          { text: "finished" },
        ]),
        tools: { work },
      })
      const peer = yield* s.subscribe()
      const frames = yield* transcript(peer, yield* s.post())
      expect(records(frames).map((f) => f.data)).toContainEqual(
        expect.objectContaining({ role: "tool", tool_call_id: "job", tool_status: "success" }),
      )
      // Rule 34: the stored result's frame precedes the event that announces it.
      const result = frames.findIndex((f) => f.type === "message_data" && f.data.role === "tool")
      expect(result).toBeLessThan(frames.findIndex(event("tool_call_done")))
      expect(frames.filter((f) => f.type === "event")).toEqual([
        {
          type: "event",
          eventType: "tool_call_started",
          timestamp: expect.any(Number),
          data: { id: "job", name: "work", progress: "checking" },
        },
        {
          type: "event",
          eventType: "tool_call_done",
          timestamp: expect.any(Number),
          data: { id: "job", name: "work", status: "success" },
        },
      ])
    }),
  )

  streamTest(
    "delivers events raised inside a nested prompt to a depth 0 connection",
    Effect.gen(function* () {
      const notify = defineTool({
        description: "Emit from the nested prompt",
        execute: async (state: ThreadState) => {
          state.emit("nested-progress", { step: 1 })
          return ok("sent")
        },
      })
      const s = yield* liveServer({
        provider: new ScriptedProvider([
          { toolCalls: [{ id: "outer", name: "inner", arguments: {} }] },
          { toolCalls: [{ id: "deep", name: "notify", arguments: {} }] },
          { text: "inner done" },
          { text: "finished" },
        ]),
        prompt: { tools: ["inner"] },
        prompts: [
          definePrompt({
            name: "inner",
            model: "scripted",
            prompt: "answer",
            toolDescription: "Nested",
            tools: ["notify"],
          }),
        ],
        tools: { notify },
      })
      const peer = yield* s.subscribe("?depth=0")
      const frames = yield* transcript(peer, yield* s.post())
      expect(frames.filter((f) => "depth" in f && f.depth > 0)).toEqual([])
      expect(yield* s.sql`SELECT depth FROM messages WHERE tool_call_id='deep'`).toEqual([{ depth: 1 }])
      expect(frames.filter(event("nested-progress")).map((f) => f.type === "event" && f.data)).toEqual([{ step: 1 }])
      expect(frames.filter(event("tool_call_done")).map((f) => f.type === "event" && f.data)).toContainEqual({
        id: "deep",
        name: "notify",
        status: "success",
      })
    }),
  )

  streamTest(
    "publishes each lifecycle event when its tool hook is invoked, before the hook returns",
    Effect.gen(function* () {
      const started = pause()
      const done = pause()
      const s = yield* liveServer({
        provider: new ScriptedProvider([
          { toolCalls: [{ id: "job", name: "work", arguments: {} }] },
          { text: "finished" },
        ]),
        tools: { work: defineTool({ description: "Does the work", execute: async () => ok("done") }) },
        hooks: [
          defineHook({ id: "on_started", hook: "tool_call_started", execute: started.wait }),
          defineHook({ id: "on_done", hook: "tool_call_done", execute: done.wait }),
        ],
        prompt: { hooks: ["on_started", "on_done"] },
      })
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          started.release()
          done.release()
        }),
      )
      const peer = yield* s.subscribe()
      const sent = yield* s.post()
      yield* started.entered
      yield* through(peer, "tool_call_started while its hook runs", event("tool_call_started"))
      started.release()
      yield* done.entered
      const before = yield* through(peer, "tool_call_done while its hook runs", event("tool_call_done"))
      expect(before.at(-1)).toMatchObject({ data: { id: "job", name: "work", status: "success" } })
      done.release()
      expect(records(yield* transcript(peer, sent)).at(-1)?.data.content).toBe("finished")
    }),
  )

  streamTest(
    "announces tool_call_done once as an error for each call a stop aborts",
    Effect.gen(function* () {
      const hold = pause()
      const s = yield* liveServer({
        provider: new ScriptedProvider([
          {
            toolCalls: [
              { id: "job", name: "work", arguments: {} },
              { id: "next", name: "work", arguments: {} },
            ],
          },
        ]),
        tools: {
          work: defineTool({
            description: "Waits",
            execute: async () => {
              await hold.wait()
              return ok("late")
            },
          }),
        },
      })
      yield* Effect.addFinalizer(() => Effect.sync(hold.release))
      const peer = yield* s.subscribe()
      const sent = yield* s.post()
      yield* hold.entered
      const stopped = yield* s.request(`${prefix}/threads/mine/stop`, { method: "POST", headers: bearer(s.key) })
      expect(stopped.status).toBe(200)
      hold.release()
      const frames = yield* transcript(peer, sent)
      expect(frames.filter(event("tool_call_done")).map((f) => f.type === "event" && f.data)).toEqual([
        { id: "job", name: "work", status: "error" },
        { id: "next", name: "work", status: "error" },
      ])
      const resultIndexes = frames.flatMap((f, index) =>
        f.type === "message_data" && f.data.role === "tool" ? [index] : [],
      )
      const firstDone = frames.findIndex(event("tool_call_done"))
      expect(resultIndexes).toHaveLength(2)
      expect(firstDone).toBeGreaterThan(resultIndexes[1] ?? -1)
      expect(yield* s.sql`SELECT tool_call_id, tool_status FROM messages WHERE role='tool' ORDER BY seq`).toEqual([
        { tool_call_id: "job", tool_status: "error" },
        { tool_call_id: "next", tool_status: "error" },
      ])
    }),
  )

  for (const kind of ["plain", "relayed"] as const) {
    streamTest(
      `${kind} emit returns undefined and rejects invalid event names and non-JSON data synchronously`,
      Effect.gen(function* () {
        const outcomes: ReturnType<typeof validation>[] = []
        const s = yield* emitter(kind, async (target) => {
          outcomes.push(validation(target))
        })
        const peer = yield* s.subscribe()
        const frames = yield* transcript(peer, yield* s.post())
        expect(records(frames).map((f) => f.data)).toContainEqual(
          expect.objectContaining({ role: "tool", tool_status: "success", content: "sent" }),
        )
        expect(outcomes).toEqual([{ returned: undefined, refused: Array.from({ length: 9 }, () => true) }])
      }),
    )

    streamTest(
      `${kind} emit sends null for undefined and screens buffered data with the ${kind === "plain" ? "thread's" : "parent's"} current secrets`,
      Effect.gen(function* () {
        const opening = yield* heldOpening()
        const hold = pause()
        const s = yield* emitter(kind, async (target) => {
          target.emit("without-data", undefined)
          target.emit("progress", { nested: [marker] })
          await hold.wait()
        })
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            hold.release()
            opening.release()
          }),
        )
        const active = yield* s.targetStream()
        opening.arm()
        const buffered = yield* s.targetStream()
        yield* opening.entered
        yield* s.post()
        yield* hold.entered
        const first = yield* through(active, "progress while the handle is live", event("progress"))
        expect(first.filter(event("without-data"))).toEqual([
          { type: "event", eventType: "without-data", timestamp: expect.any(Number), data: null },
        ])
        expect(first.at(-1)).toMatchObject({ data: { nested: [marker] } })
        yield* ThreadStore.use((store) => store.setEnv("mine", "EVENT_MARKER", marker, "secret", external)).pipe(
          Effect.provide(storeAt(s.db)),
        )
        expect(yield* s.sql`SELECT thread_id FROM thread_env WHERE name='EVENT_MARKER'`).toEqual([
          { thread_id: "mine" },
        ])
        opening.release()
        const delivered = yield* through(buffered, "rescreened progress", event("progress"))
        expect(delivered.at(-1)).toMatchObject({ data: { nested: ["[redacted]"] } })
      }),
    )
  }

  streamTest(
    "redacts a secret held in an event name",
    Effect.gen(function* () {
      const s = yield* emitter("plain", async (target) => {
        target.emit(`progress-${marker}`, { step: 1 })
      })
      yield* ThreadStore.use((store) => store.setEnv("mine", "EVENT_MARKER", marker, "secret", external)).pipe(
        Effect.provide(storeAt(s.db)),
      )
      const peer = yield* s.subscribe()
      const frames = yield* transcript(peer, yield* s.post())
      expect(frames.filter((f) => f.type === "event" && f.eventType.startsWith("progress-"))).toEqual([
        { type: "event", eventType: "progress-[redacted]", timestamp: expect.any(Number), data: { step: 1 } },
      ])
    }),
  )

  streamTest(
    "drops a buffered relayed event when its originating execution ends before delivery",
    Effect.gen(function* () {
      const opening = yield* heldOpening()
      const hold = pause()
      const s = yield* emitter("relayed", async (target) => {
        target.emit("while-live", { step: 1 })
        await hold.wait()
      })
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          hold.release()
          opening.release()
        }),
      )
      const parent = yield* s.subscribe()
      const active = yield* s.targetStream()
      opening.arm()
      const delayed = yield* s.targetStream()
      yield* opening.entered
      const sent = yield* s.post()
      yield* hold.entered
      yield* through(active, "relayed event while the chain is live", event("while-live"))
      hold.release()
      expect(records(yield* transcript(parent, sent)).at(-1)?.data.content).toBe("finished")
      yield* insertMessage(s.sql, "after-expiry", "child-thread")
      opening.release()
      const seen = yield* through(
        delayed,
        "child message after parent settlement",
        (f) => f.type === "message_data" && f.message_id === "after-expiry",
      )
      expect(seen.filter(event("while-live"))).toEqual([])
    }),
  )
})
