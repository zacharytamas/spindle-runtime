import { expect, it } from "@effect/vitest"
import { defineHook, definePrompt, defineTool } from "@standardagents/spec"
import { Duration, Effect, Layer } from "effect"
import { TestClock } from "effect/testing"
import { z } from "zod"
import { attempt, gate, ok } from "#conformance/scenarios/harness.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { firstChild, reached, withAgentHooks } from "#runtime/test/execution/relayed-code-fixtures.ts"
import { family } from "#runtime/test/execution/relayed-write-fixtures.ts"
import { row, treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import { inMemory } from "#runtime/test/store/contract-fixtures.ts"

for (const boundary of ["message hook", "argument schema"] as const) {
  it.effect(`C26: the relayed ${boundary} times out at the caller deadline`, () => {
    const entered = gate()
    const release = gate()
    let executions = 0
    let receipt: Promise<string> | undefined
    const hold = async () => {
      entered.release()
      await release.opened
    }
    const hook = defineHook({
      id: "hold",
      hook: "before_create_message",
      execute: async (_, m) => {
        await hold()
        return m
      },
    })
    const validate = defineTool({
      description: "Validate before entering",
      args: z.object({ note: z.string() }).refine(async () => {
        await hold()
        return true
      }),
      execute: async () => {
        executions++
        return ok("ran")
      },
    })
    const relay = defineTool({
      description: "Cross under a shorter limit",
      execute: async (s) => {
        const child = await firstChild(s)
        const call =
          boundary === "message hook"
            ? child.injectMessage({ role: "user", content: "late" })
            : child.invokeTool("validate", { note: "late" })
        receipt = call.then(
          (v) => ("id" in v ? "inserted" : (v.error ?? v.status)),
          (error) => String(error?.message ?? error),
        )
        return ok(await receipt)
      },
    })
    const { setup } = treeSetup({}, { tools: { relay, validate }, hooks: [hook] })
    return Effect.gen(function* () {
      const { root, own } = yield* family
      const outer = root.invokeTool("relay", {})
      try {
        yield* Effect.promise(() => reached(entered, outer, boundary))
        yield* TestClock.adjust("99 millis")
        expect.assert(receipt)
        const pending = receipt
        const state = () => Promise.race([pending, Promise.resolve("pending")])
        expect(yield* Effect.promise(state)).toBe("pending")
        yield* TestClock.adjust("2 millis")
        expect(yield* Effect.promise(state)).toMatch(/timed out|deadline|expired/iu)
      } finally {
        release.release()
      }
      yield* Effect.promise(() => outer)
      expect(executions).toBe(0)
      expect((yield* Effect.promise(() => own.getMessages())).messages.map((m) => m.content)).not.toContain("late")
      const onTime = yield* Effect.promise(() => root.invokeTool("relay", {}))
      expect(onTime).toStrictEqual(ok(boundary === "message hook" ? "inserted" : "success"))
      expect(executions).toBe(boundary === "argument schema" ? 1 : 0)
    }).pipe(
      Effect.provide(
        makeLayer(withAgentHooks(setup, { asker: ["hold"] }), {
          toolTimeout: (n) => (n === "relay" ? Duration.millis(100) : Duration.seconds(30)),
        }),
      ),
    )
  })
}

// Fix round 1, S8: from the end of initialization, the caller's absolute deadline covers the tool's preparation. A
// required-variable read that is still suspended at the deadline ends the claim, which has no user callback yet.
it.effect("C26: the required-variable read ends the claim at the caller deadline", () => {
  const entered = gate()
  const finish = gate()
  let childId = ""
  let executions = 0
  let receipt: string | undefined
  const reader = defineTool({
    description: "Use a required setting",
    variables: [{ name: "REQUIRED_LABEL", type: "text", description: "fixture", required: true }],
    execute: async () => {
      executions++
      return ok("read")
    },
  })
  const relay = defineTool({
    description: "Cross under a shorter limit",
    execute: async (s) => {
      // The caller's own limit ends its link at the same deadline, so the call may reject with HandleExpired (rule C37).
      const outcome = await (await firstChild(s)).invokeTool("reader", {}).then(
        (result) => result.error ?? result.status,
        (error) => String(error?._tag ?? error),
      )
      receipt = outcome
      return ok(outcome)
    },
  })
  // The store read of the required variable waits at a point the test controls.
  const stores = Layer.effect(
    ThreadStore,
    Effect.gen(function* () {
      const store = yield* ThreadStore
      return {
        ...store,
        getEnv: (...args: Parameters<typeof store.getEnv>) =>
          args[0] !== childId || args[1] !== "REQUIRED_LABEL" || args[2]?.kind !== "flow"
            ? store.getEnv(...args)
            : Effect.andThen(
                Effect.promise(async () => {
                  entered.release()
                  await finish.opened
                }),
                store.getEnv(...args),
              ),
      }
    }),
  ).pipe(Layer.provideMerge(inMemory))
  const { setup } = treeSetup({}, { tools: { relay, reader } })
  const project = { ...setup, prompts: (setup.prompts ?? []).map((p) => definePrompt({ ...p, tools: [] })) }
  return Effect.gen(function* () {
    const { ref, root, own } = yield* family
    childId = ref
    yield* Effect.promise(() => own.setEnv("REQUIRED_LABEL", "present", { type: "text" }))
    const outer = root.invokeTool("relay", {})
    try {
      yield* Effect.promise(() => reached(entered, outer, "required variable"))
      expect((yield* row(ref))?.initialized_at).toStrictEqual(expect.any(Number))
      yield* TestClock.adjust("99 millis")
      expect((yield* row(ref))?.run_state).toBe("running")
      yield* TestClock.adjust("2 millis")
      expect(yield* row(ref)).toMatchObject({ run_state: "idle", run_reason: "direct_tool", flow_id: null })
      // The receipt settles on the caller's promise chain, which runs after the settlement commits.
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 0)))
      expect(receipt).toMatch(/timed out|deadline|expired/iu)
    } finally {
      finish.release()
    }
    yield* Effect.promise(() => outer)
    expect(executions).toBe(0)
  }).pipe(
    Effect.provide(
      makeLayer(project, { stores, toolTimeout: (n) => (n === "relay" ? Duration.millis(100) : undefined) }),
    ),
  )
})

