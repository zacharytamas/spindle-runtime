import type {
  AgentDefinition,
  HandlerDefinition,
  HandlerSide,
  HumanSide,
  ModelDefinition,
  PromptDefinition,
  PromptSide,
  PromptToolConfig,
  ProviderTool,
  SubagentRelationship,
  SubpromptConfig,
  ThreadState,
  ToolArgs,
  VariableDefinition,
} from "@standardagents/spec"
import { isHandler, parseQualifiedName } from "@standardagents/spec"
import { Data, Effect, Predicate } from "effect"
import { pastSpan } from "#runtime/execution/abort-link.ts"
import { namespaceOf } from "#runtime/registry/definition.ts"
import type { Definition, Kind } from "#runtime/registry/definition.ts"
import { Registry } from "#runtime/registry/service.ts"
import { describeCause, someIndex } from "#runtime/untrusted.ts"

export class SetupError extends Data.TaggedError("SetupError")<{
  readonly message: string
  readonly callerInput?: true
}> {}

export interface Loaded<A, K extends Kind = Kind> extends Definition<K> {
  readonly value: A
}

export type Side = "a" | "b"

// Messages section 4 and Agents section 1.3: a stored role is a side's perspective, user for B and assistant for A.
export const roleOf = (side: Side) => (side === "a" ? "assistant" : "user")

export interface FunctionTool {
  readonly description: string
  readonly args: ToolArgs | null
  readonly execute: (state: ThreadState, args?: unknown) => Promise<unknown>
  readonly variables?: readonly VariableDefinition[]
  readonly uses?: readonly string[] | null
  readonly progressArgument?: string
}

// Design note section 4: the runtime's three lifecycle tools. A request offers them from the side's current flags, so
// they are never entries of a prompt's prepared tool map. caller says whose view the call uses (rule 11).
const LIFECYCLE_NAMES = ["subagents", "subagent_create", "subagent_message"] as const
export type LifecycleName = (typeof LIFECYCLE_NAMES)[number]
export const isLifecycleName = (name: string): name is LifecycleName =>
  (LIFECYCLE_NAMES as readonly string[]).includes(name)
export interface LifecycleTool {
  readonly kind: "lifecycle"
  readonly name: LifecycleName
  readonly caller: "model" | "code"
}

export interface Relationship {
  readonly name: string
  readonly declared: SubagentRelationship
}

const isDeclaredRelationship = (entry: unknown): entry is SubagentRelationship =>
  Predicate.isObject(entry) && typeof entry.agent === "string"

// Design note rule 6: a relationship is named by its as, or by the unqualified part of its agent. A definition is user
// data, so a hole or a malformed entry declares nothing.
export const relationshipsOf = (config: AgentDefinition["sideA"] | undefined): readonly Relationship[] => {
  const declared: readonly unknown[] = config === undefined || config.human ? [] : [...(config.subagents ?? [])]
  return declared.flatMap((entry) =>
    isDeclaredRelationship(entry)
      ? [
          {
            name: typeof entry.as === "string" ? entry.as : parseQualifiedName(entry.agent)[1],
            declared: entry,
          },
        ]
      : [],
  )
}

// R1: the relationship's scopedEnv, then the immediate object form's, in declaration order without repeats.
export const transferredNames = (declared: SubagentRelationship) => {
  const immediate = Predicate.isObject(declared.immediate) ? declared.immediate.scopedEnv : undefined
  return [...new Set([...(declared.scopedEnv ?? []), ...(immediate ?? [])])]
}

type Defined = Loaded<FunctionTool, "tool"> | Loaded<PromptDefinition, "prompt"> | Loaded<AgentDefinition, "agent">
export type Callable = Defined | LifecycleTool
export type ToolEntry = PromptToolConfig & SubpromptConfig

export interface ExposedTool {
  readonly name: string
  readonly tool: Defined
  readonly entry: ToolEntry | undefined
  readonly definition: ProviderTool
}

interface SideIdentity {
  readonly side: Side
  readonly role: ReturnType<typeof roleOf>
}

