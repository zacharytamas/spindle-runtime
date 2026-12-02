import { expect, it } from "@effect/vitest"
import { type AgentDefinition, defineAgent, definePrompt } from "@standardagents/spec"
import { Effect } from "effect"
import { z } from "zod"
import { createThread, stateAtRest } from "#runtime/execution/trigger.ts"
import { external } from "#runtime/store/model.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { childHandle, seedChild, treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"

// GPT-6.2 Astra's recheck of the narrowed build at abbe7ec. Each test fails at that commit.

// The tree setup with the asker agent's field supplied by an accessor, as a project's own module may define it.
const askerWith = (
  base: ReturnType<typeof treeSetup>,
  field: "sideA" | "env",
  get: (asker: AgentDefinition) => unknown,
) =>
  (base.setup.agents ?? []).map((agent) => {
    if (agent.name !== "asker") return agent
    const copy = defineAgent({ ...agent })
    Object.defineProperty(copy, field, { enumerable: true, get: () => get(agent) })
    return copy
  })

it.effect("regression 2 rule C18 a relayed env read returns the public default the child's own read returns", () => {
  const base = treeSetup()
  const agents = askerWith(base, "env", () => ({ RECHECK_CITY: "Detroit" }))
  const prompts = (base.setup.prompts ?? []).map((prompt) =>
    prompt.name === "asker"
      ? definePrompt({
          ...prompt,
          variables: [{ name: "RECHECK_CITY", type: "text", required: false, description: "City" }],
        })
      : prompt,
  )
  return Effect.gen(function* () {
    const root = yield* createThread("assistant")
    const child = yield* seedChild(root.id)
    const state = yield* stateAtRest(root.id)
    const own = yield* stateAtRest(child.id)
    const reads = yield* Effect.promise(async () => {
      const handle = await childHandle(state, child.id)
      return [await own.env("RECHECK_CITY"), await handle.env("RECHECK_CITY")]
    })
    expect(reads).toEqual(["Detroit", "Detroit"])
  }).pipe(Effect.provide(makeLayer({ ...base.setup, agents, prompts })))
})

it.effect("finding 3 rule C18 a getter-supplied side with a missing tool keeps its prompt's declared secrets", () => {
  const base = treeSetup()
  const agents = askerWith(base, "sideA", (asker) => asker.sideA)
  const prompts = (base.setup.prompts ?? []).map((prompt) =>
    prompt.name === "asker"
      ? definePrompt({
          ...prompt,
          tools: ["retired_tool"],
          variables: [{ name: "CITY", type: "secret", required: false, description: "City" }],
        })
      : prompt,
  )
  return Effect.gen(function* () {
    const root = yield* createThread("assistant")
    const child = yield* seedChild(root.id)
    yield* ThreadStore.use((store) => store.setEnv(child.id, "CITY", "example city", "text", external))
    const state = yield* stateAtRest(root.id)
    const handle = yield* Effect.promise(() => childHandle(state, child.id))
    expect(yield* Effect.promise(() => handle.envType("CITY"))).toBe("secret")
  }).pipe(Effect.provide(makeLayer({ ...base.setup, agents, prompts })))
})

it.effect("regression 3 rule C1 a schema loaded through a handle keeps its description in z.toJSONSchema", () => {
  const base = treeSetup()
  const registered = z.object({ topic: z.string().describe("A topic") }).describe("A research request")
  const prompts = (base.setup.prompts ?? []).map((prompt) =>
    prompt.name === "researcher" ? definePrompt({ ...prompt, requiredSchema: registered }) : prompt,
  )
  return Effect.gen(function* () {
    const root = yield* createThread("assistant")
    const child = yield* seedChild(root.id)
    const state = yield* stateAtRest(root.id)
    const loaded = yield* Effect.promise(async () =>
      (await childHandle(state, child.id)).loadPrompt<{ requiredSchema: z.ZodType }>("researcher"),
    )
    expect(z.toJSONSchema(loaded.requiredSchema)).toEqual(z.toJSONSchema(registered))
    expect(z.toJSONSchema(loaded.requiredSchema)).toMatchObject({ description: "A research request" })
  }).pipe(Effect.provide(makeLayer({ ...base.setup, prompts })))
})
