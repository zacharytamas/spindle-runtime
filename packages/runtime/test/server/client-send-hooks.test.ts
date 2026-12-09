import { describe, expect, it } from "@effect/vitest"
import { defineAgent, defineHook, defineModel, definePrompt, defineTool } from "@standardagents/spec"
import type { ThreadState } from "@standardagents/spec"
import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { attempt, gate, ok } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { createThread, sendMessage, stateAtRest } from "#runtime/execution/trigger.ts"
import { delivered, receipt, sendClient, sendLayer } from "#runtime/test/server/client-send-fixtures.ts"
import { insert } from "#runtime/test/server/message-file-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import { storedMessages } from "#runtime/test/store/contract-fixtures.ts"

const rename = defineHook({
  id: "rename",
  hook: "before_create_message",
  execute: async (_state, draft) =>
    draft.content === "rename me"
      ? { ...draft, id: "hook-chose-this", content: "revised", metadata: { sawId: draft.id } }
      : draft,
})

// Fix round 1, finding 6: a hook after the one that renamed the draft sees the reserved id.
const witness = defineHook({
  id: "witness",
  hook: "before_create_message",
  execute: async (_state, draft) =>
    draft.content === "revised" ? { ...draft, metadata: { ...draft.metadata, laterSaw: draft.id } } : draft,
})

describe("client and tool message ids", () => {
  it.live("keeps the promised client id, applies the hook's other edits and logs a warning", () => {
    const logs: string[] = []
    return Effect.gen(function* () {
      const app = yield* sendClient
      const id = yield* receipt(yield* app.post({ role: "user", content: "rename me" }))
      expect(yield* delivered(app.id, id)).toMatchObject({ id, content: "revised", metadata: { sawId: id } })
      const { messages } = yield* storedMessages(app.id)
      expect(messages.map((m) => m.id)).not.toContain("hook-chose-this")
      expect(logs.filter((line) => line.includes("level=WARN")).join("\n")).toMatch(/\bid\b|messageId/iu)
    }).pipe(
      Effect.provide(
        sendLayer(
          {
            provider: new ScriptedProvider([{ text: "done" }]),
            agent: { hooks: ["rename"] },
            hooks: [rename],
          },
          logs,
        ),
      ),
    )
  })

  it.live("shows a later hook the reserved id and keeps the id out of the rename warning", () => {
    const logs: string[] = []
    return Effect.gen(function* () {
      const app = yield* sendClient
      const id = yield* receipt(yield* app.post({ role: "user", content: "rename me" }))
      expect(yield* delivered(app.id, id)).toMatchObject({ id, metadata: { sawId: id, laterSaw: id } })
      const warnings = logs.filter((line) => line.includes("level=WARN"))
      expect(warnings.join("\n")).toMatch(/rename.*changed the id/u)
      expect(warnings.join("\n")).not.toContain(id)
    }).pipe(
      Effect.provide(
        sendLayer(
          {
            provider: new ScriptedProvider([{ text: "done" }]),
            agent: { hooks: ["rename", "witness"] },
            hooks: [rename, witness],
          },
          logs,
        ),
      ),
    )
  })

  it.live("refuses injectMessage with MessageIdTaken while another thread owns the queued client id", () => {
    const release = gate()
    let target: string | undefined
    const hold = defineHook({
      id: "hold",
      hook: "before_create_message",
      execute: async (_state, draft) => {
        if (draft.content === "reserved") {
          await release.opened
        }
        return draft.content === "competing write" && target ? { ...draft, id: target } : draft
      },
    })
    return Effect.gen(function* () {
      const app = yield* sendClient
      const other = yield* createThread("assistant")
      const state = yield* stateAtRest(other.id)
      const sql = yield* SqlClient
      try {
        target = yield* receipt(yield* app.post({ role: "user", content: "reserved" }))
        expect(yield* sql`SELECT message_id FROM queue WHERE thread_id=${app.id}`).toEqual([{ message_id: target }])
        yield* Effect.promise(() =>
          expect(state.injectMessage({ role: "user", content: "competing write" })).rejects.toMatchObject({
            _tag: "MessageIdTaken",
            messageId: target,
          }),
        )
        expect((yield* storedMessages(other.id)).messages).toEqual([])
      } finally {
        release.release()
      }
      expect(yield* delivered(app.id, target)).toMatchObject({ content: "reserved" })
    }).pipe(
      Effect.provide(
        sendLayer({
          provider: new ScriptedProvider([{ text: "done" }]),
          hooks: [hold],
          agent: { hooks: ["hold"] },
        }),
      ),
    )
  })
})

