import { expect, it } from "@effect/vitest"
import { defineAgent, defineHook, defineTool } from "@standardagents/spec"
import { Effect } from "effect"
import { attempt, gate } from "#conformance/scenarios/harness.ts"
import { createThread, stateAtRest } from "#runtime/execution/trigger.ts"
import { createChild, row, settled, treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"

// Design note rule 27 and ownership decision 7: a child's initialization inside a direct call from a hook at rest writes
// under the call's chain, so neither the hook's writes nor the marker commit once the hook that started it has returned.
// A relayed handle refuses invokeTool (rule C1), so the hook is the child's own.
it.effect(
  "rule 27 a direct call from a hook at rest fences the child initialization hook and its marker on the chain",
  () => {
    const entered = gate()
    const release = gate()
    let childId = ""
    let attempts = 0
    let direct: Promise<unknown> | undefined
    let initWrite: string | undefined
    let toolWrite: string | undefined
    const initialize = defineHook({
      id: "initialize",
      hook: "after_thread_created",
      execute: async (state) => {
        if (++attempts === 1) throw new Error("first start failed")
        entered.release()
        await release.opened
        initWrite = await attempt(() => state.setValue("init_wrote", true))
      },
    })
    const ownHook = defineHook({
      id: "relay",
      hook: "before_create_message",
      execute: async (state, message) => {
        if (message.content === "relay now") {
          direct = state.invokeTool("mark", {}).catch(() => undefined)
          await entered.opened
        }
        return message
      },
    })
    const mark = defineTool({
      description: "record whether the body can write",
      execute: async (state) => {
        toolWrite = await attempt(() => state.setValue("tool_wrote", true))
        return { status: "success", result: "done" }
      },
    })
    const base = treeSetup({}, { tools: { mark }, hooks: [initialize, ownHook] })
    const layer = makeLayer({
      ...base.setup,
      agents: (base.setup.agents ?? []).map((agent) =>
        agent.name === "asker" ? defineAgent({ ...agent, hooks: ["initialize", "relay"] }) : agent,
      ),
    })
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      childId = yield* createChild(id, "asker")
      yield* settled(childId)
      expect(yield* row(childId)).toMatchObject({ initialized_at: null, start_failed_at: expect.any(Number) })
      const own = yield* stateAtRest(childId)
      try {
        yield* Effect.promise(() => own.injectMessage({ role: "assistant", content: "relay now" }))
      } finally {
        release.release()
      }
      expect(direct).toBeDefined()
      yield* Effect.promise(() => Promise.resolve(direct))
      const child = yield* stateAtRest(childId)
      const stored = yield* Effect.promise(() => child.getValue("init_wrote"))
      const initialized = (yield* row(childId))?.initialized_at != null
      expect({ initWrite, stored, initialized, toolWrite }).toEqual({
        initWrite: "HandleExpired",
        stored: null,
        initialized: false,
        toolWrite: undefined,
      })
    }).pipe(Effect.provide(layer))
  },
)
