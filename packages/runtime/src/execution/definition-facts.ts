import type { AgentDefinition } from "@standardagents/spec"
import { Effect, Exit, Predicate } from "effect"
import { validatedArguments } from "#runtime/execution/assemble.ts"
import { takeSnapshot } from "#runtime/execution/config-snapshot.ts"
import { type EnvRecord, type Learned, newSecrets, recording, type Secrets } from "#runtime/execution/env.ts"
import { declaredSides, handoffEntryEnv, learnSideSecrets } from "#runtime/execution/prepare-sides.ts"
import { type Contribution, registryContributions } from "#runtime/execution/registry-secrets.ts"
import {
  type DeclaredAgent,
  type DeclaredPrompt,
  type DeclaredTurn,
  isDeclaredAgent,
  isDeclaredPrompt,
  isLoaded,
  type Loaded,
  lookup,
  lookupCallable,
  resolveAssignedRaw,
} from "#runtime/execution/turn.ts"
import { Registry } from "#runtime/registry/service.ts"
import type { Identity } from "#runtime/store/database.ts"

// Design note rule 28: what an identity declares, read as loaded, preparing no side (rule C4): the names its sides declare
// secret or text, the values its definitions and the configuration hold as secret, each with the name an exemption skips
// it by, the sides that declared them, and the agent's env, which an env read through a handle resolves in (rule C18).
export interface Declarations {
  readonly secrets: Pick<Secrets, "names" | "agentText" | "declaredText" | "values">
  readonly learned: ReadonlyArray<Learned>
  readonly sides: ReadonlyArray<DeclaredTurn>
  readonly env: EnvRecord
}

export interface Facts {
  readonly identities: ReadonlyMap<string, Declarations>
  readonly learning: ReadonlyArray<Contribution>
  // A stored name may be any spelling the registry assigns to its definition, such as `/assistant` for `assistant`.
  readonly assigned: (kind: "agent" | "prompt", name: string) => string
  // Client API design note rule 15 (B9): the creatable set, by the id a create names. Startup validated {} once as each
  // agent's side A arguments, and that result decides acceptance alone. A root stores the {} its caller gave.
  readonly creatable: ReadonlyMap<string, Loaded<AgentDefinition, "agent">>
}

const keyOf = ({ agentId, handoffEntry }: Identity) =>
  JSON.stringify([agentId, handoffEntry?.prompt ?? null, handoffEntry?.tool ?? null])

const nothing = (): Declarations => ({
  secrets: { names: new Set(), agentText: new Set(), declaredText: new Set(), values: new Set() },
  learned: [],
  sides: [],
  env: undefined,
})

// Rule 28: an identity outside the registry declares nothing, and an entry that no longer targets its agent scopes
// nothing, as when each was derived on demand.
export const declarationsOf = (facts: Facts, { agentId, handoffEntry }: Identity) => {
  const agent = facts.assigned("agent", agentId)
  const entry = handoffEntry && { ...handoffEntry, prompt: facts.assigned("prompt", handoffEntry.prompt) }
  return (
    facts.identities.get(keyOf({ agentId: agent, handoffEntry: entry })) ??
    facts.identities.get(keyOf({ agentId: agent, handoffEntry: null })) ??
    nothing()
  )
}

// A definition that throws while it is read declares what was read before. The validator reports the throw.
const declare = Effect.fnUntraced(function* (agent: Loaded<DeclaredAgent, "agent">, entryEnv: EnvRecord) {
  const learned: Array<Learned> = []
  const secrets = newSecrets(recording(learned))
  const sides = yield* Effect.catchCause(declaredSides(agent, entryEnv), () => Effect.succeed([]))
  yield* Effect.ignoreCause(learnSideSecrets(sides, secrets, agent, entryEnv))
  const env = yield* Effect.catchCause(
    Effect.sync(() => agent.value.env),
    () => Effect.undefined,
  )
  return { secrets, learned, sides, env } satisfies Declarations
})

