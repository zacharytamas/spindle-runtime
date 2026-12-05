import type { AgentDefinition, EnvValueType, SubagentRelationship } from "@standardagents/spec"
import { Data, Effect, type Exit, Predicate } from "effect"
import {
  type EnvScope,
  instanceEnv,
  learnRow,
  loadThreadSecrets,
  lookupEnv,
  type Secrets,
  variablesOf,
} from "#runtime/execution/env.ts"
import {
  isAgentTool,
  isFunctionTool,
  isLifecycleName,
  type Loaded,
  lookup,
  lookupCallable,
  SetupError,
} from "#runtime/execution/turn.ts"
import type { Definition } from "#runtime/registry/definition.ts"
import { Registry } from "#runtime/registry/Registry.ts"
import type { ThreadEnv, WriteOrigin } from "#runtime/store/model.ts"
import { type Inheritance, ThreadStore } from "#runtime/store/ThreadStore.ts"

// Design note sections 10 and 13: what a parent's values become in its children. Rule 47 keeps a transferred value
// from every model, rule 48 propagates a setEnv down the live tree, and rule 46 transfers at create.

// Decision D7: one agent's graph declares these names scoped, or does not resolve for this reason.
type Declarations = { readonly scoped: ReadonlySet<string> } | { readonly problem: string }

const namesOf = (entries: unknown) =>
  (Array.isArray(entries) ? entries : []).flatMap((entry: unknown) => {
    const name = Predicate.isObject(entry) ? entry.name : entry
    return typeof name === "string" ? [name] : []
  })

// The definitions one prompt or function tool names. An agent named in tools or uses is a handoff, which is a separate
// boundary, and a lifecycle name declares nothing.
const edgesOf = Effect.fnUntraced(function* (definition: Definition) {
  const value: Record<string, unknown> = Predicate.isObject(definition.value) ? definition.value : {}
  const included = Array.isArray(value.prompt)
    ? value.prompt.flatMap((part: unknown) =>
        Predicate.isObject(part) && part.type === "include" && typeof part.prompt === "string" ? [part.prompt] : [],
      )
    : []
  const edges: Array<Definition> = []
  for (const name of included) {
    const found = yield* lookup("prompt", name, definition)
    if (found === undefined) return `${definition.qualifiedName} includes ${name}, which is not defined`
    edges.push(found)
  }
  const named = isFunctionTool(definition) ? namesOf(definition.value.uses) : namesOf(value.tools)
  for (const name of named) {
    if (isLifecycleName(name)) continue
    const found = yield* lookupCallable(name, definition)
    if (found === undefined) return `${definition.qualifiedName} names ${name}, which is not defined`
    if (!isAgentTool(found)) edges.push(found)
  }
  return edges
})

const declarationsOf = Effect.fnUntraced(function* (agent: Loaded<AgentDefinition>) {
  const pending: Array<Definition> = []
  for (const side of [agent.value.sideA, agent.value.sideB]) {
    if (!Predicate.isObject(side) || typeof side.prompt !== "string") continue
    const prompt = yield* lookup("prompt", side.prompt, agent)
    if (prompt === undefined)
      return { problem: `${agent.qualifiedName} names prompt ${side.prompt}, which is not defined` }
    pending.push(prompt)
  }
  const scoped = new Set<string>()
  const visited = new Set<Definition>()
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    if (visited.has(next)) continue
    visited.add(next)
    for (const variable of variablesOf((next.value as { variables?: unknown }).variables))
      if (variable.scoped === true) scoped.add(variable.name)
    const edges = yield* edgesOf(next)
    if (typeof edges === "string") return { problem: `Agent ${agent.qualifiedName}: ${edges}` }
    pending.push(...edges)
  }
  return { scoped }
})

// Decision D7: built once per loaded registry, outside the write lock, so a reopened tree uses its current definitions.
const indexes = new WeakMap<object, ReadonlyMap<string, Declarations>>()
const declarationIndex = Effect.fnUntraced(function* () {
  const registry = yield* Registry
  const cached = indexes.get(registry)
  if (cached) return cached
  const index = new Map<string, Declarations>()
  for (const definition of registry.definitions)
    if (isAgentTool(definition)) index.set(definition.qualifiedName, yield* declarationsOf(definition))
  indexes.set(registry, index)
  return index
})

