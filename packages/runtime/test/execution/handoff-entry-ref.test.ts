import { describe, expect, it } from "@effect/vitest"
import { defineAgent, defineModel, definePrompt, defineTool } from "@standardagents/spec"
import type { ThreadState } from "@standardagents/spec"
import { Effect } from "effect"
import * as Migrator from "effect/sql/Migrator"
import { SqlClient } from "effect/sql/SqlClient"
import { holding, ok } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { SqliteLive } from "#platform"
import { createThread, sendMessage } from "#runtime/execution/trigger.ts"
import threadsMigration from "#runtime/store/migrations/0001_threads.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import type { ExtendedSetup } from "#runtime/test/spindle-driver.ts"
import { storedMessages, withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"

const billing = defineAgent({
  name: "billing",
  exposeAsTool: true,
  toolDescription: "Transfer to billing",
  sideA: { prompt: "worker" },
  sideB: { human: true },
})
const worker = definePrompt({
  name: "worker",
  toolDescription: "Handle billing",
  model: "scripted",
  prompt: [{ type: "env", property: "QUEUE" }],
  variables: [{ name: "QUEUE", description: "Queue", type: "text", required: true }],
})
const setup = (provider: ScriptedProvider, queue = "billing-public"): ExtendedSetup => ({
  provider,
  side: { prompt: "router" },
  prompt: { name: "router", tools: [{ name: "billing", env: { QUEUE: queue } }] },
  agents: [billing],
  prompts: [worker],
})
const call = (name: string) => ({ toolCalls: [{ name, arguments: {} }] })
const transfer = Effect.gen(function* () {
  const { id } = yield* createThread("assistant")
  const { outcome } = yield* sendMessage(id, "Transfer to billing")
  expect(outcome?.reason, outcome?.error?.message).toBe("stop_on_response")
  expect((yield* (yield* ThreadStore).getThread(id)).agentId).toBe("billing")
  return id
})

describe("Handoff entry reference", () => {
  it.effect("resolves the required queue on the next send", () => {
    const provider = new ScriptedProvider([call("billing"), { text: "Ready." }, { text: "Still here." }])
    return Effect.gen(function* () {
      const id = yield* transfer
      const { outcome } = yield* sendMessage(id, "Follow up")
      expect(outcome?.reason, outcome?.error?.message).toBe("stop_on_response")
      expect(provider.requests[2]?.messages[0]).toStrictEqual({ role: "system", content: "billing-public" })
    }).pipe(Effect.provide(makeLayer(setup(provider))))
  })

  it.effect("uses the edited entry on the third message", () =>
    withDatabaseFile((filename) =>
      Effect.gen(function* () {
        const first = new ScriptedProvider([call("billing"), { text: "Ready." }, { text: "Here." }])
        const prompts = [{ ...worker, env: { QUEUE: "billing-public" } }]
        const id = yield* Effect.gen(function* () {
          const thread = yield* transfer
          const { outcome } = yield* sendMessage(thread, "Second message")
          expect(outcome?.reason, outcome?.error?.message).toBe("stop_on_response")
          expect(first.requests[2]?.messages[0]).toStrictEqual({ role: "system", content: "billing-public" })
          return thread
        }).pipe(Effect.provide(makeLayer({ ...setup(first), prompts }, { filename })))

        const next = new ScriptedProvider([{ text: "Here." }])
        const { outcome } = yield* sendMessage(id, "Third message").pipe(
          Effect.provide(makeLayer({ ...setup(next, "billing-eu"), prompts }, { filename })),
        )
        expect(outcome?.reason, outcome?.error?.message).toBe("stop_on_response")
        expect(next.requests[0]?.messages[0]).toStrictEqual({ role: "system", content: "billing-eu" })
      }),
    ),
  )

  it.effect("redacts the entry secret in later requests and stored tool results without copying it to threads", () => {
    const token = "synthetic-entry-key-9327"
    const provider = new ScriptedProvider([call("billing"), { text: "Ready." }, call("receipt"), { text: "Done." }])
    return Effect.gen(function* () {
      const id = yield* transfer
      const sql = yield* SqlClient
      expect(holding(yield* sql`SELECT * FROM threads`, token)).toStrictEqual([])
      const { outcome } = yield* sendMessage(id, "Get receipt")
      expect(outcome?.reason, outcome?.error?.message).toBe("stop_on_response")
      expect(provider.requests[3]?.messages).toContainEqual(
        expect.objectContaining({ role: "tool", content: "key [redacted]" }),
      )
      expect(holding(provider.requests, token)).toStrictEqual([])
      const { messages } = yield* storedMessages(id)
      expect(messages.find((m) => m.name === "receipt" && m.role === "tool")?.content).toBe("key [redacted]")
      expect(holding(messages, token)).toStrictEqual([])
    }).pipe(
      Effect.provide(
        makeLayer({
          ...setup(provider),
          prompt: { name: "router", tools: [{ name: "billing", env: { KEY: token } }] },
          prompts: [
            {
              ...worker,
              prompt: "Get receipts.",
              variables: [{ name: "KEY", description: "Key", type: "secret", required: true }],
              tools: ["receipt"],
            },
          ],
          tools: { receipt: defineTool({ description: "Read receipt", execute: async () => ok(`key ${token}`) }) },
        }),
      ),
    )
  })

  it.effect("clears the previous reference on a handoff without entry env", () => {
    const provider = new ScriptedProvider([call("billing"), { text: "Ready." }, call("closer"), { text: "Closed." }])
    return Effect.gen(function* () {
      const id = yield* transfer
      const sql = yield* SqlClient
      const store = yield* ThreadStore
      const reference = { prompt: "router", tool: "billing" }
      expect(yield* store.getThread(id)).toMatchObject({ handoffEntry: reference })
      const [before] = yield* sql<{ handoff_entry: string }>`SELECT * FROM threads WHERE id = ${id}`
      expect(JSON.parse(before?.handoff_entry ?? "null")).toStrictEqual(reference)
      const { outcome } = yield* sendMessage(id, "Close ticket")
      expect(outcome?.reason, outcome?.error?.message).toBe("stop_on_response")
      expect(yield* store.getThread(id)).toMatchObject({ agentId: "closer", handoffEntry: null })
      const [after] = yield* sql`SELECT * FROM threads WHERE id = ${id}`
      expect(after).toMatchObject({ handoff_entry: null })
    }).pipe(
      Effect.provide(
        makeLayer({
          ...setup(provider),
          agents: [billing, { ...billing, name: "closer", sideA: { prompt: "close" } }],
          prompts: [
            { ...worker, tools: ["closer"] },
            { ...worker, name: "close", prompt: "Close tickets.", variables: [] },
          ],
        }),
      ),
    )
  })

  it.effect("fails before contacting the provider when the source entry is removed", () =>
    withDatabaseFile((filename) =>
      Effect.gen(function* () {
        const first = new ScriptedProvider([call("billing"), { text: "Ready." }])
        const id = yield* transfer.pipe(Effect.provide(makeLayer(setup(first), { filename })))
        const next = new ScriptedProvider([{ text: "Should not run." }])
        const { outcome } = yield* sendMessage(id, "Follow up").pipe(
          Effect.provide(makeLayer({ ...setup(next), prompt: { name: "router", tools: [] } }, { filename })),
        )
        expect(next.requests).toStrictEqual([])
        expect(outcome).toMatchObject({
          status: "failed",
          reason: "fatal_error",
          error: { message: `Thread ${id} was handed off by router's entry for billing, which no longer exists` },
        })
      }),
    ),
  )

  it.effect("keeps the owner's prompt defaults for a pre-migration thread", () =>
    withDatabaseFile((filename) =>
      Effect.gen(function* () {
        const id = "pre-entry-reference"
        yield* Effect.gen(function* () {
          yield* Migrator.make({})({ loader: Migrator.fromRecord({ "0001_threads": threadsMigration }) })
          const sql = yield* SqlClient
          yield* sql`INSERT INTO threads (id, agent_id, arguments, created_at) VALUES (${id}, 'billing', '{}', 1)`
        }).pipe(Effect.provide(SqliteLive({ filename })))
        const provider = new ScriptedProvider([{ text: "Ready." }])
        const { outcome } = yield* sendMessage(id, "Follow up").pipe(
          Effect.provide(
            makeLayer({ ...setup(provider), prompts: [{ ...worker, env: { QUEUE: "owner-default" } }] }, { filename }),
          ),
        )
        expect(outcome?.reason, outcome?.error?.message).toBe("stop_on_response")
        expect(provider.requests[0]?.messages[0]).toStrictEqual({ role: "system", content: "owner-default" })
      }),
    ),
  )

  it.effect("keeps the owner's entry queue out of a queued agent's request", () => {
    const provider = new ScriptedProvider([
      call("billing"),
      { text: "Ready." },
      call("ask_helper"),
      { text: "Here." },
      { text: "Here." },
    ])
    const helper = new ScriptedProvider([{ text: "Checked." }])
    const live = makeLayer({
      ...setup(provider, "b-queue"),
      agents: [billing, defineAgent({ name: "helper", sideA: { prompt: "helper_prompt" }, sideB: { human: true } })],
      prompts: [
        { ...worker, tools: ["ask_helper"] },
        { ...worker, name: "helper_prompt", model: "helper_model", env: { QUEUE: "c-queue" } },
      ],
      models: [defineModel({ name: "helper_model", model: "helper", provider: helper.factory })],
      tools: {
        ask_helper: defineTool({
          description: "Ask the helper to check the queue",
          execute: async (state: ThreadState) => {
            await state.runAgent("helper")
            return ok("Queued.")
          },
        }),
      },
    })
    return Effect.gen(function* () {
      const id = yield* transfer
      const second = yield* sendMessage(id, "Ask the helper")
      expect(second.outcome?.reason, second.outcome?.error?.message).toBe("stop_on_response")
      expect(helper.requests[0]?.messages[0]).toStrictEqual({ role: "system", content: "c-queue" })

      const nextRequest = provider.requests.length
      const third = yield* sendMessage(id, "Back to billing")
      expect(third.outcome?.reason, third.outcome?.error?.message).toBe("stop_on_response")
      expect(provider.requests[nextRequest]?.messages[0]).toStrictEqual({ role: "system", content: "b-queue" })
    }).pipe(Effect.provide(live))
  })
})
