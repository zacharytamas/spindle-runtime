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
import { type Definition, type Kind, namespaceOf } from "#runtime/registry/definition.ts"
import { Registry } from "#runtime/registry/Registry.ts"
import { describeCause } from "#runtime/untrusted.ts"

export class SetupError extends Data.TaggedError("SetupError")<{ readonly message: string }> {}

export interface Loaded<A> extends Definition {
  readonly value: A
}

export type Side = "a" | "b"

// Messages section 4 and Agents section 1.3: a stored role is a side's perspective, user for B and assistant for A.
export const roleOf = (side: Side) => (side === "a" ? "assistant" : "user")

export interface FunctionTool {
  readonly description: string
  readonly args: ToolArgs | null
  readonly execute: (state: ThreadState, args?: unknown) => Promise<unknown>
  readonly variables?: ReadonlyArray<VariableDefinition>
  readonly uses?: ReadonlyArray<string> | null
  readonly progressArgument?: string
}

// Design note section 4: the runtime's three lifecycle tools. A request offers them from the side's current flags, so
// they are never entries of a prompt's prepared tool map. caller says whose view the call uses (rule 11).
const LIFECYCLE_NAMES = ["subagents", "subagent_create", "subagent_message"] as const
export type LifecycleName = (typeof LIFECYCLE_NAMES)[number]
export const isLifecycleName = (name: string): name is LifecycleName =>
  (LIFECYCLE_NAMES as ReadonlyArray<string>).includes(name)
export interface LifecycleTool {
  readonly kind: "lifecycle"
  readonly name: LifecycleName
  readonly caller: "model" | "code"
}

export interface Relationship {
  readonly name: string
  readonly declared: SubagentRelationship
}

// Design note rule 6: a relationship is named by its as, or by the unqualified part of its agent. A definition is user
// data, so a hole or a malformed entry declares nothing.
export const relationshipsOf = (config: AgentDefinition["sideA"] | undefined): ReadonlyArray<Relationship> => {
  const declared: ReadonlyArray<unknown> =
    config === undefined || config.human ? [] : Array.from(config.subagents ?? [])
  return declared.flatMap((entry) =>
    Predicate.isObject(entry) && typeof entry.agent === "string"
      ? [
          {
            name: typeof entry.as === "string" ? entry.as : parseQualifiedName(entry.agent)[1],
            declared: entry as unknown as SubagentRelationship,
          },
        ]
      : [],
  )
}

type Defined = Loaded<FunctionTool> | Loaded<PromptDefinition> | Loaded<AgentDefinition>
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