export interface ProviderToolEntry {
  readonly name: string
  readonly entry?: PromptToolConfig | undefined
}

export interface PromptSideValue extends SideIdentity {
  readonly kind: "prompt"
  readonly agent: Loaded<AgentDefinition>
  readonly config: PromptSide
  readonly entryEnv?: PromptToolConfig["env"]
  readonly prompt: Loaded<PromptDefinition>
  readonly model: Loaded<ModelDefinition>
  readonly tools: ReadonlyMap<string, ExposedTool>
  // Rule 10: the listed entries no local definition answers, which a candidate's provider tools must.
  readonly providerToolEntries?: readonly ProviderToolEntry[]
  // Brief section 9: the side a nested prompt runs on. A side's own prompt has none.
  readonly owner?: AutomatedSide
}

export interface HandlerSideValue extends SideIdentity {
  readonly kind: "handler"
  readonly agent: Loaded<AgentDefinition>
  readonly config: HandlerSide
  readonly entryEnv?: PromptToolConfig["env"]
  readonly handler: Loaded<HandlerDefinition>
}

export interface DeclaredAgent {
  readonly sideA?: unknown
  readonly sideB?: unknown
  readonly env?: AgentDefinition["env"]
}

export interface DeclaredPrompt {
  readonly model?: unknown
  readonly tools?: unknown
  readonly variables?: PromptDefinition["variables"]
  readonly env?: PromptDefinition["env"]
}

export interface DeclaredModel {
  readonly model?: unknown
  readonly provider: ModelDefinition["provider"]
}

export type DeclaredTool =
  | Loaded<FunctionTool, "tool">
  | Loaded<DeclaredPrompt, "prompt">
  | Loaded<DeclaredAgent, "agent">

// What learning a prompt side's secrets reads. A prepared side is one, and so is the declaration that classification
// reads without preparing the side, whose model or tools may not resolve (design note rule C4, review finding 3).
export interface DeclaredTurn {
  readonly kind: "prompt"
  readonly agent: Loaded<DeclaredAgent>
  readonly entryEnv?: PromptToolConfig["env"]
  readonly prompt: Loaded<DeclaredPrompt>
  readonly model: Loaded<DeclaredModel> | undefined
  readonly tools: ReadonlyMap<string, { readonly tool: DeclaredTool; readonly entry: ToolEntry | undefined }>
}

export type AutomatedSide = PromptSideValue | HandlerSideValue

export type SideValue = AutomatedSide | (SideIdentity & { readonly kind: "human"; readonly config: HumanSide })

export interface AgentSides {
  readonly agent: Loaded<AgentDefinition>
  readonly a: SideValue
  readonly b: SideValue
}

export const otherSide = (side: Side): Side => (side === "a" ? "b" : "a")

export const isFunctionTool = (definition: Definition | undefined): definition is Loaded<FunctionTool, "tool"> => {
  if (definition?.kind !== "tool") {
    return false
  }
  const { value } = definition
  return (
    Predicate.isObject(value) &&
    Predicate.isFunction(value.execute) &&
    Predicate.isString(value.description) &&
    (value.args === null ||
      value.args === undefined ||
      (Predicate.isObject(value.args) && Predicate.isFunction(value.args.safeParseAsync)))
  )
}

interface Values {
  readonly agent: AgentDefinition
  readonly prompt: PromptDefinition
  readonly model: ModelDefinition
  readonly handler: unknown
  readonly tool: unknown
  readonly hook: unknown
  readonly effect: unknown
}

const isAgentValue = (value: unknown): value is AgentDefinition =>
  Predicate.isObject(value) && Predicate.isObject(value.sideA) && Predicate.isObject(value.sideB)

const isPromptValue = (value: unknown): value is PromptDefinition =>
  Predicate.isObject(value) &&
  Predicate.isString(value.model) &&
  (Predicate.isString(value.prompt) || Array.isArray(value.prompt))

const isModelValue = (value: unknown): value is ModelDefinition =>
  Predicate.isObject(value) && Predicate.isString(value.model) && Predicate.isFunction(value.provider)

