import type { PromptDefinition } from "@standardagents/spec"
import { parseQualifiedName } from "@standardagents/spec"
import { Effect, Predicate, Result } from "effect"
import { promptScope } from "#runtime/execution/assemble.ts"
import { inertCallable, inertLoaded } from "#runtime/execution/definition-copy.ts"
import { instanceEnv, learnDefaults, learnVariable, registerVariables, type Secrets } from "#runtime/execution/env.ts"
import { scopeFor } from "#runtime/execution/tools.ts"
import {
  type AgentSides,
  type AutomatedSide,
  type DeclaredTurn,
  type ExposedTool,
  isAgentTool,
  isFunctionTool,
  type Loaded,
  lookup,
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
export const promptSecrets = (turn: DeclaredTurn, shared: Secrets): Secrets => {
  const local = { ...shared, declaredText: new Set<string>() }
  registerVariables(local, turn.prompt.value.variables ?? [])
  for (const { tool } of turn.tools.values()) {
    if (isFunctionTool(tool)) registerVariables(local, tool.value.variables ?? [])
  }
  return local
}

const secretScopes = (turn: DeclaredTurn, shared: Secrets) => {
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
  prompts: readonly DeclaredTurn[],
  secrets: Secrets,
  agent: AgentSides["agent"],
  entryEnv?: PromptSideValue["entryEnv"],
) {
  const scopes = prompts.flatMap((turn) => secretScopes(turn, secrets))
  for (const { model } of prompts)
    if (model) yield* resolveConfig(model, secrets, (name: string) => readable(instanceEnv(name)))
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

// Learns the secrets a side's prompts declare, for a run's preparation and for classification alike.
export const learnSideSecrets = Effect.fnUntraced(function* (
  prompts: readonly DeclaredTurn[],
  secrets: Secrets,
  agent: AgentSides["agent"],
  entryEnv?: PromptSideValue["entryEnv"],
) {
  for (const turn of prompts) {
    for (const name of promptSecrets(turn, secrets).declaredText) secrets.agentText.add(name)
  }
  yield* learnPromptSecrets(prompts, secrets, agent, entryEnv)
})

// Design note rule C4 and review findings 3 and 5: the prompt sides an agent declares, read from inert copies of its
// definitions without preparing either side, so no accessor runs, and a tool or a model that no longer resolves leaves
// the rest of the prompt's declarations in place. The agent is an inert copy too.
export const declaredSides = Effect.fnUntraced(function* (
  agent: AgentSides["agent"],
  entryEnv?: PromptSideValue["entryEnv"],
) {
  const turns: Array<DeclaredTurn> = []
  for (const config of [agent.value.sideA, agent.value.sideB] as ReadonlyArray<unknown>) {
    if (!Predicate.isObject(config) || typeof config.prompt !== "string") continue
    const found = yield* lookup("prompt", config.prompt, agent)
    if (found === undefined) continue
    const prompt = inertLoaded(found)
    const named: unknown = prompt.value.model
    const model = typeof named === "string" ? yield* lookup("model", named, found) : undefined
    const tools = new Map<string, Pick<ExposedTool, "tool" | "entry">>()
    for (const entry of Array.isArray(prompt.value.tools) ? prompt.value.tools : []) {
      const name: unknown = typeof entry === "string" ? entry : Predicate.isObject(entry) ? entry.name : undefined
      const tool = typeof name === "string" ? yield* inertCallable(name, found) : undefined
      if (tool && !tools.has(tool.name))
        tools.set(tool.name, { tool, entry: typeof entry === "string" ? undefined : (entry as ToolEntry) })
    }
    turns.push({
      kind: "prompt",
      agent,
      ...(entryEnv && { entryEnv }),
      prompt,
      model: model && inertLoaded(model),
      tools,
    })
  }
  return turns
})

export const prepareSides = Effect.fn("prepareSides")(function* (
  agent: AgentSides["agent"],
  secrets: Secrets,
  entryEnv?: PromptSideValue["entryEnv"],
) {
  const a = yield* Effect.result(prepareSideValue(agent, "a", entryEnv))
  const b = yield* Effect.result(prepareSideValue(agent, "b", entryEnv))
  const prompts = [Result.getOrUndefined(a), Result.getOrUndefined(b)].filter((side) => side?.kind === "prompt")
  yield* learnSideSecrets(prompts, secrets, agent, entryEnv)
  for (const turn of prompts) {
    const problem = requiredToolsProblem(turn)
    if (problem) return yield* problem
  }
  return { agent, a: yield* Effect.fromResult(a), b: yield* Effect.fromResult(b) } satisfies AgentSides
})

// A handoff stores where its entry env came from. Each run that prepares the persisted owner re-reads that entry.
// Classification reads it inertly, from copies of the definitions (design note rule C4).
export const handoffEntryEnv = Effect.fnUntraced(function* (
  thread: Pick<Thread, "id" | "agentId" | "handoffEntry">,
  name: string,
  inertly = false,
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
  const view = prompt && inertly ? inertLoaded(prompt) : prompt
  const entry = (view?.value.tools ?? []).find(
    (candidate): candidate is string | ToolEntry =>
      candidate === reference.tool || (Predicate.isObject(candidate) && candidate.name === reference.tool),
  )
  const target =
    prompt && entry && (yield* inertly ? inertCallable(reference.tool, prompt) : lookupCallable(reference.tool, prompt))
  if (!target || !isAgentTool(target) || target.qualifiedName !== thread.agentId)
    return yield* new SetupError({
      message: `Thread ${thread.id} was handed off by ${reference.prompt}'s entry for ${reference.tool}, which no longer exists`,
    })
  return Predicate.isString(entry) ? undefined : entry?.env
})