// Fix round 2, T7: the inherited deadline covers all of preparation, from the end of initialization to tool entry. The
// target has already initialized, and its direct run's flow-scoped env read is suspended past the caller's deadline.
// The claim is released then, so an independent caller runs the tool, and the first call never does.
it.effect("C26: the direct run's setup releases the claim at the caller deadline", () => {
  const entered = gate()
  const finish = gate()
  let executions = 0
  let target = ""
  const work = defineTool({
    description: "Answer",
    execute: async () => {
      executions++
      return ok("received")
    },
  })
  const relay = defineTool({
    description: "Ask child",
    execute: async (s) => (await firstChild(s)).invokeTool("work", {}),
  })
  const stores = Layer.effect(
    ThreadStore,
    Effect.gen(function* () {
      const store = yield* ThreadStore
      return {
        ...store,
        listEnv: (...args: Parameters<typeof store.listEnv>) =>
          args[0] !== target || args[1]?.kind !== "flow"
            ? store.listEnv(...args)
            : Effect.andThen(
                Effect.promise(async () => {
                  entered.release()
                  await finish.opened
                }),
                store.listEnv(...args),
              ),
      }
    }),
  ).pipe(Layer.provideMerge(inMemory))
  return Effect.gen(function* () {
    const { ref, root, own } = yield* family
    expect(yield* Effect.promise(() => own.invokeTool("work", {}))).toStrictEqual(ok("received"))
    expect((yield* row(ref))?.initialized_at).toStrictEqual(expect.any(Number))
    target = ref
    const pending = root.invokeTool("relay", {})
    try {
      yield* Effect.promise(() => reached(entered, pending, "direct run setup"))
      yield* TestClock.adjust("101 millis")
      const state = (yield* row(ref))?.run_state
      target = ""
      const retry = yield* Effect.promise(() => attempt(() => own.invokeTool("work", {})))
      expect({ state, retry, executions }).toStrictEqual({ state: "idle", retry: "done", executions: 2 })
    } finally {
      finish.release()
      yield* Effect.promise(() => pending)
    }
  }).pipe(
    Effect.provide(
      makeLayer(treeSetup({}, { tools: { work, relay } }).setup, {
        stores,
        toolTimeout: (name) => (name === "relay" ? Duration.millis(100) : undefined),
      }),
    ),
  )
})
