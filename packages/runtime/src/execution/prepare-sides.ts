import { Effect, Result } from "effect"
import { resolveConfig } from "../providers/config.ts"
import { promptScope } from "./assemble.ts"
import { instanceEnv, learnDefaults, learnVariable, registerVariables, type Secrets } from "./env.ts"
import { scopeFor } from "./tools.ts"
import {
  type AgentSides,
  type AutomatedSide,
  isAgentTool,
  isFunctionTool,
  type PromptSideValue,
  preparePrompt,
  prepareSideValue,
} from "./turn.ts"

// Before the first request, and before spindle run prints a line, the execution learns every secret value that the
// turn can resolve: the provider config's, each value of a name marked secret, and the instance value of each
// variable that the prompt or one of its tools declares.
export const promptSecrets = (turn: PromptSideValue, shared: Secrets): Secrets => {
  const local = { ...shared, declaredText: new Set<string>() }
  registerVariables(local, turn.prompt.value.variables ?? [])
  for (const { tool } of turn.tools.values()) {
    if (isFunctionTool(tool)) registerVariables(local, tool.value.variables ?? [])
  }
  return local
}

const secretScopes = (turn: PromptSideValue, shared: Secrets) => {
  const local = promptSecrets(turn, shared)
  return [
    { secrets: local, scope: promptScope(turn), variables: turn.prompt.value.variables ?? [] },
    ...[...turn.tools.values()]
      .filter(({ tool }) => !isAgentTool(tool))
      .map(({ tool, entry }) => {
        const variables = "variables" in tool.value ? (tool.value.variables ?? []) : []
        if (isFunctionTool(tool)) return { secrets: local, scope: scopeFor(turn, entry), variables }
        const child = { ...shared, declaredText: new Set<string>() }
        registerVariables(child, variables)
        return {
          secrets: child,
          scope: { agent: turn.agent.value.env, toolEntry: entry?.env, prompt: tool.value.env },
          variables,
        }
      }),
  ]
}

const readable = <A, E>(read: Effect.Effect<A | undefined, E>) => Effect.orElseSucceed(read, () => undefined)

const learnPromptSecrets = Effect.fnUntraced(function* (
  prompts: readonly PromptSideValue[],
  secrets: Secrets,
  agent: AgentSides["agent"],
  entryEnv?: PromptSideValue["entryEnv"],
) {
  const scopes = prompts.flatMap((turn) => secretScopes(turn, secrets))
  for (const turn of prompts) yield* resolveConfig(turn.model, secrets, (name: string) => readable(instanceEnv(name)))
  if (!prompts.length) learnDefaults(secrets, { agent: agent.value.env, toolEntry: entryEnv, prompt: undefined })
  for (const { secrets: local, variables, scope } of scopes) {
    learnDefaults(local, scope)
    const names = new Set([...secrets.names, ...variables.map((variable) => variable.name)])
    for (const name of names) yield* learnVariable(scope, name, local)
  }
})

export const preparePromptTool = Effect.fnUntraced(function* (
  owner: Pick<AutomatedSide, "agent" | "side">,
  prompt: PromptSideValue["prompt"],
  shared: Secrets,
  entryEnv?: PromptSideValue["entryEnv"],
) {
  const turn = yield* preparePrompt(owner.agent, owner.side, { prompt: prompt.qualifiedName }, prompt, entryEnv)
  const secrets = promptSecrets(turn, shared)
  yield* learnPromptSecrets([turn], secrets, owner.agent)
  return { turn, secrets }
})

export const prepareSides = Effect.fn("prepareSides")(function* (
  agent: AgentSides["agent"],
  secrets: Secrets,
  entryEnv?: PromptSideValue["entryEnv"],
) {
  const a = yield* Effect.result(prepareSideValue(agent, "a", entryEnv))
  const b = yield* Effect.result(prepareSideValue(agent, "b", entryEnv))
  const prompts = [Result.getOrUndefined(a), Result.getOrUndefined(b)].filter((side) => side?.kind === "prompt")
  for (const turn of prompts) {
    for (const name of promptSecrets(turn, secrets).declaredText) secrets.agentText.add(name)
  }
  yield* learnPromptSecrets(prompts, secrets, agent, entryEnv)
  return { agent, a: yield* Effect.fromResult(a), b: yield* Effect.fromResult(b) } satisfies AgentSides
})