// Fix round 1, finding 5 (requirement 2eb0a98d): a drain whose promised id was taken after admission never stores the
// message under another id.
describe("client send drain", () => {
  it.live("never stores a client send under an id other than the one its 202 returned", () => {
    const entered = gate()
    const release = gate()
    const hold = defineHook({
      id: "hold",
      hook: "before_create_message",
      execute: async (_state, draft) => {
        if (draft.content === "promised") {
          entered.release()
          await release.opened
        }
        return draft
      },
    })
    return Effect.gen(function* () {
      const app = yield* sendClient
      const other = yield* createThread("assistant")
      const sql = yield* SqlClient
      try {
        const target = yield* receipt(yield* app.post({ role: "user", content: "promised" }))
        yield* Effect.promise(() => entered.opened)
        // Only a defect elsewhere could store this id while it is reserved, so the test lifts the reservation to do so.
        yield* sql`UPDATE queue SET message_id = NULL WHERE message_id = ${target}`
        yield* insert(other.id, target)
      } finally {
        release.release()
      }
      yield* (yield* ThreadSupervisor).awaitQuiet(app.id)
      const { messages } = yield* storedMessages(app.id)
      expect(messages.filter((m) => m.content === "promised")).toEqual([])
    }).pipe(
      Effect.provide(
        sendLayer({
          provider: new ScriptedProvider([{ text: "done" }]),
          hooks: [hold],
          agent: { hooks: ["hold"] },
        }),
      ),
    )
  })
})

const toolRun = (role: "system" | "user") => {
  const tool = defineTool({
    description: "Queue a follow-up message",
    execute: async (state: ThreadState) => {
      // A JavaScript package can supply a role outside the TypeScript signature.
      const outcome = await attempt(() => Reflect.apply(state.queueMessage, state, [{ role, content: "rename me" }]))
      return ok(outcome)
    },
  })
  const provider = new ScriptedProvider([{ toolCalls: [{ name: "enqueue", arguments: {} }] }, { text: "done" }])
  return Effect.gen(function* () {
    const { id } = yield* createThread("pack/entry")
    yield* sendMessage(id, "call the tool")
    return (yield* storedMessages(id)).messages
  }).pipe(
    Effect.provide(
      makeLayer({
        provider,
        packages: [
          {
            packageId: "pack",
            entryAgents: ["entry"],
            hooks: [rename],
            tools: { enqueue: tool },
            models: [defineModel({ name: "test", model: "test", provider: provider.factory })],
            prompts: [
              definePrompt({
                name: "prompt",
                prompt: "Test",
                model: "test",
                toolDescription: "Test",
                tools: ["enqueue"],
              }),
            ],
            agents: [
              defineAgent({ name: "entry", hooks: ["rename"], sideA: { prompt: "prompt" }, sideB: { human: true } }),
            ],
          },
        ],
      }),
    ),
  )
}

describe("package tool queueMessage", () => {
  it.effect("refuses the system role at the tool boundary", () =>
    Effect.gen(function* () {
      const messages = yield* toolRun("system")
      expect(messages.find((m) => m.role === "tool")).toMatchObject({ content: "QueueRefused", tool_status: "success" })
      expect(messages.map((m) => m.role)).not.toContain("system")
    }),
  )

  it.effect("honors a hook's chosen id for a tool's queued user message", () =>
    Effect.gen(function* () {
      const messages = yield* toolRun("user")
      expect(messages.find((m) => m.role === "tool")).toMatchObject({ content: "done", tool_status: "success" })
      expect(messages.filter((m) => m.content === "revised")).toMatchObject([{ id: "hook-chose-this", role: "user" }])
    }),
  )
})
