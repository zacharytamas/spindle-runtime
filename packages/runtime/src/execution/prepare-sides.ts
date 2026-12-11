import { Effect, Predicate, Result } from "effect"
import { pastSpan } from "#runtime/execution/abort-link.ts"
import { promptScope } from "#runtime/execution/assemble.ts"
import { instanceEnv } from "#runtime/execution/config-snapshot.ts"
import { learnDefaults, learnVariable, registerVariables, variablesOf } from "#runtime/execution/env.ts"
import type { Secrets } from "#runtime/execution/env.ts"
import { scopeFor } from "#runtime/execution/tools.ts"
import {
  isDeclaredAgent,
  isDeclaredModel,
  isDeclaredPrompt,
  isFunctionTool,
  lookup,
  lookupAssignedRaw,
  lookupCallable,
  lookupRaw,
  modelChain,
  preparePrompt,
  prepareSideValue,
  requiredToolsProblem,
  SetupError,
} from "#runtime/execution/turn.ts"
import type {
  AgentSides,
  AutomatedSide,
  DeclaredAgent,
  DeclaredPrompt,
  DeclaredTool,
  DeclaredTurn,
  Loaded,
  PromptSideValue,
  ToolEntry,
} from "#runtime/execution/turn.ts"
import { resolveConfig } from "#runtime/providers/config.ts"
import type { Thread } from "#runtime/store/model.ts"

// Before the first request, and before spindle run prints a line, the execution learns every secret value that the
// turn can resolve: the provider config's, each value of a name marked secret, and the instance value of each
// variable that the prompt or one of its tools declares.
export const promptSecrets = (turn: DeclaredTurn, shared: Secrets): Secrets => {
  const local = { ...shared, declaredText: new Set<string>() }
  registerVariables(local, variablesOf(turn.prompt.value.variables))
  for (const { tool } of turn.tools.values()) {
    if (isFunctionTool(tool)) {
      registerVariables(local, variablesOf(tool.value.variables))
    }
  }
  return local
}

const secretScopes = (turn: DeclaredTurn, shared: Secrets) => {
  const local = promptSecrets(turn, shared)
  return [
    { secrets: local, scope: promptScope(turn), variables: variablesOf(turn.prompt.value.variables) },
    ...[...turn.tools.values()].flatMap(({ tool, entry }) => {
      if (tool.kind === "agent") {
        return []
      }
      const variables = variablesOf(tool.value.variables)
      if (isFunctionTool(tool)) {
        return [{ secrets: local, scope: scopeFor(turn, entry), variables }]
      }
      const child = { ...shared, declaredText: new Set<string>() }
      registerVariables(child, variables)
      return [
        {
          secrets: child,
          scope: { agent: turn.agent.value.env, toolEntry: entry?.env, prompt: tool.value.env },
          variables,
        },
      ]
    }),
  ]
}

const readable = <A, E, R>(read: Effect.Effect<A | undefined, E, R>) => Effect.orElseSucceed(read, () => undefined)

const learnPromptSecrets = Effect.fnUntraced(function* (
  prompts: readonly DeclaredTurn[],
  secrets: Secrets,
  agent: Loaded<DeclaredAgent>,
  entryEnv?: PromptSideValue["entryEnv"],
) {
  const scopes = prompts.flatMap((turn) => secretScopes(turn, secrets))
  // Rule 7: every reachable fallback's provider config is learned too. A missing slot only fails that candidate later.
  for (const { model } of prompts) {
    for (const candidate of model ? yield* modelChain(model, isDeclaredModel) : []) {
      yield* resolveConfig(candidate, secrets, (name: string) => readable(instanceEnv(name)))
    }
  }
  if (!prompts.length) {
    learnDefaults(secrets, { agent: agent.value.env, toolEntry: entryEnv, prompt: undefined })
  }
  for (const { secrets: local, variables, scope } of scopes) {
    learnDefaults(local, scope)
    const names = new Set([...secrets.names, ...variables.map((variable) => variable.name)])
    for (const name of names) {
      yield* learnVariable(scope, name, local)
    }
  }
})

// Brief section 9: a nested prompt prepared for a side value names that side as its owner, so its code reaches the
// owning side's relationships. A prompt nested in a nested prompt names the side, never the outer prompt.
export const preparePromptTool = Effect.fnUntraced(function* (
  owner: Pick<AutomatedSide, "agent" | "side"> | AutomatedSide,
  prompt: PromptSideValue["prompt"],
  shared: Secrets,
  entryEnv?: PromptSideValue["entryEnv"],
) {
  const prepared = yield* preparePrompt(owner.agent, owner.side, { prompt: prompt.qualifiedName }, prompt, entryEnv)
  const turn: PromptSideValue =
    "kind" in owner ? { ...prepared, owner: owner.kind === "prompt" ? (owner.owner ?? owner) : owner } : prepared
  const secrets = promptSecrets(turn, shared)
  yield* learnPromptSecrets([turn], secrets, owner.agent)
  const problem = requiredToolsProblem(turn)
  if (problem) {
    return yield* problem
  }
  return { turn, secrets }
})

