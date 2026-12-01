import { expect, it } from "@effect/vitest"
import { defineAgent, defineHook, definePrompt, defineTool } from "@standardagents/spec"
import { Duration, Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { z } from "zod"
import { attempt, gate } from "#conformance/scenarios/harness.ts"
import { createThread, stateAtRest } from "#runtime/execution/trigger.ts"
import { createChild, settled, treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import { storedMessages } from "#runtime/test/store/contract-fixtures.ts"

it.effect("rule 43 a relayed write to the parent redacts a secret only the child knows", () =>
  Effect.gen(function* () {
    const secret = "child-only-secret-5520"
    const { id } = yield* createThread("assistant")
    const ref = yield* createChild(id, "asker")
    yield* settled(ref)
    const child = yield* stateAtRest(ref)
    yield* Effect.promise(async () => {
      await child.setEnv("CHILD_TOKEN", secret, { type: "secret" })
      const parent = await child.getParentThread()
      expect.assert(parent, "expected a handle on the parent")
      await parent.injectMessage({ role: "assistant", content: `injected ${secret}`, silent: true })
      await parent.queueMessage({ role: "user", content: `queued ${secret}` })
    })
    yield* settled(id)
    const contents = (yield* storedMessages(id)).messages.map((m) => m.content ?? "")
    expect(contents.filter((c) => c.includes(secret))).toEqual([])
    expect(contents).toEqual(expect.arrayContaining(["injected [redacted]", "queued [redacted]"]))
  }).pipe(Effect.provide(treeSetup().layer)),
)

it.effect("rule 19 each after_subagent_created hook's child handle expires when that hook returns", () => {
  const second = gate()
  const release = gate()
  let lateWrite: string | undefined
  let retained: Promise<void> | undefined
  const first = defineHook({
    id: "first_observer",
    hook: "after_subagent_created",
    execute: async (_state, child) => {
      retained = (async () => {
        await second.opened
        lateWrite = await attempt(() => child.setValue("late", true))
        release.release()
      })()
    },
  })
  const later = defineHook({
    id: "second_observer",
    hook: "after_subagent_created",
    execute: async () => {
      second.release()
      await release.opened
    },
  })
  const { layer } = treeSetup({}, { hooks: [first, later], agent: { hooks: ["first_observer", "second_observer"] } })
  return Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    const ref = yield* createChild(id, "asker")
    yield* Effect.promise(() => Promise.resolve(retained))
    yield* settled(ref)
    const child = yield* stateAtRest(ref)
    const stored = yield* Effect.promise(() => child.getValue("late"))
    expect({ lateWrite, stored }).toEqual({ lateWrite: "HandleExpired", stored: null })
  }).pipe(Effect.provide(layer))
})

it.effect("rule 27 a lifecycle call an at-rest hook starts commits only while that hook's own handle holds", () => {
  const entered = gate()
  const release = gate()
  let created: Promise<string> | undefined
  const starter = defineHook({
    id: "starter",
    hook: "before_create_message",
    execute: async (state, message) => {
      if (message.content === "spawn now") {
        created = state
          .invokeTool("subagent_create", { agent: "researcher", name: "late", arguments: { topic: "hold" } })
          .then(
            (result) => result.status,
            (error) => error?._tag ?? String(error),
          )
        await entered.opened
      }
      return message
    },
  })
  const topic = z.string().refine(async (value) => {
    if (value === "hold") {
      entered.release()
      await release.opened
    }
    return true
  })
  const base = treeSetup({}, { hooks: [starter], agent: { hooks: ["starter"] } })
  const layer = makeLayer({
    ...base.setup,
    prompts: (base.setup.prompts ?? []).map((prompt) =>
      prompt.name === "researcher" ? definePrompt({ ...prompt, requiredSchema: z.object({ topic }) }) : prompt,
    ),
  })
  return Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    const root = yield* stateAtRest(id)
    try {
      yield* Effect.promise(() => root.injectMessage({ role: "assistant", content: "spawn now" }))
    } finally {
      release.release()
    }
    const status = yield* Effect.promise(() => Promise.resolve(created))
    expect(status).not.toBe("success")
    const sql = yield* SqlClient
    expect(yield* sql`SELECT id FROM threads WHERE parent_id=${id}`).toEqual([])
  }).pipe(Effect.provide(layer))
})

it.effect("rule 43 a retained parent handle redacts a secret the child learns after taking it", () =>
  Effect.gen(function* () {
    const secret = "late-child-secret-8841"
    const { id } = yield* createThread("assistant")
    const ref = yield* createChild(id, "asker")
    yield* settled(ref)
    const child = yield* stateAtRest(ref)
    yield* Effect.promise(async () => {
      const parent = await child.getParentThread()
      expect.assert(parent, "expected a handle on the parent")
      await child.setEnv("LATE_TOKEN", secret, { type: "secret" })
      await parent.injectMessage({ role: "assistant", content: `injected ${secret}`, silent: true })
      await parent.queueMessage({ role: "user", content: `queued ${secret}` })
    })
    yield* settled(id)
    const contents = (yield* storedMessages(id)).messages.map((m) => m.content ?? "")
    expect(contents.filter((c) => c.includes(secret))).toEqual([])
  }).pipe(Effect.provide(treeSetup().layer)),
)

it.effect("sides-and-turns rule 6 a child's initialization shares state.context with the run that started it", () => {
  let attempts = 0
  let seen: unknown = "unread"
  const initialize = defineHook({
    id: "seed_context",
    hook: "after_thread_created",
    execute: async (state) => {
      attempts += 1
      if (attempts === 1) throw new Error("first start failed")
      state.context.seeded = "by init"
    },
  })
  const peek = defineTool({
    description: "Read the execution context",
    execute: async (state) => {
      seen = state.context.seeded
      return { status: "success", result: "read" }
    },
  })
  const base = treeSetup({}, { tools: { peek }, hooks: [initialize] })
  const layer = makeLayer({
    ...base.setup,
    agents: (base.setup.agents ?? []).map((agent) =>
      agent.name === "asker" ? defineAgent({ ...agent, hooks: ["seed_context"] }) : agent,
    ),
  })
  return Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    const ref = yield* createChild(id, "asker")
    yield* settled(ref)
    const child = yield* stateAtRest(ref)
    yield* Effect.promise(() => child.invokeTool("peek", {}))
    expect({ attempts, seen }).toEqual({ attempts: 2, seen: "by init" })
  }).pipe(Effect.provide(layer))
})

it.live("rule 13 validating a child's arguments is user code that the tool time limit bounds", () => {
  const stalls = z.string().refine(() => new Promise<boolean>(() => {}))
  const base = treeSetup()
  const layer = makeLayer(
    {
      ...base.setup,
      prompts: (base.setup.prompts ?? []).map((prompt) =>
        prompt.name === "researcher"
          ? definePrompt({ ...prompt, requiredSchema: z.object({ topic: stalls }) })
          : prompt,
      ),
    },
    { toolTimeout: () => Duration.millis(100) },
  )
  return Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    const root = yield* stateAtRest(id)
    const result = yield* Effect.promise(() =>
      root.invokeTool("subagent_create", { agent: "researcher", name: "slow", arguments: { topic: "x" } }),
    ).pipe(Effect.timeout("3 seconds"))
    expect(result.status).toBe("error")
    expect(result.error).toContain("timed out")
    const sql = yield* SqlClient
    expect(yield* sql`SELECT id FROM threads WHERE parent_id=${id}`).toEqual([])
  }).pipe(Effect.provide(layer))
})
