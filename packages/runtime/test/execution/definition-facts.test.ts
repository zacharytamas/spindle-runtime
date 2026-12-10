import { expect, it } from "@effect/vitest"
import { defineAgent, definePrompt } from "@standardagents/spec"
import { Effect } from "effect"
import { declarationsOf } from "#runtime/execution/definition-facts.ts"
import type { Definition, Kind } from "#runtime/registry/definition.ts"
import { Registry } from "#runtime/registry/Registry.ts"
import { registryLayer } from "#runtime/test/spindle-driver.ts"

const definition = (kind: Kind, name: string, value: unknown): Definition => ({
  kind,
  name,
  qualifiedName: name,
  package: undefined,
  file: `memory/${kind}s/${name}`,
  path: "",
  value,
})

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
  prompt: [{ type: "env", property: "TOKEN" }],
  variables: [{ name: "TOKEN", description: "Token", type: "secret", required: true }],
})

// A router whose tools getter counts its reads, so a test sees how often startup walks the entry list.
const router = (tools: readonly unknown[]) => {
  const reads = { count: 0 }
  const value = {
    name: "router",
    toolDescription: "Route",
    model: "scripted",
    prompt: "route",
    get tools() {
      reads.count += 1
      return tools
    },
  }
  return { reads, value }
}

const factsOf = (tools: readonly unknown[]) => {
  const { reads, value } = router(tools)
  const definitions = [
    definition("agent", "billing", billing),
    definition("prompt", "worker", worker),
    definition("prompt", "router", value),
  ]
  return Registry.use((registry) => Effect.succeed({ facts: registry.facts, reads })).pipe(
    Effect.provide(registryLayer(definitions)),
  )
}

const through = { agentId: "billing", handoffEntry: { prompt: "router", tool: "billing" } }
const alone = { agentId: "billing", handoffEntry: null }

it.effect("M4-12 the first object entry for a name declares its handoff identity and a duplicate adds nothing", () =>
  Effect.gen(function* () {
    const { facts } = yield* factsOf([
      { name: "billing", env: { TOKEN: "first-token" } },
      { name: "billing", env: { TOKEN: "second-token" } },
    ])
    const declared = declarationsOf(facts, through)
    expect(declared).not.toBe(declarationsOf(facts, alone))
    expect(declared.secrets.values.has("first-token")).toBe(true)
    expect(declared.secrets.values.has("second-token")).toBe(false)
  }),
)

it.effect("M4-12 a string entry shadows a later object entry for the same name", () =>
  Effect.gen(function* () {
    const { facts } = yield* factsOf(["billing", { name: "billing", env: { TOKEN: "shadowed-token" } }])
    expect(declarationsOf(facts, through)).toBe(declarationsOf(facts, alone))
  }),
)

it.effect("M4-12 an object entry without env declares no handoff identity", () =>
  Effect.gen(function* () {
    const { facts } = yield* factsOf([{ name: "billing" }])
    expect(declarationsOf(facts, through)).toBe(declarationsOf(facts, alone))
  }),
)

it.effect("M4-12 startup reads a prompt's entry list a fixed number of times however many entries it has", () =>
  Effect.gen(function* () {
    const entries = (count: number) =>
      Array.from({ length: count }, (_, index) => ({ name: "billing", env: { TOKEN: `token-${index}` } }))
    const one = yield* factsOf(entries(1))
    const many = yield* factsOf(entries(200))
    expect(many.reads.count).toBe(one.reads.count)
  }),
)
