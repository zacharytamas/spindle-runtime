import type { LLMProviderInterface, ProviderTool, VariableDefinition } from "@standardagents/spec"
import { Effect, Predicate } from "effect"
import { promptScope } from "#runtime/execution/assemble.ts"
import { learnVariable, lookupEnv, registerVariables, variablesOf } from "#runtime/execution/env.ts"
import type { Secrets } from "#runtime/execution/env.ts"
import { SetupError, undefinedToolMessage } from "#runtime/execution/turn.ts"
import type { PromptSideValue } from "#runtime/execution/turn.ts"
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

// Rule 10: a provider tool's variables resolve like a prompt's, and its secret values join the run's set.
const resolveToolEnv = Effect.fnUntraced(function* (
  turn: PromptSideValue,
  name: string,
  definition: Record<string, unknown>,
  secrets: Secrets,
) {
  registerVariables(secrets, variablesOf(definition.variables) as VariableDefinition[])
  const scope = promptScope(turn)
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

const catalogOf = (turn: PromptSideValue, provider: LLMProviderInterface) => {
  const getTools = provider.getTools?.bind(provider)
  if (getTools === undefined) {
    return Effect.succeed({})
  }
  return Effect.tryPromise({
    try: async (): Promise<unknown> => await getTools(turn.model.value.model),
    catch: (cause) =>
      new SetupError({
        message: `Provider ${provider.name} could not list the tools of model ${turn.model.qualifiedName}: ${describeCause(cause)}`,
      }),
  })
}

// Rule 10: the model's declared provider tools and the prompt's nonlocal names, read from the candidate's provider by
// native model id. A nonlocal prompt name the provider does not offer refuses the candidate.
export const resolveProviderTools = Effect.fnUntraced(function* (
  turn: PromptSideValue,
  build: Effect.Effect<LLMProviderInterface, SetupError>,
  secrets: Secrets,
) {
  const declared = turn.model.value.providerTools ?? []
  const names = [...new Set([...declared, ...(turn.providerToolNames ?? [])])]
  if (names.length === 0) {
    return []
  }
  const provider = yield* build
  const catalog = yield* catalogOf(turn, provider)
  const tools: ProviderTool[] = []
  for (const name of names) {
    const found = Predicate.isObject(catalog) && Object.hasOwn(catalog, name) ? catalog[name] : undefined
    const definition = Predicate.isObject(found) ? found : undefined
    if (definition === undefined && !declared.includes(name)) {
      return yield* new SetupError({ message: undefinedToolMessage(turn.prompt, name) })
    }
    if (definition !== undefined) {
      yield* resolveToolEnv(turn, name, definition, secrets)
    }
    tools.push(yield* providerTool(name, definition, provider))
  }
  return tools
})