// Rule 28: an agent with each handoff entry of a prompt that targets it, under the identity a handoff through it stores.
const entryFacts = Effect.fnUntraced(function* (
  prompt: Loaded<DeclaredPrompt, "prompt">,
  facts: Map<string, Declarations>,
) {
  for (const entry of Array.isArray(prompt.value.tools) ? prompt.value.tools : []) {
    if (!Predicate.isObject(entry) || typeof entry.name !== "string") continue
    const agent = yield* lookupCallable(entry.name, prompt)
    if (agent === undefined || !isDeclaredAgent(agent)) continue
    const identity = { agentId: agent.qualifiedName, handoffEntry: { prompt: prompt.qualifiedName, tool: entry.name } }
    const thread = { id: agent.qualifiedName, ...identity }
    const env = yield* Effect.orElseSucceed(handoffEntryEnv(thread, agent.qualifiedName), () => undefined)
    if (env !== undefined && !facts.has(keyOf(identity))) facts.set(keyOf(identity), yield* declare(agent, env))
  }
})

// Rule 28: each agent alone, and with each handoff entry that targets it.
const identityFacts = Effect.fnUntraced(function* () {
  const { definitions } = yield* Registry
  const facts = new Map<string, Declarations>()
  for (const agent of definitions)
    if (isDeclaredAgent(agent))
      facts.set(keyOf({ agentId: agent.qualifiedName, handoffEntry: null }), yield* declare(agent, undefined))
  for (const prompt of definitions) if (isDeclaredPrompt(prompt)) yield* Effect.ignoreCause(entryFacts(prompt, facts))
  return facts
})

// Agents section 1: a side's backing, or undefined for a side that names none, which validation reports.
export const backingOf = (side: AgentDefinition["sideA"]) =>
  side.human === true
    ? "human"
    : typeof side.prompt === "string"
      ? "prompt"
      : typeof side.handler === "string"
        ? "handler"
        : undefined

const acceptsEmpty = Effect.fnUntraced(function* (agent: Loaded<AgentDefinition, "agent">) {
  const name = agent.value.sideA.prompt
  const prompt = typeof name === "string" ? yield* lookup("prompt", name, agent) : undefined
  return prompt === undefined || Exit.isSuccess(yield* Effect.exit(validatedArguments(prompt, {})))
})

// Rule 15 (Client API section 5 item 6): every local agent and each packed package's entry agents whose side A accepts {}.
const creatableFacts = Effect.fnUntraced(function* () {
  const creatable = new Map<string, Loaded<AgentDefinition, "agent">>()
  for (const agent of (yield* Registry).definitions) {
    if (!isDeclaredAgent(agent) || !isLoaded(agent, "agent")) continue
    if (backingOf(agent.value.sideA) === undefined || backingOf(agent.value.sideB) === undefined) continue
    if (agent.package !== undefined && !agent.package.entryAgents.includes(agent.name)) continue
    if (!creatable.has(agent.qualifiedName) && (yield* acceptsEmpty(agent))) creatable.set(agent.qualifiedName, agent)
  }
  return creatable
})

// Rules 27 and 28: the registry's configuration and facts, read once, outside SQLite, before any transaction. The facts
// read through the snapshot, so a name read only while they are computed joins it. Their span reports how long startup
// spent running definition code, which nothing limits.
export const configured = Effect.fn("configured")(function* (
  base: Omit<Registry["Service"], "configuration" | "facts">,
) {
  const configuration = yield* takeSnapshot(base.definitions)
  const assigned = (kind: "agent" | "prompt", name: string) =>
    resolveAssignedRaw(base, kind, name)?.qualifiedName ?? name
  const startup = {
    ...base,
    configuration,
    facts: { identities: new Map(), learning: [], assigned, creatable: new Map() },
  }
  const facts = yield* Effect.provideService(
    Effect.all(
      { identities: identityFacts(), learning: registryContributions(), creatable: creatableFacts() },
      { concurrency: 1 },
    ),
    Registry,
    startup,
  )
  return {
    ...base,
    configuration: { ...configuration, recording: false },
    facts: { ...facts, assigned },
  } satisfies Registry["Service"]
})
