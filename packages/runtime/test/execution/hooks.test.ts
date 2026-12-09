import { describe, expect, it } from "@effect/vitest"
import { defineHook } from "@standardagents/spec"
import type { Message } from "@standardagents/spec"
import { Effect, Fiber, Layer } from "effect"
import { project } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { SqliteLive } from "#platform"
import { argumentWatcher } from "#runtime/execution/call.ts"
import { layer as supervisorLayer, ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { createThread, sendMessage, stateAtRest } from "#runtime/execution/trigger.ts"
import { appendMessages } from "#runtime/scripts/store-fixtures.ts"
import { MessageStore } from "#runtime/store/MessageStore.ts"
import { layer } from "#runtime/store/sqlite.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"

import { registryOf } from "#runtime/test/spindle-driver.ts"

const feed = (key: string, deltas: readonly string[]) => {
  const watch = argumentWatcher(key)
  return deltas.map((delta) => watch(delta))
}

describe("argumentWatcher", () => {
  it("returns a string value once its closing quote arrives, one character at a time", () => {
    const text = '{"description": "say \\"hi\\" \\\\", "content": "x"}'
    const results = feed("description", [...text])
    const index = results.findIndex((result) => result !== undefined)
    expect(results[index]).toStrictEqual({ value: 'say "hi" \\' })
    expect(text.slice(0, index + 1)).toBe('{"description": "say \\"hi\\" \\\\"')
  })

  it("skips a nested object that holds the same key and quotes and braces in strings", () => {
    const text = '{"meta": {"description": "inner", "s": "}{]["}, "list": ["a", {"b": 1}], "description": "outer"}'
    expect(feed("description", [text])).toStrictEqual([{ value: "outer" }])
  })

  it("returns a number only when a delimiter ends it and an object when its brace closes", () => {
    expect(feed("n", ['{"n": 12', "3", ', "m": 1}'])).toStrictEqual([undefined, undefined, { value: 123 }])
    expect(feed("n", ['{"n": 4}'])).toStrictEqual([{ value: 4 }])
    expect(feed("o", ['{"o": {"a": [1, "}"]', "}"])).toStrictEqual([undefined, { value: { a: [1, "}"] } }])
  })

  it("returns nothing for a key that never appears", () => {
    expect(feed("description", ['{"content": "a"', ', "path": "b"}'])).toStrictEqual([undefined, undefined])
  })
})

// Terminate and an abort interrupt an execution. A hook that is running then must leave no partial write behind.
describe("an interrupted hook", () => {
  const run = (position: "before_create_message" | "after_create_message") =>
    Effect.gen(function* () {
      let entered: () => void = () => {}
      const inside = new Promise<void>((resolve) => {
        entered = resolve
      })
      let release!: () => void
      const cleanup = new Promise<void>((resolve) => {
        release = resolve
      })
      const hang = defineHook({
        hook: position,
        id: "hang",
        execute: (async (_state: unknown, message: Message) => {
          if (message.role === "assistant") {
            entered()
            await cleanup
          }
          return message
        }) as never,
      })
      const provider = new ScriptedProvider([{ text: "reply" }])
      const registry = registryOf(project({ provider, hooks: [hang], prompt: { hooks: ["hang"] } }))
      const store = Layer.fresh(layer.pipe(Layer.provide(SqliteLive({ filename: ":memory:" }))))
      return yield* Effect.gen(function* () {
        const threadStore = yield* ThreadStore
        const messageStore = yield* MessageStore
        const supervisor = yield* ThreadSupervisor
        const thread = yield* createThread("assistant")
        const fiber = yield* Effect.forkChild(sendMessage(thread.id, "go"))
        yield* Effect.promise(() => inside)
        yield* supervisor.abort(thread.id)
        expect((yield* threadStore.getThread(thread.id)).status.state).toBe("running")
        release()
        yield* Fiber.join(fiber)
        const stored = (yield* messageStore.getMessages(thread.id, { order: "asc", includeSilent: true })).messages
        yield* threadStore.transaction(appendMessages(thread.id, [{ role: "user", content: "later" }]))
        const after = (yield* messageStore.getMessages(thread.id, { order: "asc", includeSilent: true })).messages
        return { stored: stored.map((m) => m.content), after: after.map((m) => m.content) }
      }).pipe(Effect.provide(Layer.merge(registry, Layer.provideMerge(supervisorLayer(), store))))
    })

  it.effect("in before_create_message stores nothing of the message and leaves no transaction open", () =>
    Effect.gen(function* () {
      expect(yield* run("before_create_message")).toStrictEqual({ stored: ["go"], after: ["go", "later"] })
    }),
  )

  it.effect("in after_create_message keeps the whole stored message and leaves no transaction open", () =>
    Effect.gen(function* () {
      expect(yield* run("after_create_message")).toStrictEqual({
        stored: ["go", "reply"],
        after: ["go", "reply", "later"],
      })
    }),
  )
})

describe("an attachment with a throwing size getter", () => {
  class AttachmentError extends Error {
    override readonly name = "AttachmentError"
  }
  const failure = new AttachmentError("unavailable size")
  const file = {
    type: "file" as const,
    id: "a",
    name: "file",
    path: "/p",
    mimeType: "text/plain",
    get size(): number {
      throw failure
    },
  }
  const hook = defineHook({
    hook: "before_create_message",
    id: "attach",
    execute: async (_state, message) => ({ ...message, attachments: [file] }),
  })
  const registry = registryOf(
    project({ provider: new ScriptedProvider([]), hooks: [hook], agent: { hooks: ["attach"] } }),
  )
  const stores = layer.pipe(Layer.provide(SqliteLive({ filename: ":memory:" })))
  const live = Layer.merge(registry, Layer.provideMerge(supervisorLayer(), stores))

  it.effect("queueMessage rejects with the original error", () =>
    Effect.gen(function* () {
      const thread = yield* createThread("assistant")
      const state = yield* stateAtRest(thread.id)
      yield* Effect.promise(() =>
        expect(state.queueMessage({ role: "user", content: "x", attachments: [file] })).rejects.toBe(failure),
      )
    }).pipe(Effect.provide(live)),
  )

  it.effect("refuses the hook return as a hook failure", () =>
    Effect.gen(function* () {
      const thread = yield* createThread("assistant")
      const state = yield* stateAtRest(thread.id)
      yield* Effect.promise(() =>
        expect(state.injectMessage({ role: "user", content: "x" })).rejects.toMatchObject({
          _tag: "HookFailed",
          hook: "attach",
        }),
      )
    }).pipe(Effect.provide(live)),
  )
})
