import type { AgentDefinition, SubagentRelationship } from "@standardagents/spec"
import { Effect, Exit } from "effect"
import { validatedArguments } from "#runtime/execution/arguments.ts"
import { flagEnabled, lookupEnv, newSecrets } from "#runtime/execution/env.ts"
import type { Secrets } from "#runtime/execution/env.ts"
import { isDeclaredAgent, isLoaded, lookup, relationshipsOf, transferredNames } from "#runtime/execution/turn.ts"
import type { Loaded } from "#runtime/execution/turn.ts"
import { Registry } from "#runtime/registry/service.ts"

type Agent = Loaded<AgentDefinition, "agent">

// Agents section 1: a side's backing, or undefined for a side that names none, which validation reports.
export const backingOf = (side: AgentDefinition["sideA"]) => {
  if (side.human === true) {
    return "human"
  }
  if (typeof side.prompt === "string") {
    return "prompt"
  }
  if (typeof side.handler === "string") {
    return "handler"
  }
  return undefined
}

// An immediate child and the root alike are created with {} as their arguments. Memoized per startup walk so each
// agent's sideA schema runs at most once.
const acceptsEmpty = Effect.fnUntraced(function* (agent: Agent, cache: Map<string, boolean>) {
  const cached = cache.get(agent.qualifiedName)
  if (cached !== undefined) {
    return cached
  }
  const name = agent.value.sideA.prompt
  const prompt = typeof name === "string" ? yield* lookup("prompt", name, agent) : undefined
  const ok = prompt === undefined || Exit.isSuccess(yield* Effect.exit(validatedArguments(prompt, {})))
  cache.set(agent.qualifiedName, ok)
  return ok
})

type Scope = Parameters<typeof lookupEnv>[0]

// The env rows a thread of the walk holds: a child's are its transfers, each a value its parent's scope resolved, or null
// for one the root's create can choose. A root's come from its create's env, so every name is the create's (undefined).
type Rows = ReadonlyMap<string, string | null> | undefined

const chosen = (rows: Rows, name: string) => rows === undefined || rows.get(name) === null

// Looks up a name as the spawn would, rows first, then the scope's definitions and the instance.
const knownRows = (rows: Rows): Secrets => ({
  ...newSecrets(),
  threadEnv: (name) => {
    const value = rows?.get(name)
    return Effect.succeed(
      typeof value === "string" ? { name, value, type: "secret", transfer: true, origin: "" } : undefined,
    )
  },
})

// Rules 61 to 63 and section 16 item 5: whether every immediate descendant an agent's create spawns can be created.
const immediateCreatable = (
  agent: Agent,
  rows: Rows,
  ancestors: readonly string[],
  cache: Map<string, boolean>,
): Effect.Effect<boolean, never, Registry> =>
  Effect.gen(function* () {
    for (const config of [agent.value.sideA, agent.value.sideB]) {
      const prompt = typeof config.prompt === "string" ? yield* lookup("prompt", config.prompt, agent) : undefined
      const scope = { agent: agent.value.env, toolEntry: undefined, prompt: prompt?.value.env }
      for (const { declared } of relationshipsOf(config)) {
        if (!(yield* childCreatable(agent, declared, { scope, rows, ancestors, cache }))) {
          return false
        }
      }
    }
    return true
  })

// One relationship of a parent: true when it spawns nothing, or a child whose own tree can be created. A flag the root's
// create can choose can be off, so its branch never blocks. A known flag reads as the spawn reads it.
const childCreatable = Effect.fnUntraced(function* (
  parent: Agent,
  relationship: SubagentRelationship,
  at: {
    readonly scope: Scope
    readonly rows: Rows
    readonly ancestors: readonly string[]
    readonly cache: Map<string, boolean>
  },
) {
  if (!relationship.immediate) {
    return true
  }
  const env = knownRows(at.rows)
  const flag = relationship.optional
  if (typeof flag === "string" && (chosen(at.rows, flag) || !(yield* flagEnabled(at.scope, flag, env)))) {
    return true
  }
  const child = yield* lookup("agent", relationship.agent, parent)
  if (child === undefined || at.ancestors.includes(child.qualifiedName) || !(yield* acceptsEmpty(child, at.cache))) {
    return false
  }
  const rows = new Map<string, string | null>()
  for (const name of transferredNames(relationship)) {
    if (chosen(at.rows, name)) {
      rows.set(name, null)
      continue
    }
    const found = yield* Effect.orElseSucceed(lookupEnv(at.scope, name, env), () => undefined)
    if (found === undefined) {
      return false
    }
    rows.set(name, found.value)
  }
  return yield* immediateCreatable(child, rows, [...at.ancestors, child.qualifiedName], at.cache)
})

// Rule 15 (Client API section 5 item 6): a local agent or a packed package's entry agent, with both sides backed, whose
// side A accepts {} and whose immediate tree some create can spawn.
const creatableRoot = Effect.fnUntraced(function* (agent: Agent, cache: Map<string, boolean>) {
  if (backingOf(agent.value.sideA) === undefined || backingOf(agent.value.sideB) === undefined) {
    return false
  }
  if (agent.package !== undefined && !agent.package.entryAgents.includes(agent.name)) {
    return false
  }
  return (
    (yield* acceptsEmpty(agent, cache)) && (yield* immediateCreatable(agent, undefined, [agent.qualifiedName], cache))
  )
})

// Rule 15: the creatable set. The first definition of a name decides it, even a refused one.
export const creatableFacts = Effect.fnUntraced(function* () {
  const creatable = new Map<string, Agent>()
  const seen = new Set<string>()
  const cache = new Map<string, boolean>()
  for (const agent of (yield* Registry).definitions) {
    // A definition that failed to load still claims its name, so a later duplicate stays hidden.
    if (agent.kind !== "agent" || seen.has(agent.qualifiedName)) {
      continue
    }
    seen.add(agent.qualifiedName)
    if (isDeclaredAgent(agent) && isLoaded(agent, "agent") && (yield* creatableRoot(agent, cache))) {
      creatable.set(agent.qualifiedName, agent)
    }
  }
  return creatable
})
