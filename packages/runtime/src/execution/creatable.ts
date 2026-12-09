import type { AgentDefinition, SubagentRelationship } from "@standardagents/spec"
import { Effect, Exit } from "effect"
import { validatedArguments } from "#runtime/execution/assemble.ts"
import { flagEnabled, lookupEnv, newSecrets } from "#runtime/execution/env.ts"
import {
  isDeclaredAgent,
  isLoaded,
  type Loaded,
  lookup,
  relationshipsOf,
  transferredNames,
} from "#runtime/execution/turn.ts"
import { Registry } from "#runtime/registry/service.ts"

type Agent = Loaded<AgentDefinition, "agent">

// Agents section 1: a side's backing, or undefined for a side that names none, which validation reports.
export const backingOf = (side: AgentDefinition["sideA"]) =>
  side.human === true
    ? "human"
    : typeof side.prompt === "string"
      ? "prompt"
      : typeof side.handler === "string"
        ? "handler"
        : undefined

// An immediate child and the root alike are created with {} as their arguments.
const acceptsEmpty = Effect.fnUntraced(function* (agent: Agent) {
  const name = agent.value.sideA.prompt
  const prompt = typeof name === "string" ? yield* lookup("prompt", name, agent) : undefined
  return prompt === undefined || Exit.isSuccess(yield* Effect.exit(validatedArguments(prompt, {})))
})

type Scope = Parameters<typeof lookupEnv>[0]

// A value the scope's definitions or the instance give a name, without the thread's rows.
const declaredIn = (scope: Scope, name: string) =>
  Effect.map(
    Effect.orElseSucceed(lookupEnv(scope, name, newSecrets()), () => undefined),
    (found) => found !== undefined,
  )

// Rules 61 to 63 and section 16 item 5: whether every immediate descendant an agent's create spawns can be created.
// rows names the env rows the thread holds: a child's are its transfers, and a root's come from its create's env, so
// any name may be one (undefined). A transfer below the root needs a row or a value its parent's scope declares.
const immediateCreatable = (
  agent: Agent,
  rows: ReadonlySet<string> | undefined,
  ancestors: ReadonlyArray<string>,
): Effect.Effect<boolean, never, Registry> =>
  Effect.gen(function* () {
    for (const config of [agent.value.sideA, agent.value.sideB]) {
      const prompt = typeof config.prompt === "string" ? yield* lookup("prompt", config.prompt, agent) : undefined
      const scope = { agent: agent.value.env, toolEntry: undefined, prompt: prompt?.value.env }
      for (const { declared } of relationshipsOf(config))
        if (!(yield* childCreatable(agent, declared, { scope, rows, ancestors }))) return false
    }
    return true
  })

// One relationship of a parent: true when it spawns nothing, or a child whose own tree can be created.
// shortcut: an optional flag reads only its definition and instance values, so a row that turns one off is not seen;
// read rows' values too if a project needs a flag-guarded relationship to rescue its creatability.
const childCreatable = Effect.fnUntraced(function* (
  parent: Agent,
  relationship: SubagentRelationship,
  at: {
    readonly scope: Scope
    readonly rows: ReadonlySet<string> | undefined
    readonly ancestors: ReadonlyArray<string>
  },
) {
  if (!relationship.immediate) return true
  const flag = relationship.optional
  if (typeof flag === "string" && !(yield* flagEnabled(at.scope, flag, newSecrets()))) return true
  const child = yield* lookup("agent", relationship.agent, parent)
  if (child === undefined || at.ancestors.includes(child.qualifiedName) || !(yield* acceptsEmpty(child))) return false
  const names = transferredNames(relationship)
  for (const name of names)
    if (at.rows !== undefined && !at.rows.has(name) && !(yield* declaredIn(at.scope, name))) return false
  return yield* immediateCreatable(child, new Set(names), [...at.ancestors, child.qualifiedName])
})

// Rule 15 (Client API section 5 item 6): a local agent or a packed package's entry agent, with both sides backed, whose
// side A accepts {} and whose immediate tree some create can spawn.
const creatableRoot = Effect.fnUntraced(function* (agent: Agent) {
  if (backingOf(agent.value.sideA) === undefined || backingOf(agent.value.sideB) === undefined) return false
  if (agent.package !== undefined && !agent.package.entryAgents.includes(agent.name)) return false
  return (yield* acceptsEmpty(agent)) && (yield* immediateCreatable(agent, undefined, [agent.qualifiedName]))
})

// Rule 15: the creatable set. The first definition of a name decides it, even a refused one.
export const creatableFacts = Effect.fnUntraced(function* () {
  const creatable = new Map<string, Agent>()
  const seen = new Set<string>()
  for (const agent of (yield* Registry).definitions) {
    if (!isDeclaredAgent(agent) || seen.has(agent.qualifiedName)) continue
    seen.add(agent.qualifiedName)
    if (isLoaded(agent, "agent") && (yield* creatableRoot(agent))) creatable.set(agent.qualifiedName, agent)
  }
  return creatable
})
