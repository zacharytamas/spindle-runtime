import type { PromptDefinition } from "@standardagents/spec"
import { parseQualifiedName } from "@standardagents/spec"
import { Effect, Predicate, Result } from "effect"
import { promptScope } from "#runtime/execution/assemble.ts"
import { instanceEnv, learnDefaults, learnVariable, registerVariables, type Secrets } from "#runtime/execution/env.ts"
import { scopeFor } from "#runtime/execution/tools.ts"
import {
  type AgentSides,
  type AutomatedSide,
  isAgentTool,
  isFunctionTool,
  type Loaded,
  lookupCallable,
  type PromptSideValue,
  preparePrompt,
  prepareSideValue,
  requiredToolsProblem,
  SetupError,
  type ToolEntry,
} from "#runtime/execution/turn.ts"
import { resolveConfig } from "#runtime/providers/config.ts"
import { Registry } from "#runtime/registry/Registry.ts"
import type { Thread } from "#runtime/store/model.ts"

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
  const problem = requiredToolsProblem(turn)
  if (problem) return yield* problem
  return { turn, secrets }
})

export const prepareSides = Effect.fn("prepareSides")(function* (
  agent: AgentSides["agent"],
  secrets: Secrets,
  entryEnv?: PromptSideValue["entryEnv"],
  schemas = true,
) {
  const a = yield* Effect.result(prepareSideValue(agent, "a", entryEnv, schemas))
  const b = yield* Effect.result(prepareSideValue(agent, "b", entryEnv, schemas))
  const prompts = [Result.getOrUndefined(a), Result.getOrUndefined(b)].filter((side) => side?.kind === "prompt")
  for (const turn of prompts) {
    for (const name of promptSecrets(turn, secrets).declaredText) secrets.agentText.add(name)
  }
  yield* learnPromptSecrets(prompts, secrets, agent, entryEnv)
  for (const turn of prompts) {
    const problem = requiredToolsProblem(turn)
    if (problem) return yield* problem
  }
  return { agent, a: yield* Effect.fromResult(a), b: yield* Effect.fromResult(b) } satisfies AgentSides
})

// A handoff stores where its entry env came from. Each run that prepares the persisted owner re-reads that entry.
export const handoffEntryEnv = Effect.fnUntraced(function* (
  thread: Pick<Thread, "id" | "agentId" | "handoffEntry">,
  name: string,
) {
  const reference = thread.handoffEntry
  if (reference === null || name !== thread.agentId) return undefined
  const [packageId] = parseQualifiedName(reference.prompt)
  const found = (yield* Registry).resolve(
    "prompt",
    reference.prompt,
    packageId ? { type: "packed", packageId } : { type: "global" },
  )
  const prompt =
    found._tag === "Found" && Object.hasOwn(found.definition, "value")
      ? (found.definition as Loaded<PromptDefinition>)
      : undefined
  const entry = (prompt?.value.tools ?? []).find(
    (candidate): candidate is string | ToolEntry =>
      candidate === reference.tool || (Predicate.isObject(candidate) && candidate.name === reference.tool),
  )
  const target = prompt && entry && (yield* lookupCallable(reference.tool, prompt))
  if (!target || !isAgentTool(target) || target.qualifiedName !== thread.agentId)
    return yield* new SetupError({
      message: `Thread ${thread.id} was handed off by ${reference.prompt}'s entry for ${reference.tool}, which no longer exists`,
    })
  return Predicate.isString(entry) ? undefined : entry?.env
})
