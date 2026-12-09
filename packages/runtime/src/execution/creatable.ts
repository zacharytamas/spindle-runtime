import type { AgentDefinition } from "@standardagents/spec"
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

// Rules 61 to 63 and section 16 item 5: whether every immediate descendant an agent's create spawns can be created.
// rows names the env rows the thread holds: a child's are its transfers, and a root's come from its create's env, so
// any name may be one (undefined). A transfer below the root needs a row or a value its parent's scope declares.
// shortcut: an optional flag reads only its definition and instance values, so a row that turns one off is not seen;
// read rows' values too if a project needs a flag-guarded relationship to rescue its creatability.
const immediateCreatable = (
  agent: Agent,
  rows: ReadonlySet<string> | undefined,
  ancestors: ReadonlyArray<string>,
): Effect.Effect<boolean, never, Registry> =>
  Effect.gen(function* () {
    const none = newSecrets()
    const declared = (scope: Parameters<typeof lookupEnv>[0], name: string) =>
      Effect.map(
        Effect.orElseSucceed(lookupEnv(scope, name, none), () => undefined),
        (found) => found !== undefined,
      )
    for (const config of [agent.value.sideA, agent.value.sideB]) {
      const prompt = typeof config.prompt === "string" ? yield* lookup("prompt", config.prompt, agent) : undefined
      const scope = { agent: agent.value.env, toolEntry: undefined, prompt: prompt?.value.env }
      for (const { declared: relationship } of relationshipsOf(config)) {
        if (!relationship.immediate) continue
        const flag = relationship.optional
        if (typeof flag === "string" && !(yield* flagEnabled(scope, flag, none))) continue
        const child = yield* lookup("agent", relationship.agent, agent)
        if (child === undefined || ancestors.includes(child.qualifiedName) || !(yield* acceptsEmpty(child)))
          return false
        const names = transferredNames(relationship)
        for (const name of names)
          if (rows !== undefined && !rows.has(name) && !(yield* declared(scope, name))) return false
        if (!(yield* immediateCreatable(child, new Set(names), [...ancestors, child.qualifiedName]))) return false
      }
    }
    return true
  })

// Rule 15 (Client API section 5 item 6): every local agent and each packed package's entry agents whose side A accepts
// {} and whose immediate tree some create can spawn. The first definition of a name decides it, even a refused one.
export const creatableFacts = Effect.fnUntraced(function* () {
  const creatable = new Map<string, Agent>()
  const seen = new Set<string>()
  for (const agent of (yield* Registry).definitions) {
    if (!isDeclaredAgent(agent) || seen.has(agent.qualifiedName)) continue
    seen.add(agent.qualifiedName)
    if (!isLoaded(agent, "agent")) continue
    if (backingOf(agent.value.sideA) === undefined || backingOf(agent.value.sideB) === undefined) continue
    if (agent.package !== undefined && !agent.package.entryAgents.includes(agent.name)) continue
    if (!(yield* acceptsEmpty(agent))) continue
    const spawnable = immediateCreatable(agent, undefined, [agent.qualifiedName])
    if (yield* Effect.orElseSucceed(spawnable, () => false)) creatable.set(agent.qualifiedName, agent)
  }
  return creatable
})