const isValueOf: { readonly [K in Kind]: Predicate.Refinement<unknown, Values[K]> } = {
  agent: isAgentValue,
  prompt: isPromptValue,
  model: isModelValue,
  handler: Predicate.isUnknown,
  tool: Predicate.isUnknown,
  hook: Predicate.isUnknown,
  effect: Predicate.isUnknown,
}

const hasValue = <K extends Kind>(definition: Definition<K>): definition is Loaded<unknown, K> =>
  Object.hasOwn(definition, "value")

export const isDeclaredAgent = (definition: Definition): definition is Loaded<DeclaredAgent, "agent"> =>
  definition.kind === "agent" && hasValue(definition) && Predicate.isObject(definition.value)

export const isDeclaredPrompt = (definition: Definition): definition is Loaded<DeclaredPrompt, "prompt"> =>
  definition.kind === "prompt" && hasValue(definition) && Predicate.isObject(definition.value)

export const isDeclaredModel = (definition: Definition): definition is Loaded<DeclaredModel, "model"> =>
  definition.kind === "model" &&
  hasValue(definition) &&
  Predicate.isObject(definition.value) &&
  Predicate.isFunction(definition.value.provider)

export const isLoaded = <K extends Kind>(definition: Definition<K>, kind: K): definition is Loaded<Values[K], K> =>
  hasValue(definition) && isValueOf[kind](definition.value)

const isLoadedHandler = (definition: Loaded<unknown, "handler">): definition is Loaded<HandlerDefinition, "handler"> =>
  isHandler(definition.value) && Predicate.isFunction(definition.value.execute)

const resolveRaw = <K extends Kind>(
  registry: Pick<Registry["Service"], "resolve">,
  kind: K,
  name: string,
  from: Definition | undefined,
): Loaded<unknown, K> | undefined => {
  const resolution = registry.resolve(kind, name, namespaceOf(from))
  return resolution._tag === "Found" && hasValue(resolution.definition) ? resolution.definition : undefined
}

export const lookupRaw = Effect.fn("lookupRaw")(function* <K extends Kind>(
  kind: K,
  name: string,
  from: Definition | undefined,
): Effect.fn.Return<Loaded<unknown, K> | undefined, never, Registry> {
  return resolveRaw(yield* Registry, kind, name, from)
})

export const resolveLoaded = <K extends Kind>(
  registry: Pick<Registry["Service"], "resolve">,
  kind: K,
  name: string,
  from: Definition | undefined,
) => {
  const found = resolveRaw(registry, kind, name, from)
  return found !== undefined && isLoaded(found, kind) ? found : undefined
}

export const lookup = Effect.fn("lookup")(function* <K extends Kind>(
  kind: K,
  name: string,
  from: Definition | undefined,
): Effect.fn.Return<Loaded<Values[K], K> | undefined, never, Registry> {
  return resolveLoaded(yield* Registry, kind, name, from)
})

export const resolveCallable = (registry: Pick<Registry["Service"], "resolve">, name: string, from?: Definition) => {
  const tool = resolveLoaded(registry, "tool", name, from)
  return isFunctionTool(tool)
    ? tool
    : (resolveLoaded(registry, "prompt", name, from) ?? resolveLoaded(registry, "agent", name, from))
}

export const lookupCallable = Effect.fnUntraced(function* (name: string, from?: Definition) {
  return resolveCallable(yield* Registry, name, from)
})

export const isPromptTool = (tool: Definition): tool is Loaded<PromptDefinition, "prompt"> =>
  tool.kind === "prompt" && Object.hasOwn(tool, "value") && isPromptValue(tool.value)

export const isAgentTool = (tool: Definition): tool is Loaded<AgentDefinition, "agent"> =>
  tool.kind === "agent" && Object.hasOwn(tool, "value") && isAgentValue(tool.value)

const handoffProblem = (source: AgentDefinition, target: Loaded<AgentDefinition>) => {
  if (target.value.exposeAsTool !== true) {
    return `Agent ${target.qualifiedName} does not set exposeAsTool`
  }
  if (!(
    (source.sideA?.human === true && target.value.sideA?.human === true) ||
    (source.sideB?.human === true && target.value.sideB?.human === true)
  )) {
    return `Handoff to ${target.qualifiedName} needs a matching human side`
  }
}

