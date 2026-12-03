import { Effect } from "effect"
import { instanceEnv, newSecrets, type Secrets, variablesOf } from "#runtime/execution/env.ts"
import { preparePromptTool, prepareSides } from "#runtime/execution/prepare-sides.ts"
import { isAgentTool, isFunctionTool, type PromptSideValue } from "#runtime/execution/turn.ts"
import { Registry } from "#runtime/registry/Registry.ts"

// Speculative invocations share redaction values, not declarations learned by sibling calls.
const forPrompt = (shared: Secrets) => ({ ...shared, names: new Set(shared.names) })

const learnEntries = Effect.fnUntraced(function* (turn: PromptSideValue, secrets: Secrets) {
  for (const { tool, entry } of turn.tools.values()) {
    if (!entry?.env) continue
    if (isAgentTool(tool))
      yield* Effect.ignoreCause(prepareSides(tool, newSecrets(secrets.values, secrets.exempt), entry.env))
    else if (!isFunctionTool(tool))
      yield* Effect.ignoreCause(preparePromptTool(turn, tool, forPrompt(secrets), entry.env))
  }
})

// Redaction follows values across owners. Interpolation and envType still use the active owner's declarations.
export const learnRegistrySecrets = Effect.fnUntraced(function* (secrets: Secrets) {
  const { definitions } = yield* Registry
  const prompts = new Set<PromptSideValue["prompt"]>()
  const instanceNames = new Set<string>()
  for (const definition of definitions) {
    if (definition.kind === "prompt" && Object.hasOwn(definition, "value"))
      prompts.add(definition as PromptSideValue["prompt"])
    if (definition.kind !== "tool") continue
    yield* Effect.ignoreCause(
      Effect.sync(() => {
        if (isFunctionTool(definition))
          for (const variable of variablesOf(definition.value.variables)) instanceNames.add(variable.name)
      }),
    )
  }
  for (const name of instanceNames) {
    const value = name === secrets.exempt ? undefined : yield* Effect.orElseSucceed(instanceEnv(name), () => undefined)
    if (value !== undefined) secrets.values.add(value)
  }
  for (const agent of definitions) {
    if (!isAgentTool(agent)) continue
    const local = newSecrets(secrets.values, secrets.exempt)
    const sides = yield* Effect.catchCause(prepareSides(agent, local), () => Effect.undefined)
    if (!sides) continue
    for (const side of [sides.a, sides.b]) {
      if (side.kind !== "prompt") continue
      yield* Effect.ignoreCause(learnEntries(side, local))
      prompts.delete(side.prompt)
    }
    const owner = sides.a.kind === "human" ? sides.b : sides.a
    if (!prompts.size || owner.kind === "human") continue
    // A by-name candidate has no known caller. Don't classify one agent's defaults under another agent's prompt.
    const value = { name: agent.name, sideA: sides.a.config, sideB: sides.b.config }
    const caller = { agent: { ...agent, value }, side: owner.side }
    for (const prompt of prompts) {
      const nested = yield* Effect.catchCause(
        preparePromptTool(caller, prompt, newSecrets(secrets.values, secrets.exempt)),
        () => Effect.undefined,
      )
      if (!nested) continue
      yield* Effect.ignoreCause(learnEntries(nested.turn, nested.secrets))
      prompts.delete(prompt)
    }
  }
})