export interface PromptSideValue extends SideIdentity {
  readonly kind: "prompt"
  readonly agent: Loaded<AgentDefinition>
  readonly config: PromptSide
  readonly entryEnv?: PromptToolConfig["env"]
  readonly prompt: Loaded<PromptDefinition>
  readonly model: Loaded<ModelDefinition>
  readonly tools: ReadonlyMap<string, ExposedTool>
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

// What learning a prompt side's secrets reads. A prepared side is one, and so is the declaration that classification
// reads without preparing the side, whose model or tools may not resolve (design note rule C4, review finding 3).
export interface DeclaredTurn {
  readonly kind: "prompt"
  readonly agent: Loaded<AgentDefinition>
  readonly entryEnv?: PromptToolConfig["env"]
  readonly prompt: Loaded<PromptDefinition>
  readonly model: Loaded<ModelDefinition> | undefined
  readonly tools: ReadonlyMap<string, Pick<ExposedTool, "tool" | "entry">>
}

export type AutomatedSide = PromptSideValue | HandlerSideValue

export type SideValue = AutomatedSide | (SideIdentity & { readonly kind: "human"; readonly config: HumanSide })

export interface AgentSides {
  readonly agent: Loaded<AgentDefinition>
  readonly a: SideValue
  readonly b: SideValue
}

export const otherSide = (side: Side): Side => (side === "a" ? "b" : "a")

export const isFunctionTool = (definition: Definition | undefined): definition is Loaded<FunctionTool> => {
  const value = definition?.value
  return (
    Predicate.isObject(value) &&
    typeof value.execute === "function" &&
    typeof value.description === "string" &&
    (value.args === null ||
      value.args === undefined ||
      (Predicate.isObject(value.args) && typeof value.args.safeParseAsync === "function"))
  )
}

type Values = Record<Kind, unknown> & {
  agent: AgentDefinition
  prompt: PromptDefinition
  model: ModelDefinition
  handler: HandlerDefinition
}

export const lookup = Effect.fn("lookup")(function* <K extends Kind>(
  kind: K,
  name: string,
  from: Definition | undefined,
) {
  const registry = yield* Registry
  const resolution = registry.resolve(kind, name, from === undefined ? { type: "global" } : namespaceOf(from))
  if (resolution._tag !== "Found" || !Object.hasOwn(resolution.definition, "value")) return undefined
  return resolution.definition as Loaded<Values[K]> & { readonly kind: K }
})

export const lookupCallable = Effect.fnUntraced(function* (name: string, from?: Definition) {
  const tool = yield* lookup("tool", name, from)
  return isFunctionTool(tool) ? tool : ((yield* lookup("prompt", name, from)) ?? (yield* lookup("agent", name, from)))
})

export const isAgentTool = (tool: Definition): tool is Loaded<AgentDefinition> =>
  tool.kind === "agent" && Object.hasOwn(tool, "value")

function handoffProblem(source: AgentDefinition, target: Loaded<AgentDefinition>) {
  if (target.value.exposeAsTool !== true) return `Agent ${target.qualifiedName} does not set exposeAsTool`
  if (
    !(
      (source.sideA?.human === true && target.value.sideA?.human === true) ||
      (source.sideB?.human === true && target.value.sideB?.human === true)
    )
  )
    return `Handoff to ${target.qualifiedName} needs a matching human side`
}

const handoffPrompt = Effect.fnUntraced(function* (target: Loaded<AgentDefinition>) {
  const side = target.value.sideA?.human ? target.value.sideB : target.value.sideA
  if (typeof side?.prompt === "string") return yield* lookup("prompt", side.prompt, target)
})

// Durable owners and admitted queue entries were resolved at their original visibility boundary.
export const assignedAgent = Effect.fnUntraced(function* (name: string) {
  const [packageId] = parseQualifiedName(name)
  const registry = yield* Registry
  const match = registry.resolve("agent", name, packageId ? { type: "packed", packageId } : { type: "global" })
  if (match._tag === "Found" && Object.hasOwn(match.definition, "value"))
    return match.definition as Loaded<AgentDefinition>
})

export const handoffFromThread = Effect.fnUntraced(function* (
  ownerName: string,
  source: Loaded<AgentDefinition> | undefined,
  target: Loaded<AgentDefinition>,
) {
  const owner = source?.qualifiedName === ownerName ? source : yield* assignedAgent(ownerName)
  if (!owner) return "Handoff needs an assigned agent"
  return handoffProblem(owner.value, target) ?? (source && handoffProblem(source.value, target))
})

const hasBacking = (side: AgentDefinition["sideA"] | undefined) =>
  side && (side.human === true || typeof side.prompt === "string" || typeof side.handler === "string")

export const loadAgent = Effect.fn("loadAgent")(function* (agentName: string, assigned = false) {
  const agent = assigned ? yield* assignedAgent(agentName) : yield* lookup("agent", agentName, undefined)
  if (agent === undefined) return yield* new SetupError({ message: `No agent named ${agentName} is defined` })
  for (const side of [agent.value.sideA, agent.value.sideB]) {
    if (!hasBacking(side))
      return yield* new SetupError({ message: `Agent ${agentName} must define a backing for both sides` })
  }
  if (agent.value.sideA.human && agent.value.sideB.human)
    return yield* new SetupError({ message: `Agent ${agentName} needs an automated side` })
  return agent
})

// A sender speaks as the human, or from B's perspective to start an automated exchange.
export const senderSide = (agent: Loaded<AgentDefinition>): Side => (agent.value.sideA.human ? "a" : "b")

const parametersOf = (args: ToolArgs | null): Record<string, unknown> => {
  if (args === null) return { type: "object", properties: {} }
  const { $schema: _, ...schema } = args.toJSONSchema({ io: "input" })
  return schema
}

const exposedTools = Effect.fn("exposedTools")(function* (
  prompt: Loaded<PromptDefinition>,
  model: Loaded<ModelDefinition>,
  agent: Loaded<AgentDefinition>,
) {
  const tools = new Map<string, ExposedTool>()
  for (const entry of prompt.value.tools ?? []) {
    const name = typeof entry === "string" ? entry : entry.name
    const tool = yield* lookupCallable(name, prompt)
    if (!tool) {
      const other = (model.value.providerTools ?? []).includes(name) ? "a provider tool" : undefined
      return yield* new SetupError({
        message:
          other === undefined
            ? `Prompt ${prompt.qualifiedName} lists tool ${name}, which is not a defined tool or prompt`
            : `Prompt ${prompt.qualifiedName} lists ${name}, which is ${other}. Spindle does not run provider tools.`,
      })
    }
    if (tools.has(tool.name))
      return yield* new SetupError({
        message: `Prompt ${prompt.qualifiedName} lists two tools named ${tool.name}`,
      })
    const problem = isAgentTool(tool) && handoffProblem(agent.value, tool)
    if (problem) return yield* new SetupError({ message: problem })
    const schema = isFunctionTool(tool)
      ? tool.value.args
      : isAgentTool(tool)
        ? (yield* handoffPrompt(tool))?.value.requiredSchema
        : tool.value.requiredSchema
    const parameters = yield* Effect.try({
      try: () => parametersOf(schema ?? null),
      catch: (cause) =>
        new SetupError({
          message: `The arguments of tool ${tool.qualifiedName} have no JSON Schema form: ${describeCause(cause)}`,
        }),
    })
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
    if (!binding) continue
    const target = yield* lookupCallable(typeof binding === "string" ? binding : binding.name, agent)
    const offered = [...tools.values()].find((tool) => tool.tool === target)
    if (!offered && key !== "stopTool") delete resolved[key]
    else if (offered && key === "stopTool") resolved.stopTool = offered.name
    else if (offered && key !== "stopTool" && typeof binding !== "string")
      resolved[key] = { ...binding, name: offered.name }
  }
  return resolved
})

// The definitions alone decide this. A side that declares a relationship offers lifecycle tools by its flags at run
// time, so its request checks them (assembleRequest). Callers check it after learning the prompt's secrets, so a
// prompt that fails it still masks its secret defaults.
export const requiredToolsProblem = (turn: PromptSideValue) =>
  turn.prompt.value.toolChoice === "required" && turn.tools.size === 0 && relationshipsOf(turn.config).length === 0
    ? new SetupError({ message: `Prompt ${turn.prompt.qualifiedName} sets toolChoice to required but lists no tools` })
    : undefined

export const prepareSideValue = Effect.fn("prepareSideValue")(function* (
  agent: Loaded<AgentDefinition>,
  side: Side,
  entryEnv?: PromptToolConfig["env"],
) {
  const config = side === "a" ? agent.value.sideA : agent.value.sideB
  if (!hasBacking(config))
    return yield* new SetupError({ message: `Agent ${agent.qualifiedName} must define a backing for both sides` })
  const role = roleOf(side)
  if (config.human) return { kind: "human", side, role, config } as const
  if (config.handler !== undefined) {
    const handler = yield* lookup("handler", config.handler, agent)
    if (!handler)
      return yield* new SetupError({
        message: `Agent ${agent.qualifiedName} names handler ${config.handler}, which is not defined`,
      })
    if (!isHandler(handler.value) || typeof handler.value.execute !== "function")
      return yield* new SetupError({
        message: `Agent ${agent.qualifiedName} needs a handler defined with defineHandler() for ${config.handler}`,
      })
    return { kind: "handler", agent, side, role, config, handler, entryEnv } satisfies HandlerSideValue
  }
  const prompt = yield* lookup("prompt", config.prompt, agent)
  if (prompt === undefined)
    return yield* new SetupError({
      message: `Agent ${agent.qualifiedName} names prompt ${config.prompt}, which is not defined`,
    })
  return yield* preparePrompt(agent, side, config, prompt, entryEnv)
})

export const preparePrompt = Effect.fnUntraced(function* (
  agent: Loaded<AgentDefinition>,
  side: Side,
  config: PromptSide,
  prompt: Loaded<PromptDefinition>,
  entryEnv?: PromptToolConfig["env"],
) {
  const role = roleOf(side)
  const model = yield* lookup("model", prompt.value.model, prompt)
  if (model === undefined)
    return yield* new SetupError({
      message: `Prompt ${prompt.qualifiedName} names model ${prompt.value.model}, which is not defined`,
    })
  const tools = yield* exposedTools(prompt, model, agent)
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
  } satisfies PromptSideValue
})