const handoffPrompt = Effect.fnUntraced(function* (target: Loaded<AgentDefinition>) {
  const side = target.value.sideA?.human ? target.value.sideB : target.value.sideA
  if (typeof side?.prompt === "string") {
    return yield* lookup("prompt", side.prompt, target)
  }
})

export const resolveAssignedRaw = <K extends Kind>(
  registry: Pick<Registry["Service"], "resolve">,
  kind: K,
  name: string,
): Loaded<unknown, K> | undefined => {
  const [packageId] = parseQualifiedName(name)
  const match = registry.resolve(kind, name, packageId ? { type: "packed", packageId } : { type: "global" })
  return match._tag === "Found" && hasValue(match.definition) ? match.definition : undefined
}

// Durable owners and admitted queue entries were resolved at their original visibility boundary.
export const lookupAssignedRaw = Effect.fnUntraced(function* <K extends Kind>(
  kind: K,
  name: string,
): Effect.fn.Return<Loaded<unknown, K> | undefined, never, Registry> {
  return resolveAssignedRaw(yield* Registry, kind, name)
})

const lookupAssigned = Effect.fnUntraced(function* <K extends Kind>(
  kind: K,
  name: string,
): Effect.fn.Return<Loaded<Values[K], K> | undefined, never, Registry> {
  const found = resolveAssignedRaw(yield* Registry, kind, name)
  return found !== undefined && isLoaded(found, kind) ? found : undefined
})

export const assignedAgent = (name: string) => lookupAssigned("agent", name)

export const handoffFromThread = Effect.fnUntraced(function* (
  ownerName: string,
  source: Loaded<AgentDefinition> | undefined,
  target: Loaded<AgentDefinition>,
) {
  const owner = source?.qualifiedName === ownerName ? source : yield* assignedAgent(ownerName)
  if (!owner) {
    return "Handoff needs an assigned agent"
  }
  return handoffProblem(owner.value, target) ?? (source && handoffProblem(source.value, target))
})

const hasBacking = (side: AgentDefinition["sideA"] | undefined) =>
  side && (side.human === true || typeof side.prompt === "string" || typeof side.handler === "string")

export const loadAgent = Effect.fn("loadAgent")(function* (agentName: string, assigned = false) {
  const raw = assigned ? yield* lookupAssignedRaw("agent", agentName) : yield* lookupRaw("agent", agentName, undefined)
  if (raw === undefined) {
    return yield* new SetupError({ message: `No agent named ${agentName} is defined` })
  }
  if (!isLoaded(raw, "agent")) {
    return yield* new SetupError({
      message: Predicate.isObject(raw.value)
        ? `Agent ${agentName} must define a backing for both sides`
        : `Agent ${agentName} is not a valid agent definition`,
    })
  }
  const agent = raw
  for (const side of [agent.value.sideA, agent.value.sideB]) {
    if (!hasBacking(side)) {
      return yield* new SetupError({ message: `Agent ${agentName} must define a backing for both sides` })
    }
  }
  if (agent.value.sideA.human && agent.value.sideB.human) {
    return yield* new SetupError({ message: `Agent ${agentName} needs an automated side` })
  }
  return agent
})

// A sender speaks as the human, or from B's perspective to start an automated exchange.
export const senderSide = (agent: Loaded<AgentDefinition>): Side => (agent.value.sideA.human ? "a" : "b")

const parametersOf = (args: ToolArgs | null): Record<string, unknown> => {
  if (args === null) {
    return { type: "object", properties: {} }
  }
  const { $schema: _, ...schema } = args.toJSONSchema({ io: "input" })
  return schema
}

export const undefinedToolMessage = (prompt: Definition, name: string) =>
  `Prompt ${prompt.qualifiedName} lists tool ${name}, which is not a defined tool or prompt`

