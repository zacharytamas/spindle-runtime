import { describe, expect, it } from "@effect/vitest"
import { defineEffect } from "@standardagents/spec"
import type { ThreadState } from "@standardagents/spec"
import { Effect, Fiber, Layer } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { gate } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { sendMessage, stateAtRest } from "#runtime/execution/trigger.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { until } from "#runtime/test/cli/processes.ts"
import { own, rowsOf } from "#runtime/test/execution/scheduled-fixtures.ts"
import { createCall, results, row } from "#runtime/test/execution/tree-fixtures.ts"
import { calls, fnTool, upwardSetup } from "#runtime/test/execution/upward-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import { inMemory } from "#runtime/test/store/contract-fixtures.ts"

// M4-4 fix round 1: scheduled effects in a tree whose parent waits on a blocking child. These run on the live clock,
// because each one orders a poll against work that the test clock would run in the wrong order.

const blockingAsker = {
  subagents: [
    {
      agent: "asker",
      blocking: true,
      maxInstances: 1,
      initUserMessageProperty: "topic",
      parentCommunication: "explicit" as const,
    },
  ],
  stopOnResponse: true,
}

// Fix round 1, F2: a hold that commits after the due scan read a blocking child keeps that child's effect from running,
// though the stop's permit still lets the parent's wait start the child.
const holdAfterScan = () => {
  const observed = gate()
  const release = gate()
  let entered = 0
  const stores = Layer.effect(
    RunStore,
    RunStore.use((store) =>
      Effect.succeed({
        ...store,
        dueEffects: (...args: Parameters<typeof store.dueEffects>) =>
          store.dueEffects(...args).pipe(
            Effect.tap((ids) =>
              ids.length === 0
                ? Effect.void
                : Effect.promise(async () => {
                    observed.release()
                    await release.opened
                  })
            )
          ),
      })
    )
  ).pipe(Layer.provideMerge(inMemory))
  const fx = upwardSetup([{ text: "please review" }], {
    setup: {
      provider: new ScriptedProvider([{ toolCalls: [createCall("asker", "request", { topic: "task" })] }]),
      side: blockingAsker,
      effects: {
        finish_later: defineEffect("Complete", async (s: ThreadState) => {
          entered++
          await s.stopSession({ result: "effect during hold" })
        }),
      },
    },
  })
  return Effect.gen(function* holdAfterScan() {
    const parent = yield* own
    const sql = yield* SqlClient
    yield* Effect.forkChild(sendMessage(parent.threadId, "start"))
    const parked = sql<{ id: string }>`SELECT id FROM threads
      WHERE parent_id=${parent.threadId} AND run_state='idle' AND session_due IS NOT NULL`
    yield* until(
      "the parked child",
      Effect.map(parked, (rows) => rows.length === 1)
    )
    const [child] = yield* parked
    expect.assert(child)
    const state = yield* stateAtRest(child.id)
    const id = yield* Effect.promise(() => state.scheduleEffect("finish_later", {}))
    yield* Effect.promise(() => observed.opened)
    expect(yield* ThreadSupervisor.use((s) => s.stopAll)).toBe(true)
    release.release()
    yield* Effect.sleep("1 second")
    expect({ entered, rows: yield* rowsOf(child.id), root: yield* row(parent.threadId) }).toMatchObject({
      entered: 0,
      rows: [{ id, flow_id: null }],
      root: { work_held: 1 },
    })
  }).pipe(Effect.ensuring(Effect.sync(release.release)), Effect.provide(makeLayer(fx.setup, { stores })))
}

// Fix round 1, F3: a blocking parent keeps waiting while its child's due effect can still answer it.
const dueAnswer = () => {
  let completed = 0
  const fx = upwardSetup([calls("schedule")], {
    tools: {
      schedule: fnTool(async (s) => {
        await s.scheduleEffect("finish_later", {})
      }),
    },
    setup: {
      side: blockingAsker,
      provider: new ScriptedProvider([{ toolCalls: [createCall("asker", "request", { topic: "task" })] }]),
      effects: {
        finish_later: defineEffect("Return the result", async (s: ThreadState) => {
          await s.stopSession({ result: "real answer" })
          completed++
        }),
      },
    },
  })
  return Effect.gen(function* dueAnswer() {
    const parent = yield* own
    // The stall check runs as the child settles, before the next poll can claim the effect.
    yield* sendMessage(parent.threadId, "start", { stepCap: 1 })
    const [answer] = yield* results(parent.threadId)
    expect({ completed, answer }).toMatchObject({ completed: 1, answer: { content: "real answer" } })
  }).pipe(Effect.provide(makeLayer(fx.setup)))
}

// Fix round 2, F3: after the first Ctrl-C, a held child whose only work left is a due effect cannot answer, so its
// blocking parent gets the ordinary stalled-child outcome and settles. The effect waits for the human's next send.
const heldDueEffect = () => {
  const entered = gate()
  const leave = gate()
  let completed = 0
  const fx = upwardSetup([calls("schedule")], {
    tools: {
      schedule: fnTool(async (s) => {
        await s.scheduleEffect("finish_later", {})
        entered.release()
        await leave.opened
      }),
    },
    setup: {
      side: blockingAsker,
      provider: new ScriptedProvider([{ toolCalls: [createCall("asker", "request", { topic: "task" })] }]),
      effects: {
        finish_later: defineEffect("Return the result", async (s: ThreadState) => {
          completed++
          await s.stopSession({ result: "effect during hold" })
        }),
      },
    },
  })
  return Effect.gen(function* heldDueEffect() {
    const parent = yield* own
    const sql = yield* SqlClient
    const run = yield* Effect.forkChild(sendMessage(parent.threadId, "start", { stepCap: 1 }))
    yield* Effect.promise(() => entered.opened)
    expect(yield* ThreadSupervisor.use((s) => s.stopAll)).toBe(true)
    leave.release()
    yield* Fiber.join(run).pipe(Effect.timeout("10 seconds"))
    const [child] = yield* sql<{ id: string }>`SELECT id FROM threads WHERE parent_id=${parent.threadId}`
    expect.assert(child)
    const [answer] = yield* results(parent.threadId)
    expect({
      completed,
      answer: answer?.content,
      root: yield* row(parent.threadId),
      effects: yield* rowsOf(child.id),
    }).toMatchObject({
      completed: 0,
      answer: expect.stringMatching(/nothing left to run/),
      root: { work_held: 1, run_state: "idle" },
      effects: [{ name: "finish_later", flow_id: null }],
    })
  }).pipe(Effect.ensuring(Effect.sync(leave.release)), Effect.provide(makeLayer(fx.setup)))
}

describe("scheduled effects and blocking waits", () => {
  it.live("a hold that commits after the due scan keeps a blocking child's effect from running", holdAfterScan, 15_000)

  it.live("a blocking parent waits for the answer its child's due effect delivers", dueAnswer, 15_000)

  it.live("a held child's only due effect gives its blocking parent the stalled outcome", heldDueEffect, 15_000)
})
