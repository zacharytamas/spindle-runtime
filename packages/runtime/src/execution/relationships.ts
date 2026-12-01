import type { AgentDefinition, ProviderTool, SubagentRelationship, ToolArgs } from "@standardagents/spec"
import { parseQualifiedName } from "@standardagents/spec"
import { Effect, Predicate } from "effect"
import type { Execution } from "#runtime/execution/Execution.ts"
import { type EnvScope, flagEnabled, type Secrets } from "#runtime/execution/env.ts"
import { scopeFor, type ToolEnvironment } from "#runtime/execution/tools.ts"
import { assignedAgent, type Loaded, lookup, type PromptSideValue, type Side } from "#runtime/execution/turn.ts"

// Design note sections 3 and 4: what a side declares, what a caller may see of it, and what a request offers. Nothing
// here writes, so the request assembly, ThreadState, and thread creation can all read it.
type SideConfig = AgentDefinition["sideA"]

interface Relationship {
  readonly name: string
  readonly declared: SubagentRelationship
}

// Design note rule 6: a relationship is named by its as, or by the unqualified part of its agent. A definition is user
// data, so a hole or a malformed entry declares nothing.
const relationshipsOf = (config: SideConfig | undefined): ReadonlyArray<Relationship> => {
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

interface Caller {
  readonly side: Side
  readonly config: SideConfig
  readonly scope: EnvScope
}

// Rule 11: a call belongs to the calling turn's side, or, for a hook or a direct call, to the run's current side.
const callerOf = (turn: ToolEnvironment, run: Execution | undefined): Caller => {
  if (turn.kind !== "agent") return { side: turn.side, config: turn.config, scope: scopeFor(turn, undefined) }
  const agent = turn.agent.value
  const side = run?.directSide ?? run?.currentSide ?? (agent.sideA.human ? "b" : "a")
  return { side, config: side === "a" ? agent.sideA : agent.sideB, scope: scopeFor(turn, undefined) }
}

// Whether a lifecycle name reaches the lifecycle tools for code on this turn: the side declares any relationship.
export const declaresRelationships = (turn: ToolEnvironment, run: Execution | undefined) =>
  relationshipsOf(callerOf(turn, run).config).length > 0

// At rest no side is active, so a queued lifecycle call is accepted when either side declares a relationship, and the
// owning side's view decides it when the call runs.
export const agentDeclares = (agentId: string) =>
  Effect.map(
    assignedAgent(agentId),
    (agent) =>
      agent !== undefined && relationshipsOf(agent.value.sideA).length + relationshipsOf(agent.value.sideB).length > 0,
  )

// Rules 7, 8, and 9: the relationships a caller may see, read from the flags at the moment of use.
const viewOf = Effect.fnUntraced(function* (caller: Caller, secrets: Secrets, model: boolean) {
  const view: Array<Relationship> = []
  for (const relationship of relationshipsOf(caller.config)) {
    if (model && relationship.declared.hidden === true) continue
    const flag = relationship.declared.optional
    if (typeof flag === "string" && !(yield* flagEnabled(caller.scope, flag, secrets))) continue
    view.push(relationship)
  }
  return view
})

// A call's side and its view (rule 11): the model's view leaves out hidden relationships, and code's does not.
export const callerView = Effect.fnUntraced(function* (
  turn: ToolEnvironment,
  run: Execution | undefined,
  secrets: Secrets,
  model: boolean,
) {
  const caller = callerOf(turn, run)
  return { side: caller.side, view: yield* viewOf(caller, secrets, model) }
})

export const modelView = (turn: ToolEnvironment, run: Execution | undefined, secrets: Secrets) =>
  Effect.map(callerView(turn, run, secrets, true), (caller) => caller.view)

export const sideASchema = Effect.fnUntraced(function* (child: Loaded<AgentDefinition>) {
  const side = child.value.sideA
  if (side === undefined || typeof side.prompt !== "string") return undefined
  return (yield* lookup("prompt", side.prompt, child))?.value.requiredSchema
})

const schemaText = (schema: ToolArgs) => {
  try {
    const { $schema: _, ...rest } = schema.toJSONSchema({ io: "input" })
    return JSON.stringify(rest)
  } catch {
    return undefined
  }
}

// Agents section 6: the parent model reads a relationship's description, else the child's tool description.
export const descriptionOf = (declared: SubagentRelationship, child: Loaded<AgentDefinition> | undefined) =>
  declared.description ?? child?.value.toolDescription ?? child?.value.description ?? ""

const describeRelationship = Effect.fnUntraced(function* (relationship: Relationship, from: Loaded<AgentDefinition>) {
  const child = yield* lookup("agent", relationship.declared.agent, from)
  const schema = child === undefined ? undefined : yield* sideASchema(child)
  const args = schema === undefined ? undefined : schemaText(schema)
  return `- ${relationship.name}: ${descriptionOf(relationship.declared, child)}.${args ? ` Arguments: ${args}` : ""}`
})

const providerTool = (name: string, description: string, parameters: Record<string, unknown>): ProviderTool => ({
  type: "function",
  function: { name, description, parameters },
})

// Rule 9: computed for each request from the side's current flags. No view, no lifecycle tools.
export const lifecycleDefinitions = Effect.fnUntraced(function* (turn: PromptSideValue, secrets: Secrets) {
  const view = yield* modelView(turn, undefined, secrets)
  if (view.length === 0) return []
  const lines: Array<string> = []
  for (const relationship of view) lines.push(yield* describeRelationship(relationship, turn.agent))
  const agent = { type: "string", enum: view.map((relationship) => relationship.name) }
  return [
    providerTool(
      "subagents",
      "List this thread's child agents with their references and status. Call it before subagent_create, so an existing child is reused rather than duplicated.",
      { type: "object", properties: {}, additionalProperties: false },
    ),
    providerTool(
      "subagent_create",
      [
        "Create a child agent. Call subagents first. The agent argument names one of these relationships.",
        ...lines,
      ].join("\n"),
      {
        type: "object",
        properties: { agent, name: { type: "string", minLength: 1 }, arguments: { type: "object" } },
        required: ["agent", "name"],
        additionalProperties: false,
      },
    ),
    providerTool("subagent_message", "Send a message to an existing child agent by its reference.", {
      type: "object",
      properties: {
        agent,
        reference: { type: "string" },
        content: { type: "string" },
        attachments: { type: "array", items: { type: "string" } },
      },
      required: ["agent", "reference", "content"],
      additionalProperties: false,
    }),
  ]
})

export const notAvailable = (what: string, arrival: string) =>
  `${what} is not available in this version of Spindle. It arrives with ${arrival}.`

// Rule 20: options a later pull request builds are refused before anything is written.
export const deferredOption = (declared: SubagentRelationship) =>
  declared.blocking === true
    ? notAvailable("A subagent relationship with blocking: true", "M3b-3")
    : (declared.scopedEnv?.length ?? 0) > 0
      ? notAvailable("A subagent relationship with scopedEnv", "M3b-4")
      : declared.initAttachmentsProperty !== undefined
        ? notAvailable("A subagent relationship with initAttachmentsProperty", "M3b-4")
        : undefined

// An agent's immediate relationship, with its optional flag resolved on the agent's env and the instance env.
export const hasImmediate = Effect.fnUntraced(function* (agent: Loaded<AgentDefinition>, secrets: Secrets) {
  const scope: EnvScope = { agent: agent.value.env, toolEntry: undefined, prompt: undefined }
  for (const config of [agent.value.sideA, agent.value.sideB])
    for (const { declared } of relationshipsOf(config)) {
      if (!declared.immediate) continue
      if (typeof declared.optional !== "string" || (yield* flagEnabled(scope, declared.optional, secrets))) return true
    }
  return false
})

export const immediateRefusal = notAvailable("An agent with an immediate subagent relationship", "M3b-4")
