// Narrow recheck of fix round 2 (GPT-6.2 Astra, /tmp/m3b-2-recheck2/recheck.md), adapted from its probes.
import { expect, it } from "@effect/vitest"
import { defineHook, defineTool } from "@standardagents/spec"
import { Effect, Fiber, Layer } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { TestClock } from "effect/testing"
import { z } from "zod"
import { gate, ok } from "#conformance/scenarios/harness.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { createThread, sendMessage, stateAtRest } from "#runtime/execution/trigger.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { classifiedAt } from "#runtime/store/SubagentStore.ts"
import { createChild, invoke } from "#runtime/test/execution/tree-fixtures.ts"
import { calls, childOf, pending, resultText, upwardSetup } from "#runtime/test/execution/upward-fixtures.ts"
import { inMemory, storedMessages } from "#runtime/test/store/contract-fixtures.ts"

it.effect(
  "rule 43 a direct close requested during initialization redacts with the declarations of its hook context",
  () => {
    const entered = gate()
    const leave = gate()
    const declaration = "REVIEW_FIXTURE_FIELD"
    const fresh = "fixture-new-value"
    let hookClass: string | undefined
    let activeClassified: boolean | undefined
    let observed: string[] | undefined
    const init = defineHook({
      id: "initialize",
      hook: "after_thread_created",
      execute: async (state) => {
        hookClass = await state.envType(declaration)
        await state.stopSession({ result: "public receipt" })
        entered.release()
        await leave.opened
      },
    })
    const wrapper = Layer.effect(
      RunStore,
      Effect.gen(function* wrapper() {
        const store = yield* RunStore
        const sql = yield* SqlClient
        const settle: typeof store.settle = (...args) => {
          const facts = args[3].upward
          if (!args[3].direct || args[3].sessionAction !== "state_stop_session" || facts === undefined) {
            return store.settle(...args)
          }
          observed = [...facts.secrets.names]
          return Effect.flatMap(classifiedAt(sql, args[0], facts.secrets), (set) => {
            activeClassified = set.has(fresh)
            return store.settle(...args)
          })
        }
        return RunStore.of({ ...store, settle })
      })
    )
    const declared = defineTool({
      description: "Tool with a declared name",
      variables: [{ name: declaration, type: "secret", required: false, description: "Fixture classification" }],
      execute: async () => ({ status: "success", result: "done" }),
    })
    const env = upwardSetup([], {
      tools: { declared },
      child: { hooks: ["initialize"] },
      hooks: [init],
      layer: { stores: Layer.provideMerge(wrapper, inMemory) },
    })
    return Effect.gen(function* () {
      yield* env.park
      expect(yield* (yield* ThreadSupervisor).stopAll).toBe(true)
      const parent = yield* createThread("assistant")
      // Fix round 1: a stop holds only the trees it stopped, so this tree is held as a stop would hold it, and its new
      // child waits for the direct run below.
      yield* SqlClient.use((sql) => sql`UPDATE threads SET work_held = 1 WHERE id = ${parent.id}`)
      const child = yield* createChild(parent.id, "asker", "worker", {})
      const writer = yield* stateAtRest(child)
      yield* Effect.promise(() => writer.setEnv(declaration, "fixture-old-value", { type: "text" }))
      const direct = yield* Effect.forkScoped(invoke(child, "declared"))
      yield* Effect.promise(() => entered.opened)
      yield* Effect.promise(() => writer.setEnv(declaration, fresh, { type: "text" }))
      yield* ThreadSupervisor.use((s) => s.abort(child))
      yield* TestClock.adjust("1 millis")
      leave.release()
      yield* Fiber.join(direct)
      expect((yield* pending(parent.id))[0]?.payload.content).toBe(resultText(child, "public receipt"))
      expect(hookClass).toBe("secret")
      expect(observed).toContain(declaration)
      expect(activeClassified).toBe(true)
    }).pipe(Effect.provide(env.layer))
  }
)

for (const refuse of [true, false]) {
  it.effect(
    `rule 41 an abort keeps holding an entered status tool's callback when its label write ${refuse ? "fails" : "succeeds"}`,
    () => {
      const entered = gate()
      const leave = gate()
      let returned = false
      const tool = defineTool({
        description: "Record update",
        args: z.object({ status: z.string() }),
        execute: async () => {
          entered.release()
          await leave.opened
          returned = true
          return ok("completed")
        },
      })
      const env = upwardSetup([calls("update_status", { status: "in progress" }), { text: "a successor reply" }], {
        tools: { update_status: tool },
      })
      return Effect.gen(function* () {
        const parent = yield* env.park
        const child = yield* childOf(parent.id)
        const sql = yield* SqlClient
        if (refuse) {
          yield* sql`CREATE TEMP TRIGGER failed_label BEFORE UPDATE OF status_text ON subagents
          WHEN NEW.status_text = 'in progress' BEGIN SELECT RAISE(FAIL, 'simulated status write failure'); END`
        }
        const run = yield* Effect.forkScoped(sendMessage(child, "go"))
        yield* Effect.promise(() => entered.opened)
        yield* (yield* ThreadSupervisor).abort(child)
        yield* TestClock.adjust("1 millis")
        const atAbort = (yield* sql<{ run_state: string }>`SELECT run_state FROM threads WHERE id = ${child}`)[0]
        yield* Effect.forkScoped(sendMessage(child, "second command"))
        yield* TestClock.adjust("1 millis")
        const secondStored = (yield* storedMessages(child)).messages.some((m) => m.content === "a successor reply")
        expect(returned).toBe(false)
        expect(secondStored).toBe(false)
        expect(atAbort?.run_state).toBe("running")
        leave.release()
        yield* Fiber.join(run)
      }).pipe(Effect.provide(env.layer))
    }
  )
}