const exposedTools = Effect.fn("exposedTools")(function* (
  prompt: Loaded<PromptDefinition>,
  agent: Loaded<AgentDefinition>,
  providerEntries: ProviderToolEntry[],
) {
  const tools = new Map<string, ExposedTool>()
  for (const entry of prompt.value.tools ?? []) {
    const name = typeof entry === "string" ? entry : entry.name
    const tool = yield* lookupCallable(name, prompt)
    if (!tool) {
      // Rule 10: a candidate's provider answers it, or that candidate fails before its request.
      providerEntries.push(typeof entry === "string" ? { name } : { name, entry: entry as PromptToolConfig })
      continue
    }
    if (tools.has(tool.name)) {
      return yield* new SetupError({
        message: `Prompt ${prompt.qualifiedName} lists two tools named ${tool.name}`,
      })
    }
    const problem = isAgentTool(tool) && handoffProblem(agent.value, tool)
    if (problem) {
      return yield* new SetupError({ message: problem })
    }
    let schema: Parameters<typeof parametersOf>[0] | undefined
    if (isFunctionTool(tool)) {
      schema = tool.value.args
    } else if (isAgentTool(tool)) {
      schema = (yield* handoffPrompt(tool))?.value.requiredSchema
    } else {
      schema = tool.value.requiredSchema
    }
    const parameters = yield* Effect.try({
      try: () => parametersOf(schema ?? null),
      catch: (cause) =>
        new SetupError({
          message: `The arguments of tool ${tool.qualifiedName} have no JSON Schema form: ${describeCause(cause)}`,
        }),
    })
    yield* pastSpan
    tools.set(tool.name, {
      name: tool.name,
      tool,
      entry: typeof entry === "string" ? undefined : (entry as PromptToolConfig),
      definition: {
        type: "function",
        function: {
          name: tool.name,
          description: isFunctionTool(tool) ? tool.value.description : (tool.value.toolDescription ?? tool.name),
          parameters,
        },
      },
    })
  }
  return tools
})

// The model calls a tool by the name the prompt offers it under, the short name of its definition. A stopTool may be
// a qualified name such as pack/finish, so the stop rule compares calls with the offered name of the tool it resolves to.
const exposedStopTool = Effect.fn("exposedStopTool")(function* (
  config: PromptSide,
  agent: Loaded<AgentDefinition>,
  tools: ReadonlyMap<string, ExposedTool>,
) {
  const resolved = { ...config }
  for (const key of ["stopTool", "sessionStop", "sessionFail", "sessionStatus"] as const) {
    const binding = config[key]
    if (!binding) {
      continue
    }
    const target = yield* lookupCallable(typeof binding === "string" ? binding : binding.name, agent)
    const offered = [...tools.values()].find((tool) => tool.tool === target)
    if (!offered && key !== "stopTool") {
      Reflect.deleteProperty(resolved, key)
    } else if (offered && key === "stopTool") {
      resolved.stopTool = offered.name
    } else if (offered && key !== "stopTool" && typeof binding !== "string") {
      resolved[key] = { ...binding, name: offered.name }
    }
  }
  return resolved
})

// The definitions alone decide this. A side that declares a relationship offers lifecycle tools by its flags at run
// time, so its request checks them (assembleRequest). Callers check it after learning the prompt's secrets, so a
// prompt that fails it still masks its secret defaults.
// Rule 10: defer to the fallback chain during side preparation. A candidate can count only its own provider tools.
export const requiredToolsProblem = (turn: PromptSideValue, candidate?: PromptSideValue["model"]) =>
  turn.prompt.value.toolChoice === "required" &&
  turn.tools.size === 0 &&
  !someIndex(relationshipsOf(turn.config), ({ declared }) => candidate === undefined || declared.hidden !== true) &&
  !turn.providerToolEntries?.length &&
  !(candidate ?? turn.model).value.providerTools?.length &&
  (candidate !== undefined || !turn.model.value.fallbacks?.length)
    ? new SetupError({ message: `Prompt ${turn.prompt.qualifiedName} sets toolChoice to required but lists no tools` })
    : undefined

