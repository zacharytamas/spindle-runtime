import type { AgentDefinition } from "@standardagents/spec"
import { Effect } from "effect"
import { instanceEnv } from "#runtime/execution/config-snapshot.ts"
import {
  learnFacts,
  learnValue,
  loadThreadSecrets,
  newSecrets,
  recording,
  variablesOf,
} from "#runtime/execution/env.ts"
import type { Learned, Secrets } from "#runtime/execution/env.ts"
import {
  declaredPromptTurn,
  declaredSides,
  learnSideSecrets,
  preparePromptTool,
  prepareSides,
} from "#runtime/execution/prepare-sides.ts"
import {
  isAgentTool,
  isDeclaredAgent,
  isDeclaredPrompt,
  isFunctionTool,
  isPromptTool,
} from "#runtime/execution/turn.ts"
import type { DeclaredAgent, DeclaredPrompt, Loaded, PromptSideValue } from "#runtime/execution/turn.ts"
import { Registry } from "#runtime/registry/service.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { everyIndex } from "#runtime/untrusted.ts"

// Design note rule 28: what registry-wide learning contributes, recorded once at startup. An exemption skips a group's
// value only when its list of exempt agents names every agent of the group's scope. A null scope is a prompt no agent
// owns, which only learning with no such list exempts.
export interface Contribution {
  readonly scope: readonly string[] | null
  readonly learned: readonly Learned[]
}

type Scope = Contribution["scope"]

const group = (into: Contribution[], scope: Scope) => {
  const learned: Learned[] = []
  into.push({ scope, learned })
  return recording(learned)
}

// Speculative invocations share redaction values, not declarations learned by sibling calls.
const forPrompt = (shared: Secrets) => ({ ...shared, names: new Set(shared.names) })

// Quality review finding 1: a handoff target's contribution for a prompt's entry, keyed by target, prompt and entry name.
// Every owner of the prompt scopes the same values, so the target's code runs once for the entry.
type Prepared = Map<string, Learned[]>

const learnEntries = Effect.fnUntraced(function* (
  turn: PromptSideValue,
  secrets: Secrets,
  scope: Scope,
  into: Contribution[],
  prepared: Prepared,
) {
  for (const { tool, entry } of turn.tools.values()) {
    if (!entry?.env) {
      continue
    }
    if (isAgentTool(tool)) {
      const key = JSON.stringify([tool.qualifiedName, turn.prompt.qualifiedName, entry.name])
      const learned = prepared.get(key) ?? []
      if (!prepared.has(key)) {
        prepared.set(key, learned)
        // What the target learns before a failure stays in the shared values, as it does in a group.
        yield* Effect.ignoreCause(prepareSides(tool, newSecrets(recording(learned)), entry.env))
      }
      into.push({ scope: scope && [...scope, tool.qualifiedName], learned })
    } else if (!isFunctionTool(tool)) {
      yield* Effect.ignoreCause(preparePromptTool(turn, tool, forPrompt(secrets), entry.env))
    }
  }
})

interface Caller {
  readonly agent: Loaded<AgentDefinition>
  readonly side: "a" | "b"
}

const learnUnowned = Effect.fnUntraced(function* (
  caller: Caller,
  prompts: ReadonlySet<Loaded<DeclaredPrompt>>,
  into: Contribution[],
  prepared: Prepared,
) {
  const values = group(into, null)
  // A prompt that throws while it is read contributes what was read before, as the validator reports it.
  const learnPrompt = Effect.fnUntraced(function* (prompt: Loaded<DeclaredPrompt>) {
    const nested = isPromptTool(prompt)
      ? yield* Effect.catchCause(preparePromptTool(caller, prompt, newSecrets(values)), () => Effect.undefined)
      : undefined
    if (nested) {
      return yield* learnEntries(nested.turn, nested.secrets, null, into, prepared)
    }
    const turn = yield* Effect.catchCause(declaredPromptTurn(caller.agent, prompt), () => Effect.undefined)
    if (turn) {
      yield* learnSideSecrets([turn], newSecrets(values), caller.agent)
    }
  })
  for (const prompt of prompts) {
    yield* Effect.ignoreCause(learnPrompt(prompt))
  }
})