// Learns the secrets a side's prompts declare, for a run's preparation and for classification alike.
export const learnSideSecrets = Effect.fnUntraced(function* (
  prompts: readonly DeclaredTurn[],
  secrets: Secrets,
  agent: Loaded<DeclaredAgent>,
  entryEnv?: PromptSideValue["entryEnv"],
) {
  for (const turn of prompts) {
    for (const name of promptSecrets(turn, secrets).declaredText) {
      secrets.agentText.add(name)
    }
  }
  yield* learnPromptSecrets(prompts, secrets, agent, entryEnv)
})

const lookupDeclaredCallable = Effect.fnUntraced(function* (name: string, from: Loaded<DeclaredPrompt>) {
  const tool = yield* lookup("tool", name, from)
  if (isFunctionTool(tool)) {
    return tool
  }
  const prompt = yield* lookupRaw("prompt", name, from)
  if (prompt !== undefined && isDeclaredPrompt(prompt)) {
    return prompt
  }
  const agent = yield* lookupRaw("agent", name, from)
  return agent !== undefined && isDeclaredAgent(agent) ? agent : undefined
})

export const declaredPromptTurn = Effect.fnUntraced(function* (
  agent: Loaded<DeclaredAgent>,
  prompt: Loaded<DeclaredPrompt>,
  entryEnv?: PromptSideValue["entryEnv"],
) {
  const named: unknown = prompt.value.model
  const rawModel = typeof named === "string" ? yield* lookupRaw("model", named, prompt) : undefined
  const model = rawModel !== undefined && isDeclaredModel(rawModel) ? rawModel : undefined
  const tools = new Map<string, { readonly tool: DeclaredTool; readonly entry: ToolEntry | undefined }>()
  for (const entry of Array.isArray(prompt.value.tools) ? prompt.value.tools : []) {
    let name: unknown
    if (typeof entry === "string") {
      name = entry
    } else if (Predicate.isObject(entry)) {
      ;({ name } = entry)
    }
    const tool = typeof name === "string" ? yield* lookupDeclaredCallable(name, prompt) : undefined
    if (tool && !tools.has(tool.name)) {
      tools.set(tool.name, { tool, entry: typeof entry === "string" ? undefined : (entry as ToolEntry) })
    }
  }
  return { kind: "prompt", agent, ...(entryEnv && { entryEnv }), prompt, model, tools } satisfies DeclaredTurn
})

// Design note rule C4 and review finding 3: the prompt sides an agent declares, read from its definitions as loaded
// without preparing either side, so no schema is converted, and a tool or a model that no longer resolves leaves the
// rest of the prompt's declarations in place. A definition's getter runs here as it does in a run, as module code.
export const declaredSides = Effect.fnUntraced(function* (
  agent: Loaded<DeclaredAgent, "agent">,
  entryEnv?: PromptSideValue["entryEnv"],
) {
  const turns: DeclaredTurn[] = []
  for (const config of [agent.value.sideA, agent.value.sideB]) {
    if (!Predicate.isObject(config) || typeof config.prompt !== "string") {
      continue
    }
    const prompt = yield* lookupRaw("prompt", config.prompt, agent)
    if (prompt === undefined || !isDeclaredPrompt(prompt)) {
      continue
    }
    turns.push(yield* declaredPromptTurn(agent, prompt, entryEnv))
  }
  return turns
})

export const prepareSides = Effect.fn("prepareSides")(function* (
  agent: AgentSides["agent"],
  secrets: Secrets,
  entryEnv?: PromptSideValue["entryEnv"],
) {
  const a = yield* Effect.result(prepareSideValue(agent, "a", entryEnv))
  // Rule C42: side a's schemas ran user code, so the span is read before side b's do.
  yield* pastSpan
  const b = yield* Effect.result(prepareSideValue(agent, "b", entryEnv))
  const prompts = [Result.getOrUndefined(a), Result.getOrUndefined(b)].filter((side) => side?.kind === "prompt")
  yield* learnSideSecrets(prompts, secrets, agent, entryEnv)
  for (const turn of prompts) {
    const problem = requiredToolsProblem(turn)
    if (problem) {
      return yield* problem
    }
  }
  return { agent, a: yield* Effect.fromResult(a), b: yield* Effect.fromResult(b) } satisfies AgentSides
})

// A handoff stores where its entry env came from. Each run that prepares the persisted owner re-reads that entry.
export const handoffEntryEnv = Effect.fnUntraced(function* (
  thread: Pick<Thread, "id" | "agentId" | "handoffEntry">,
  name: string,
) {
  const reference = thread.handoffEntry
  if (reference === null || name !== thread.agentId) {
    return undefined
  }
  const rawPrompt = yield* lookupAssignedRaw("prompt", reference.prompt)
  const prompt = rawPrompt !== undefined && isDeclaredPrompt(rawPrompt) ? rawPrompt : undefined
  const tools = Array.isArray(prompt?.value.tools) ? prompt.value.tools : []
  const entry = tools.find(
    (candidate): candidate is string | ToolEntry =>
      candidate === reference.tool || (Predicate.isObject(candidate) && candidate.name === reference.tool),
  )
  const target = prompt !== undefined && entry !== undefined ? yield* lookupCallable(reference.tool, prompt) : undefined
  if (target?.kind !== "agent" || target.qualifiedName !== thread.agentId) {
    return yield* new SetupError({
      message: `Thread ${thread.id} was handed off by ${reference.prompt}'s entry for ${reference.tool}, which no longer exists`,
    })
  }
  return Predicate.isString(entry) ? undefined : entry?.env
})
