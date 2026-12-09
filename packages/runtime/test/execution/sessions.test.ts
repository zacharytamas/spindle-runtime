import { expect, it } from "@effect/vitest"
import { defineAgent, defineHandler, defineTool } from "@standardagents/spec"
import type { ThreadState } from "@standardagents/spec"
import { Effect, Fiber } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { gate, ok } from "#conformance/scenarios/harness.ts"
import { createThread, sendMessage, stateAtRest } from "#runtime/execution/trigger.ts"
import { admitEntry, appendMessages, drainEntries, settleRun } from "#runtime/scripts/store-fixtures.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import {
  toolCall as call,
  createChild,
  invoke,
  registry,
  row,
  seedChild,
  settled,
  treeSetup,
} from "#runtime/test/execution/tree-fixtures.ts"
import { claim, inMemory, storedMessages } from "#runtime/test/store/contract-fixtures.ts"

const take = (id: string, flowId: string) =>
  Effect.gen(function* () {
    yield* admitEntry(id, { kind: "message", message: { role: "user", content: "take" } }, { ...claim, flowId })
    expect(yield* drainEntries(id, flowId)).toHaveLength(1)
  })
const makeThread = () => ThreadStore.use((s) => s.createThread({ agentId: "assistant" }))

it.effect("rule 2 the first take opens above earlier messages, records its flow and clears the registry label", () =>
  Effect.gen(function* () {
    const parent = yield* makeThread()
    const { id: child } = yield* seedChild(parent.id)
    const sql = yield* SqlClient
    yield* sql`UPDATE subagents SET status_text='finished' WHERE reference=${child}`
    yield* appendMessages(child, [{ role: "user", content: "earlier" }])
    const [prior] = yield* sql<{ seq: number }>`SELECT MAX(seq) AS seq FROM messages WHERE thread_id=${child}`
    yield* take(child, "first-flow")
    const after = yield* row(child)
    expect(after).toMatchObject({ session_id: expect.any(String), session_due: null, session_flow: "first-flow" })
    expect.assert(prior)
    expect(after?.session_seq).toBeGreaterThan(prior.seq)
    const [delivered] = yield* sql<{
      seq: number
    }>`SELECT seq FROM messages WHERE thread_id=${child} AND content='take'`
    expect.assert(delivered)
    expect(after?.session_seq).toBeLessThanOrEqual(delivered.seq)
    expect(yield* sql`SELECT status_text FROM subagents WHERE reference=${child}`).toEqual([{ status_text: null }])
  }).pipe(Effect.provide(inMemory)),
)

it.effect("rules 1 and 3 a human handoff parks the same session until its answer is taken", () =>
  Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    expect((yield* sendMessage(id, "question")).outcome?.reason).toBe("stop_on_response")
    const parked = yield* row(id)
    expect(parked).toMatchObject({ session_id: expect.any(String), session_due: "b", session_flow: expect.any(String) })
    yield* take(id, "answer-flow")
    expect(yield* row(id)).toMatchObject({
      session_id: parked?.session_id,
      session_flow: "answer-flow",
      session_due: null,
    })
  }).pipe(Effect.provide(treeSetup().layer)),
)

for (const reason of [
  "max_session_turns",
  "session_stop",
  "session_fail",
  "state_stop_session",
  "step_error",
  "fatal_error",
  "execution_lost",
]) {
  it.effect(`rules 1 and 4 a participating ${reason} closes and the next take opens a fresh session`, () =>
    Effect.gen(function* () {
      const { id } = yield* makeThread()
      yield* take(id, claim.flowId)
      const before = yield* row(id)
      expect(before?.session_id).toStrictEqual(expect.any(String))
      const sql = yield* SqlClient
      yield* sql`UPDATE threads SET session_turns=3 WHERE id=${id}`
      if (reason === "execution_lost") {
        yield* RunStore.use((s) => s.recoverThread(id, true))
      } else {
        yield* settleRun(id, claim, {
          state: ["session_fail", "step_error", "fatal_error"].includes(reason) ? "failed" : "idle",
          reason,
        })
      }
      expect(yield* row(id)).toMatchObject({ session_id: null, session_due: null, session_turns: 0 })
      yield* take(id, "next")
      const next = yield* row(id)
      expect(next?.session_id).toStrictEqual(expect.any(String))
      expect(next?.session_id).not.toStrictEqual(before?.session_id)
    }).pipe(Effect.provide(inMemory)),
  )
}