// The instance values of every function tool's variables, which every exemption may skip.
const learnToolVariables = Effect.fnUntraced(function* (into: Contribution[]) {
  const { definitions } = yield* Registry
  const secrets = newSecrets(group(into, []))
  const names = new Set<string>()
  for (const definition of definitions) {
    if (definition.kind !== "tool") {
      continue
    }
    yield* Effect.ignoreCause(
      Effect.sync(() => {
        if (isFunctionTool(definition)) {
          for (const variable of variablesOf(definition.value.variables)) {
            names.add(variable.name)
          }
        }
      }),
    )
  }
  for (const name of names) {
    const value = yield* Effect.orElseSucceed(instanceEnv(name), () => undefined)
    if (value !== undefined) {
      learnValue(secrets, value, name, true)
    }
  }
})

// One agent's own contributions and those of its handoff entries. It returns the sides it prepared, if any.
const learnAgent = Effect.fnUntraced(function* (
  agent: Loaded<DeclaredAgent, "agent">,
  into: Contribution[],
  prepared: Prepared,
) {
  const local = newSecrets(group(into, [agent.qualifiedName]))
  const sides = isAgentTool(agent)
    ? yield* Effect.catchCause(prepareSides(agent, local), () => Effect.undefined)
    : undefined
  if (!sides) {
    const declared = yield* Effect.catchCause(declaredSides(agent), () => Effect.succeed([]))
    yield* Effect.ignoreCause(learnSideSecrets(declared, local, agent))
    return undefined
  }
  for (const side of [sides.a, sides.b]) {
    if (side.kind === "prompt") {
      yield* Effect.ignoreCause(learnEntries(side, local, [agent.qualifiedName], into, prepared))
    }
  }
  return sides
})

// Rule 28: every agent's contributions, computed outside SQLite once. Preparing a side runs the definition's code.
export const registryContributions = Effect.fnUntraced(function* () {
  const { definitions } = yield* Registry
  const into: Contribution[] = []
  const prepared: Prepared = new Map()
  yield* learnToolVariables(into)
  const prompts = new Set<Loaded<DeclaredPrompt>>(definitions.filter(isDeclaredPrompt))
  let caller: Caller | undefined
  for (const agent of definitions) {
    if (!isDeclaredAgent(agent)) {
      continue
    }
    const sides = yield* Effect.catchCause(learnAgent(agent, into, prepared), () => Effect.undefined)
    if (!sides) {
      continue
    }
    for (const side of [sides.a, sides.b]) {
      if (side.kind === "prompt") {
        prompts.delete(side.prompt)
      }
    }
    const owner = sides.a.kind === "human" ? sides.b : sides.a
    if (caller === undefined && owner.kind !== "human") {
      // A by-name candidate has no known caller. Don't classify one agent's defaults under another agent's prompt.
      const value = { name: agent.name, sideA: sides.a.config, sideB: sides.b.config }
      caller = { agent: { ...agent, value }, side: owner.side }
    }
  }
  if (caller !== undefined && prompts.size) {
    yield* learnUnowned(caller, prompts, into, prepared)
  }
  return into
})

// Redaction follows values across owners. Interpolation and envType still use the active owner's declarations. Rule 28:
// learning reads the recorded contributions, so it runs no definition code, and an exemption filters them.
export const learnRegistrySecrets = (secrets: Secrets, exemptAgents?: ReadonlySet<string>) =>
  Registry.useSync(({ facts }) => {
    for (const { scope, learned } of facts.learning) {
      const applies =
        exemptAgents === undefined || (scope !== null && everyIndex(scope, (agent) => exemptAgents.has(agent)))
      learnFacts(secrets.values, learned, applies ? secrets.exempt : undefined)
    }
  })

// Server design note rule 13: a record the runtime returns is one function of the stored row and of the thread's
// secret set when it is read. The set is the thread's classified rows, the registry's declared values, and what its
// tree's admissions classified. A value no source classifies any more is not redacted from history that echoed it.
export const currentSecrets = (threadId: string) =>
  Effect.gen(function* () {
    const known = newSecrets(new Set(yield* ThreadStore.use((store) => store.classified(threadId))))
    yield* learnRegistrySecrets(known)
    return (yield* loadThreadSecrets(threadId, known)).values
  })