const fallbackNames = (value: unknown): readonly string[] => {
  const names = Predicate.isObject(value) ? value.fallbacks : undefined
  return Array.isArray(names) ? names.filter(Predicate.isString) : []
}

// Rule 7: the primary model, then each fallback depth first in declared order, each name resolved from the model that
// lists it. A repeated or cyclic reference is visited once.
export const modelChain = Effect.fnUntraced(function* <M extends Definition>(
  primary: M,
  accept: (definition: Definition) => definition is M,
): Effect.fn.Return<readonly M[], never, Registry> {
  const registry = yield* Registry
  const chain: M[] = []
  const visited = new Set<string>()
  const stack: M[] = [primary]
  for (let model = stack.pop(); model !== undefined; model = stack.pop()) {
    if (visited.has(model.qualifiedName)) {
      continue
    }
    visited.add(model.qualifiedName)
    chain.push(model)
    const names = hasValue(model) ? fallbackNames(model.value) : []
    for (let index = names.length - 1; index >= 0; index--) {
      const found = resolveRaw(registry, "model", names[index] ?? "", model)
      if (found !== undefined && accept(found)) {
        stack.push(found)
      }
    }
  }
  return chain
})

export const prepareSideValue = Effect.fn("prepareSideValue")(function* (
  agent: Loaded<AgentDefinition>,
  side: Side,
  entryEnv?: PromptToolConfig["env"],
) {
  const config = side === "a" ? agent.value.sideA : agent.value.sideB
  if (!hasBacking(config)) {
    return yield* new SetupError({ message: `Agent ${agent.qualifiedName} must define a backing for both sides` })
  }
  const role = roleOf(side)
  if (config.human) {
    return { kind: "human", side, role, config } as const
  }
  if (config.handler !== undefined) {
    const handler = yield* lookup("handler", config.handler, agent)
    if (!handler) {
      return yield* new SetupError({
        message: `Agent ${agent.qualifiedName} names handler ${config.handler}, which is not defined`,
      })
    }
    if (!isLoadedHandler(handler)) {
      return yield* new SetupError({
        message: `Agent ${agent.qualifiedName} needs a handler defined with defineHandler() for ${config.handler}`,
      })
    }
    return { kind: "handler", agent, side, role, config, handler, entryEnv } satisfies HandlerSideValue
  }
  const rawPrompt = yield* lookupRaw("prompt", config.prompt, agent)
  if (rawPrompt === undefined) {
    return yield* new SetupError({
      message: `Agent ${agent.qualifiedName} names prompt ${config.prompt}, which is not defined`,
    })
  }
  if (!isLoaded(rawPrompt, "prompt")) {
    return yield* new SetupError({
      message: `Prompt ${rawPrompt.qualifiedName} is not a valid prompt definition`,
    })
  }
  return yield* preparePrompt(agent, side, config, rawPrompt, entryEnv)
})

export const preparePrompt = Effect.fnUntraced(function* (
  agent: Loaded<AgentDefinition>,
  side: Side,
  config: PromptSide,
  prompt: Loaded<PromptDefinition>,
  entryEnv?: PromptToolConfig["env"],
) {
  const role = roleOf(side)
  const rawModel = yield* lookupRaw("model", prompt.value.model, prompt)
  if (rawModel === undefined) {
    return yield* new SetupError({
      message: `Prompt ${prompt.qualifiedName} names model ${prompt.value.model}, which is not defined`,
    })
  }
  if (!isLoaded(rawModel, "model")) {
    return yield* new SetupError({
      message: `Model ${rawModel.qualifiedName} is not a valid model definition`,
    })
  }
  const model = rawModel
  const providerToolEntries: ProviderToolEntry[] = []
  const tools = yield* exposedTools(prompt, agent, providerToolEntries)
  return {
    agent,
    side,
    kind: "prompt",
    entryEnv,
    role,
    config: yield* exposedStopTool(config, agent, tools),
    prompt,
    model,
    tools,
    ...(providerToolEntries.length > 0 && { providerToolEntries }),
  } satisfies PromptSideValue
})
