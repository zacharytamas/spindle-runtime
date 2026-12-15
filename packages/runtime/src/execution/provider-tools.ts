import type { LLMProviderInterface, PromptToolConfig, ProviderTool, VariableDefinition } from "@standardagents/spec"
import { Effect, Predicate } from "effect"
import { learnDefaults, learnVariable, lookupEnv, registerVariables, variablesOf } from "#runtime/execution/env.ts"
import type { Secrets } from "#runtime/execution/env.ts"
import { scopeFor } from "#runtime/execution/tools.ts"
import { SetupError, undefinedToolMessage } from "#runtime/execution/turn.ts"
import type { PromptSideValue } from "#runtime/execution/turn.ts"
import { anthropicTools } from "#runtime/providers/anthropic.ts"
import { builtinName } from "#runtime/providers/connection.ts"
import { describeCause } from "#runtime/untrusted.ts"

interface Requirement {
  readonly name: string
  readonly required: boolean
}

// The deprecated tenvs form: each key of a zod object, required unless its schema accepts undefined.
const tenvRequirements = (tenvs: unknown): Requirement[] => {
  const shape = Predicate.isObject(tenvs) && Predicate.isObject(tenvs.shape) ? tenvs.shape : {}
  return Object.entries(shape).map(([name, schema]) => ({
    name,
    required: !(Predicate.isObject(schema) && Predicate.isFunction(schema.safeParse) && schema.safeParse().success),
  }))
}

const requirementsOf = (definition: Record<string, unknown>): Requirement[] => [
  ...variablesOf(definition.variables).map((variable) => ({
    name: variable.name,
    required: variable.required === true,
  })),
  ...tenvRequirements(definition.tenvs),
]

// Rule 10: a provider tool's variables resolve against the agent, prompt tool entry, prompt, and thread scopes.
const resolveToolEnv = Effect.fnUntraced(function* (
  turn: PromptSideValue,
  name: string,
  entry: PromptToolConfig | undefined,
  definition: Record<string, unknown>,
  secrets: Secrets,
) {
  registerVariables(secrets, variablesOf(definition.variables) as VariableDefinition[])
  const scope = scopeFor(turn, entry)
  learnDefaults(secrets, scope)
  const requirements = yield* Effect.try({
    try: () => requirementsOf(definition),
    catch: (cause) =>
      new SetupError({ message: `The variables of provider tool ${name} cannot be read: ${describeCause(cause)}` }),
  })
  for (const requirement of requirements) {
    yield* learnVariable(scope, requirement.name, secrets)
    if (requirement.required && (yield* lookupEnv(scope, requirement.name, secrets)) === undefined) {
      return yield* new SetupError({
        message: `Provider tool ${name} of model ${turn.model.qualifiedName} requires variable ${requirement.name}, which has no value`,
      })
    }
  }
})

const parametersOf = (name: string, args: unknown) =>
  Effect.try({
    try: (): Record<string, unknown> => {
      if (!Predicate.isObject(args) || !Predicate.isFunction(args.toJSONSchema)) {
        return { type: "object", properties: {} }
      }
      const { $schema: _, ...schema } = args.toJSONSchema({ io: "input" }) as Record<string, unknown>
      return schema
    },
    catch: (cause) =>
      new SetupError({
        message: `The arguments of provider tool ${name} have no JSON Schema form: ${describeCause(cause)}`,
      }),
  })

const providerTool = Effect.fnUntraced(function* (
  name: string,
  definition: Record<string, unknown> | undefined,
  provider: LLMProviderInterface,
) {
  const executionProvider = definition?.executionProvider
  const description = definition?.description
  return {
    type: "function",
    function: {
      name,
      description: typeof description === "string" ? description : name,
      parameters: yield* parametersOf(name, definition?.args),
    },
    executionMode: "provider",
    executionProvider: typeof executionProvider === "string" ? executionProvider : provider.name,
  } satisfies ProviderTool
})

// Only the recipient can build its providers. Check fixed catalogs and providers without
// discovery here, leaving dynamic catalogs to resolveProviderTools.
export const handoffToolProblem = (
  turn: PromptSideValue,
  model: PromptSideValue["model"],
  override: LLMProviderInterface | undefined,
) => {
  const declared = model.value.providerTools ?? []
  const entries = turn.providerToolEntries ?? []
  const provider = override ? undefined : builtinName(model.value.provider)
  if (provider === "anthropic") {
    const catalog = anthropicTools()
    const name =
      declared.find((tool) => !Object.hasOwn(catalog, tool)) ??
      entries.find((entry) => !Object.hasOwn(catalog, entry.name))?.name
    return name === undefined
      ? undefined
      : new SetupError({
          message: `Provider ${provider} does not offer tool ${name} for model ${model.qualifiedName}`,
        })
  }
  if (override?.getTools || (!override && !provider)) {
    return undefined
  }
  const missing = entries.find(({ name }) => !declared.includes(name))
  return missing ? new SetupError({ message: undefinedToolMessage(turn.prompt, missing.name) }) : undefined
}

const catalogOf = (turn: PromptSideValue, provider: LLMProviderInterface) => {
  const getTools = provider.getTools?.bind(provider)
  if (getTools === undefined) {
    return Effect.succeed({ hasDiscovery: false as const, catalog: {} as Record<string, unknown> })
  }
  return Effect.tryPromise({
    try: async (): Promise<{ readonly hasDiscovery: true; readonly catalog: unknown }> => ({
      hasDiscovery: true,
      catalog: await getTools(turn.model.value.model),
    }),
    catch: (cause) =>
      new SetupError({
        message: `Provider ${provider.name} could not list the tools of model ${turn.model.qualifiedName}: ${describeCause(cause)}`,
      }),
  })
}

// Rule 10: the model's declared provider tools and the prompt's nonlocal entries, read from the candidate's provider by
// native model id. A provider with discovery must explicitly offer every requested tool.
export const resolveProviderTools = Effect.fnUntraced(function* (
  turn: PromptSideValue,
  build: Effect.Effect<LLMProviderInterface, SetupError>,
  secrets: Secrets,
) {
  const declared = turn.model.value.providerTools ?? []
  const promptEntries = new Map<string, PromptToolConfig | undefined>()
  for (const item of turn.providerToolEntries ?? []) {
    if (!promptEntries.has(item.name)) {
      promptEntries.set(item.name, item.entry)
    }
  }
  const names = [...new Set([...declared, ...promptEntries.keys()])]
  if (names.length === 0) {
    return []
  }
  const provider = yield* build
  const { hasDiscovery, catalog } = yield* catalogOf(turn, provider)
  const tools: ProviderTool[] = []
  for (const name of names) {
    const found = Predicate.isObject(catalog) && Object.hasOwn(catalog, name) ? catalog[name] : undefined
    const definition = Predicate.isObject(found) ? found : undefined
    if (definition === undefined && (hasDiscovery || !declared.includes(name))) {
      return yield* new SetupError({
        message: promptEntries.has(name)
          ? undefinedToolMessage(turn.prompt, name)
          : `Provider ${provider.name} does not offer tool ${name} for model ${turn.model.qualifiedName}`,
      })
    }
    if (definition !== undefined) {
      yield* resolveToolEnv(turn, name, promptEntries.get(name), definition, secrets)
    }
    tools.push(yield* providerTool(name, definition, provider))
  }
  return tools
})