it.effect(
  "rule 1 direct success, fatal setup and forced recovery preserve a parked child until direct stopSession closes it",
  () => {
    const tools = {
      noop: defineTool({ description: "do nothing", execute: async () => ok("done") }),
      finish: defineTool({
        description: "close session",
        execute: async (s: ThreadState) => {
          await s.stopSession()
          return ok("ended")
        },
      }),
    }
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const child = yield* createChild(id, "asker")
      yield* settled(child)
      const sql = yield* SqlClient
      const session = () => sql`SELECT session_id,session_due,session_flow,session_turns FROM threads WHERE id=${child}`
      const parked = yield* session()
      expect(parked).toMatchObject([{ session_id: expect.any(String), session_due: "b", session_turns: 1 }])
      expect(yield* invoke(child, "noop")).toMatchObject(ok("done"))
      expect(yield* session()).toStrictEqual(parked)
      const state = yield* stateAtRest(child)
      yield* sql`UPDATE threads SET agent_id='no-longer-installed' WHERE id=${child}`
      yield* Effect.promise(() => expect(state.invokeTool("noop", {})).rejects.toBeDefined())
      expect(yield* row(child)).toMatchObject({ run_state: "failed", run_reason: "fatal_error" })
      yield* sql`UPDATE threads SET agent_id='asker' WHERE id=${child}`
      expect(yield* session()).toStrictEqual(parked)
      const runs = yield* RunStore
      yield* runs.claimDirect(child, claim)
      yield* runs.recoverThread(child, true)
      expect(yield* session()).toStrictEqual(parked)
      expect(yield* registry(id)).toMatchObject([{ status: "awaiting_human" }])
      yield* invoke(child, "finish")
      expect(yield* session()).toMatchObject([{ session_id: null, session_due: null, session_turns: 0 }])
    }).pipe(Effect.provide(treeSetup({}, { tools }).layer))
  },
)

for (const throwing of [false, true]) {
  it.effect(
    `rule 3 a handler reply ${throwing ? "followed by a throw keeps the human from becoming due" : "hands control to the human when it succeeds"}`,
    () => {
      const handler = defineHandler({
        description: "reply",
        execute: async (state) => {
          await state.injectMessage({ role: "assistant", content: "reply" })
          if (throwing) {
            throw new Error("after reply")
          }
        },
      })
      const setup = treeSetup(
        {},
        {
          agents: [defineAgent({ name: "asker", sideA: { handler: "reply" }, sideB: { human: true } })],
          handlers: { reply: handler },
        },
      )
      return Effect.gen(function* () {
        const parent = yield* createThread("assistant")
        const child = yield* createChild(parent.id, "asker")
        yield* settled(child)
        expect((yield* storedMessages(child)).messages.map((m) => m.content)).toContain("reply")
        expect(yield* row(child)).toMatchObject({
          run_reason: throwing ? "handler_error" : "handler_idle",
          session_due: throwing ? null : "b",
        })
        expect(yield* registry(parent.id)).toMatchObject([{ status: throwing ? "failed" : "awaiting_human" }])
      }).pipe(Effect.provide(setup.layer))
    },
  )
}

it.effect("rule 2 an answered child reads running through its parent's handle before the answering turn ends", () => {
  const seen: unknown[] = []
  const entered = gate()
  const release = gate()
  const observe = defineTool({
    description: "Observe current status",
    execute: async (s: ThreadState) => {
      for (const parent of [await s.getParentThread(), await s.getParentThread()]) {
        seen.push(parent?.children.find((c) => c.reference === s.threadId)?.status)
      }
      entered.release()
      await release.opened
      return ok("observed")
    },
  })
  const setup = treeSetup(
    { byModel: { asker: { responses: [{ text: "Approve?" }, { toolCalls: [call("observe")] }, { text: "Thanks" }] } } },
    { tools: { observe } },
  )
  return Effect.gen(function* () {
    const parent = yield* createThread("assistant")
    const child = yield* createChild(parent.id, "asker")
    yield* settled(child)
    expect(yield* row(child)).toMatchObject({ session_due: "b" })
    // Review finding 14 of the narrowed build: the child parks with the registry status awaiting_human before the answer.
    const parked = (yield* stateAtRest(parent.id)).children.find((entry) => entry.reference === child)
    expect(parked?.status).toBe("awaiting_human")
    const answer = yield* Effect.forkScoped(sendMessage(child, "yes"))
    try {
      yield* Effect.promise(() => entered.opened)
      expect(yield* row(child)).toMatchObject({ session_due: null, run_state: "running" })
    } finally {
      release.release()
    }
    yield* Fiber.join(answer)
    expect(seen).toStrictEqual(["running", "running"])
  }).pipe(Effect.provide(setup.layer))
})