const inheritance = (index: ReadonlyMap<string, Declarations>, name: string): Inheritance => ({
  declarers: [...index].flatMap(([agentId, found]) => ("scoped" in found && found.scoped.has(name) ? [agentId] : [])),
  problem: (agentId) => {
    const found = index.get(agentId)
    if (found === undefined)
      return `A descendant's agent ${agentId} is not defined, so Spindle cannot tell whether it keeps its own ${name}`
    return "problem" in found ? `${found.problem}, so Spindle cannot tell whether it keeps its own ${name}` : undefined
  },
})

// Rule 48: thread-state's setEnv, written to the thread and to each live descendant that inherits it in one transaction.
export const setEnvInherited = Effect.fnUntraced(function* (
  threadId: string,
  name: string,
  value: string,
  type: EnvValueType | undefined,
  origin: WriteOrigin,
) {
  const walk = inheritance(yield* declarationIndex(), name)
  return yield* (yield* ThreadStore).setEnv(threadId, name, value, type, origin, walk)
})

// Rule 47 and decision D6: interpolation refuses a transferred name at any length, before any argument of the same name
// is used. A fresh read also catches a mark that another connection wrote after the execution learned its rows.
export const refuseTransferred = Effect.fnUntraced(function* (
  prompt: string,
  name: string,
  secrets: Secrets,
  used?: Set<string>,
) {
  used?.add(name)
  if (!secrets.transferred.has(name)) {
    const row = yield* secrets.threadEnv(name)
    if (row === undefined || !row.transfer) return
    learnRow(secrets, row)
  }
  return yield* new SetupError({
    message: `Prompt ${prompt} interpolates variable ${name}, which a parent thread transferred. A transferred value never reaches a model.`,
  })
})

// Review finding 1 and Copilot T1: refresh stored rows before the final request check, and refuse dispatch if any
// variable interpolated during renderSystemPrompt gained a transfer mark during a request hook.
export const refreshTransferred = Effect.fnUntraced(function* (
  threadId: string,
  prompt: string,
  used: ReadonlySet<string>,
  secrets: Secrets,
) {
  yield* loadThreadSecrets(threadId, secrets)
  for (const name of used) if (secrets.transferred.has(name)) yield* refuseTransferred(prompt, name, secrets)
})

// Rule 46 and section 16 item 5: a transfer whose names do not resolve on the parent creates nothing, and names every
// missing name at once. No bootstrap request id goes with it until M4.
export class SubagentEnvRequired extends Data.TaggedError("SubagentEnvRequired")<{
  readonly relationship: string
  readonly missing: ReadonlyArray<string>
}> {
  override get message() {
    const verb = this.missing.length === 1 ? "has" : "have"
    return `Relationship ${this.relationship} transfers ${this.missing.join(", ")}, which ${verb} no value on the parent thread`
  }
}

export type Transfer = Omit<ThreadEnv, "transfer">

// R1: the relationship's scopedEnv, then the immediate object form's, in declaration order without repeats.
const transferredNames = (declared: SubagentRelationship) => {
  const immediate = Predicate.isObject(declared.immediate) ? declared.immediate.scopedEnv : undefined
  return [...new Set([...(declared.scopedEnv ?? []), ...(immediate ?? [])])]
}

// R1: each name resolved on the parent with its display type, in one lookup, from the thread's rows down to the
// instance environment, and the names that resolve to nothing.
const lookupTransfers = Effect.fnUntraced(function* (
  declared: SubagentRelationship,
  scope: EnvScope,
  secrets: Secrets,
  instance?: typeof instanceEnv,
) {
  const transfers: Array<Transfer> = []
  const missing: Array<string> = []
  for (const name of transferredNames(declared)) {
    const found = yield* lookupEnv(scope, name, secrets, undefined, instance)
    if (found === undefined) missing.push(name)
    else transfers.push({ name, value: found.value, type: found.type })
  }
  return { transfers, missing }
})

export const resolveTransfers = Effect.fnUntraced(function* (
  relationship: string,
  declared: SubagentRelationship,
  scope: EnvScope,
  secrets: Secrets,
  instance?: typeof instanceEnv,
) {
  const { transfers, missing } = yield* lookupTransfers(declared, scope, secrets, instance)
  if (missing.length > 0) return yield* new SubagentEnvRequired({ relationship, missing })
  return transfers
})

// Fix round 2, recheck finding 5: the instance environment of a relationship's transfers, read where waiting is allowed,
// so a transaction that resolves them again reads these and never waits for configuration.
export const readInstances = Effect.fnUntraced(function* (declared: SubagentRelationship) {
  const read = new Map<string, Exit.Exit<string | undefined, SetupError>>()
  for (const name of transferredNames(declared)) read.set(name, yield* Effect.exit(instanceEnv(name)))
  return (name: string) => read.get(name) ?? instanceEnv(name)
})
