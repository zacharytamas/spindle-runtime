import type { AgentDefinition } from "@standardagents/spec"
import { Effect } from "effect"
import { pastSpan } from "#runtime/execution/abort-link.ts"
import { instanceEnv, newSecrets, type Secrets, variablesOf } from "#runtime/execution/env.ts"
import {
  declaredPromptTurn,
  declaredSides,
  learnSideSecrets,
  preparePromptTool,
  prepareSides,
} from "#runtime/execution/prepare-sides.ts"
import {
  type DeclaredPrompt,
  isAgentTool,
  isDeclaredAgent,
  isDeclaredPrompt,
  isFunctionTool,
  isPromptTool,
  type Loaded,
  type PromptSideValue,
} from "#runtime/execution/turn.ts"
import { Registry } from "#runtime/registry/Registry.ts"

// Speculative invocations share redaction values, not declarations learned by sibling calls.
const forPrompt = (shared: Secrets) => ({ ...shared, names: new Set(shared.names) })

const exemptFor = (secrets: Secrets, agent: string, exemptAgents?: ReadonlySet<string>) =>
  exemptAgents === undefined || exemptAgents.has(agent) ? secrets.exempt : undefined

const learnEntries = Effect.fnUntraced(function* (
  turn: PromptSideValue,
  secrets: Secrets,
  exemptAgents?: ReadonlySet<string>,
) {
  for (const { tool, entry } of turn.tools.values()) {
    if (!entry?.env) continue
    if (isAgentTool(tool))
      yield* Effect.ignoreCause(
        prepareSides(tool, newSecrets(secrets.values, exemptFor(secrets, tool.qualifiedName, exemptAgents)), entry.env),
      )
    else if (!isFunctionTool(tool))
      yield* Effect.ignoreCause(preparePromptTool(turn, tool, forPrompt(secrets), entry.env))
  }
})

const learnUnowned = Effect.fnUntraced(function* (
  caller: { readonly agent: Loaded<AgentDefinition>; readonly side: "a" | "b" },
  prompts: ReadonlySet<Loaded<DeclaredPrompt>>,
  secrets: Secrets,
  exemptAgents?: ReadonlySet<string>,
) {
  const exempt = exemptAgents === undefined ? secrets.exempt : undefined
  for (const prompt of prompts) {
    const nested = isPromptTool(prompt)
      ? yield* Effect.catchCause(
          preparePromptTool(caller, prompt, newSecrets(secrets.values, exempt)),
          () => Effect.undefined,
        )
      : undefined
    if (nested) {
      yield* Effect.ignoreCause(learnEntries(nested.turn, nested.secrets, exemptAgents))
      continue
    }
    const turn = yield* Effect.catchCause(declaredPromptTurn(caller.agent, prompt), () => Effect.undefined)
    if (turn) yield* Effect.ignoreCause(learnSideSecrets([turn], newSecrets(secrets.values, exempt), caller.agent))
  }
})

// Redaction follows values across owners. Interpolation and envType still use the active owner's declarations.
export const learnRegistrySecrets = Effect.fnUntraced(function* (secrets: Secrets, exemptAgents?: ReadonlySet<string>) {
  const { definitions } = yield* Registry
  const prompts = new Set<Loaded<DeclaredPrompt>>()
  const instanceNames = new Set<string>()
  for (const definition of definitions) {
    if (isDeclaredPrompt(definition)) prompts.add(definition)
    if (definition.kind !== "tool") continue
    yield* Effect.ignoreCause(
      Effect.sync(() => {
        if (isFunctionTool(definition))
          for (const variable of variablesOf(definition.value.variables)) instanceNames.add(variable.name)
      }),
    )
  }
  for (const name of instanceNames) {
    const value = yield* Effect.orElseSucceed(instanceEnv(name), () => undefined)
    const skip =
      value !== undefined &&
      secrets.exempt?.fromInstance === true &&
      name === secrets.exempt.name &&
      value === secrets.exempt.value
    if (value !== undefined && !skip) secrets.values.add(value)
  }
  let caller: { readonly agent: Loaded<AgentDefinition>; readonly side: "a" | "b" } | undefined
  for (const agent of definitions) {
    if (!isDeclaredAgent(agent)) continue
    // Rule C42: preparing a side runs Zod default factories, so the span is read before the next agent's.
    yield* pastSpan
    const local = newSecrets(secrets.values, exemptFor(secrets, agent.qualifiedName, exemptAgents))
    const sides = isAgentTool(agent)
      ? yield* Effect.catchCause(prepareSides(agent, local), () => Effect.undefined)
      : undefined
    if (!sides) {
      yield* Effect.ignoreCause(learnSideSecrets(yield* declaredSides(agent), local, agent))
      continue
    }
    for (const side of [sides.a, sides.b]) {
      if (side.kind !== "prompt") continue
      yield* Effect.ignoreCause(learnEntries(side, local, exemptAgents))
      prompts.delete(side.prompt)
    }
    const owner = sides.a.kind === "human" ? sides.b : sides.a
    if (caller === undefined && owner.kind !== "human") {
      // A by-name candidate has no known caller. Don't classify one agent's defaults under another agent's prompt.
      const value = { name: agent.name, sideA: sides.a.config, sideB: sides.b.config }
      caller = { agent: { ...agent, value }, side: owner.side }
    }
  }
  yield* pastSpan
  if (caller !== undefined && prompts.size) yield* learnUnowned(caller, prompts, secrets, exemptAgents)
})
