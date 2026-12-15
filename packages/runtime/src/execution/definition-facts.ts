import type { AgentDefinition } from "@standardagents/spec"
import { Effect, Predicate } from "effect"
import { takeSnapshot } from "#runtime/execution/config-snapshot.ts"
import { creatableFacts } from "#runtime/execution/creatable.ts"
import { newSecrets, recording } from "#runtime/execution/env.ts"
import type { EnvRecord, Learned, Secrets } from "#runtime/execution/env.ts"
import { declaredSides, learnSideSecrets } from "#runtime/execution/prepare-sides.ts"
import { registryContributions } from "#runtime/execution/registry-secrets.ts"
import type { Contribution } from "#runtime/execution/registry-secrets.ts"
import {
  isDeclaredAgent,
  isDeclaredPrompt,
  lookupAssignedRaw,
  lookupCallable,
  resolveAssignedRaw,
} from "#runtime/execution/turn.ts"
import type { DeclaredAgent, DeclaredPrompt, DeclaredTurn, Loaded, ToolEntry } from "#runtime/execution/turn.ts"
import type { Route } from "#runtime/providers/routes.ts"
import { Registry } from "#runtime/registry/service.ts"
import type { Identity } from "#runtime/store/database.ts"

// Design note rule 28: what an identity declares, read as loaded, preparing no side (rule C4): the names its sides declare
// secret or text, the values its definitions and the configuration hold as secret, each with the name an exemption skips
// it by, the sides that declared them, and the agent's env, which an env read through a handle resolves in (rule C18).
export interface Declarations {
  readonly secrets: Pick<Secrets, "names" | "agentText" | "declaredText" | "values">
  readonly learned: readonly Learned[]
  readonly sides: readonly DeclaredTurn[]
  readonly env: EnvRecord
}

export interface Facts {
  readonly identities: ReadonlyMap<string, Declarations>
  readonly learning: readonly Contribution[]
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
  const learned: Learned[] = []
  const secrets = newSecrets(recording(learned))
  const sides = yield* Effect.catchCause(declaredSides(agent, entryEnv), () => Effect.succeed([]))
  yield* Effect.ignoreCause(learnSideSecrets(sides, secrets, agent, entryEnv))
  const env = yield* Effect.catchCause(
    Effect.sync(() => agent.value.env),
    () => Effect.undefined,
  )
  return { secrets, learned, sides, env } satisfies Declarations
})

const isEntry = (entry: unknown): entry is ToolEntry => Predicate.isObject(entry) && typeof entry.name === "string"

// Rule 28: an agent with each handoff entry of a prompt that targets it, under the identity a handoff through it stores.
// M4-12: one pass gives each name the env handoffEntryEnv resolves for it, the first entry naming it, so a string entry
// shadows a later object entry and a duplicate object entry adds nothing. A prompt its own name does not resolve to
// declares no entry, as handoffEntryEnv refuses each one.
const entryFacts = Effect.fnUntraced(function* (
  prompt: Loaded<DeclaredPrompt, "prompt">,
  facts: Map<string, Declarations>,
) {
  if ((yield* lookupAssignedRaw("prompt", prompt.qualifiedName)) !== prompt) {
    return
  }
  const seen = new Set<string>()
  for (const entry of Array.isArray(prompt.value.tools) ? prompt.value.tools : []) {
    if (typeof entry === "string") {
      seen.add(entry)
      continue
    }
    if (!isEntry(entry) || seen.has(entry.name)) {
      continue
    }
    seen.add(entry.name)
    const agent = yield* lookupCallable(entry.name, prompt)
    if (agent === undefined || !isDeclaredAgent(agent)) {
      continue
    }
    const { env } = entry
    if (env === undefined) {
      continue
    }
    const identity = { agentId: agent.qualifiedName, handoffEntry: { prompt: prompt.qualifiedName, tool: entry.name } }
    if (!facts.has(keyOf(identity))) {
      facts.set(keyOf(identity), yield* declare(agent, env))
    }
  }
})

// Rule 28: each agent alone, and with each handoff entry that targets it.
const identityFacts = Effect.fnUntraced(function* () {
  const { definitions } = yield* Registry
  const facts = new Map<string, Declarations>()
  for (const agent of definitions) {
    if (isDeclaredAgent(agent)) {
      facts.set(keyOf({ agentId: agent.qualifiedName, handoffEntry: null }), yield* declare(agent, undefined))
    }
  }
  for (const prompt of definitions) {
    if (isDeclaredPrompt(prompt)) {
      yield* Effect.ignoreCause(entryFacts(prompt, facts))
    }
  }
  return facts
})

// Rules 27 and 28: the registry's configuration and facts, read once, outside SQLite, before any transaction. The facts
// read through the snapshot, so a name read only while they are computed joins it. Their span reports how long startup
// spent running definition code, which nothing limits.
export const configured = Effect.fn("configured")(function* (
  base: Omit<Registry["Service"], "configuration" | "facts">,
  routes: readonly Route[] = [],
) {
  const configuration = yield* takeSnapshot(base.definitions, routes)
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
