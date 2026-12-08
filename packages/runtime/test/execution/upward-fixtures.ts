import { expect } from "@effect/vitest"
import { defineAgent, defineModel, definePrompt, defineTool } from "@standardagents/spec"
import type { AgentDefinition, ThreadState } from "@standardagents/spec"
import { Effect, Fiber } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import break_history from "#conformance/fixtures/subagents/agents/tools/break_history.ts"
import finish from "#conformance/fixtures/subagents/agents/tools/finish.ts"
import give_up from "#conformance/fixtures/subagents/agents/tools/give_up.ts"
import signal from "#conformance/fixtures/subagents/agents/tools/signal.ts"
import update_status from "#conformance/fixtures/subagents/agents/tools/update_status.ts"
import { gate, ok } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import type { ScriptStep } from "#conformance/ScriptedProvider.ts"
import { createThread, sendMessage } from "#runtime/execution/trigger.ts"
import { seedChild } from "#runtime/test/execution/tree-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import type { ExtendedSetup } from "#runtime/test/spindle-driver.ts"
import { storedMessages } from "#runtime/test/store/contract-fixtures.ts"

export const resultText = (ref: string, result = "") =>
  `Subagent (reference: ${ref}) has returned the following result:${result && `\n\n${result}`}`
export const failedText = (ref: string, detail: string) => `Subagent (reference: ${ref}) failed:\n\n${detail}`
export const lostText = (ref: string) =>
  failedText(ref, "Spindle lost the child's run before it settled, so it does not know the outcome.")
export const limitText = (ref: string, last = "") =>
  `Subagent (reference: ${ref}) reached its turn limit without returning a result.${last && `\n\nLast reply:\n${last}`}`
export const fnTool = (fn: (state: ThreadState) => Promise<void>) =>
  defineTool({
    description: "Run the test operation",
    execute: async (state: ThreadState) => {
      await fn(state)
      return ok("ran")
    },
  })
export const calls = (name: string, args: Record<string, unknown> = {}) => ({ toolCalls: [{ name, arguments: args }] })

export function upwardSetup(
  steps: readonly ScriptStep[],
  options: {
    child?: Partial<AgentDefinition>
    tools?: ExtendedSetup["tools"]
    hooks?: ExtendedSetup["hooks"]
    handlers?: ExtendedSetup["handlers"]
    setup?: Partial<ExtendedSetup>
    childProvider?: ScriptedProvider
    layer?: Parameters<typeof makeLayer>[1]
  } = {}
) {
  const parked = gate()
  const release = gate()
  let parentState: ThreadState | undefined
  const tools = {
    noop: fnTool(async () => {}),
    pass: fnTool(async () => {}),
    finish,
    give_up,
    update_status,
    signal,
    break_history,
    ...options.tools,
  }
  const provider = options.childProvider ?? new ScriptedProvider(steps)
  const setup: ExtendedSetup = {
    provider: new ScriptedProvider([calls("park"), ...Array.from({ length: 12 }, () => ({ text: "parent reply" }))]),
    side: { stopOnResponse: true, subagents: [{ agent: "asker" }] },
    tools: {
      ...tools,
      park: fnTool(async (state) => {
        parentState = state
        parked.release()
        await release.opened
      }),
    },
    models: [defineModel({ name: "worker", model: "worker", provider: provider.factory })],
    agents: [
      defineAgent({
        name: "asker",
        sideA: {
          prompt: "worker",
          stopOnResponse: true,
          sessionStop: { name: "finish", messageProperty: "result", attachmentsProperty: "files" },
          sessionFail: { name: "give_up", messageProperty: "reason" },
          sessionStatus: { name: "update_status", messageProperty: "status" },
        },
        sideB: { human: true },
        ...options.child,
      }),
    ],
    prompts: [
      definePrompt({
        name: "worker",
        model: "worker",
        toolDescription: "Worker",
        prompt: "Do the work.",
        tools: Object.keys(tools),
      }),
    ],
    ...(options.hooks && { hooks: options.hooks }),
    ...(options.handlers && { handlers: options.handlers }),
    ...options.setup,
  }
  const park = Effect.gen(function* park() {
    const { id } = yield* createThread("assistant")
    const run = yield* Effect.forkScoped(sendMessage(id, "park"))
    yield* Effect.promise(() => parked.opened)
    yield* Effect.addFinalizer(() => Effect.sync(release.release))
    expect.assert(parentState)
    return { id, state: parentState, resume: Effect.andThen(Effect.sync(release.release), Fiber.join(run)) }
  })
  return { park, setup, layer: makeLayer(setup, options.layer), provider }
}

export const childOf = (parent: string, mode: "implicit" | "explicit" = "implicit", side: "a" | "b" = "a") =>
  Effect.gen(function* childOf() {
    const { id } = yield* seedChild(parent)
    const sql = yield* SqlClient
    yield* sql`UPDATE subagents SET parent_communication=${mode}, side=${side} WHERE reference=${id}`
    return id
  })
export const pending = (id: string) =>
  SqlClient.use((sql) =>
    Effect.map(
      sql<{
        seq: number
        kind: string
        wake: number
        payload: string
      }>`SELECT seq,kind,wake,payload FROM queue WHERE thread_id=${id} ORDER BY seq`,
      (rows) => rows.map((r) => ({ ...r, payload: JSON.parse(r.payload) }))
    )
  )
export const delivery = (ref: string, content: string, role: "user" | "assistant" = "user") => ({
  kind: "message",
  wake: 1,
  payload: { role, content, silent: true, subagent_id: ref, metadata: { subagent_id: ref } },
})
export const verifyDelivery = (
  parent: Effect.Success<ReturnType<typeof upwardSetup>["park"]>,
  expected: ReturnType<typeof delivery>[]
) =>
  Effect.gen(function* verifyDelivery() {
    const entries = yield* pending(parent.id)
    expect(entries).toMatchObject(expected)
    yield* parent.resume
    const { messages } = yield* storedMessages(parent.id)
    const sql = yield* SqlClient
    for (const [index, entry] of entries.entries()) {
      const matches = yield* sql<{
        id: string
      }>`SELECT id FROM messages WHERE thread_id=${parent.id} AND admission_seq=${entry.seq}`
      expect(matches).toHaveLength(1)
      expect(messages.find((m) => m.id === matches[0]?.id)).toMatchObject(expected[index]?.payload ?? {})
    }
  })
