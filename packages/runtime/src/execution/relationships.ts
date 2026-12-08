import type { AgentDefinition, ProviderTool, SubagentRelationship, ToolArgs } from "@standardagents/spec"
import { Effect } from "effect"
import { flagEnabled } from "#runtime/execution/env.ts"
import type { EnvScope, Secrets } from "#runtime/execution/env.ts"
import type { Execution } from "#runtime/execution/Execution.ts"
import { scopeFor } from "#runtime/execution/tools.ts"
import type { ToolEnvironment } from "#runtime/execution/tools.ts"
import { assignedAgent, lookup, relationshipsOf } from "#runtime/execution/turn.ts"
import type { Loaded, PromptSideValue, Relationship, Side } from "#runtime/execution/turn.ts"
import type { Thread } from "#runtime/store/model.ts"
import { SubagentStore } from "#runtime/store/SubagentStore.ts"

// Design note sections 3 and 4: what a side declares, what a caller may see of it, and what a request offers. Nothing
// here writes, so the request assembly, ThreadState, and thread creation can all read it.
type SideConfig = AgentDefinition["sideA"]

interface Caller {
  readonly side: Side
  readonly config: SideConfig
  readonly scope: EnvScope
}

// Rule 11: a call belongs to the calling turn's side, or, for a hook or a direct call, to the run's current side.
const callerOf = (turn: ToolEnvironment, run: Execution | undefined): Caller => {
  if (turn.kind !== "agent") {
    return { side: turn.side, config: turn.config, scope: scopeFor(turn, undefined) }
  }
  const agent = turn.agent.value
  const side = run?.directSide ?? run?.currentSide ?? (agent.sideA.human ? "b" : "a")
  return { side, config: side === "a" ? agent.sideA : agent.sideB, scope: scopeFor(turn, undefined) }
}

// Brief section 9: code inside a nested prompt has the view that its owning side's code has.
const sideOf = (turn: ToolEnvironment) => (turn.kind === "prompt" && turn.owner ? turn.owner : turn)

// The side whose code view a call from this turn has.
export const callerSide = (turn: ToolEnvironment, run: Execution | undefined) => callerOf(sideOf(turn), run).side

// Whether a lifecycle name reaches the lifecycle tools for code on this turn: the side declares any relationship.
export const declaresRelationships = (turn: ToolEnvironment, run: Execution | undefined) =>
  relationshipsOf(callerOf(sideOf(turn), run).config).length > 0

// At rest no side is active, so a queued lifecycle call is accepted when either side declares a relationship, and the
// owning side's view decides it when the call runs.
export const agentDeclares = (agentId: string) =>
  Effect.map(
    assignedAgent(agentId),
    (agent) =>
      agent !== undefined && relationshipsOf(agent.value.sideA).length + relationshipsOf(agent.value.sideB).length > 0
  )

// Rules 7, 8, and 9: the relationships a caller may see, read from the flags at the moment of use.
const viewOf = Effect.fnUntraced(function* viewOf(caller: Caller, secrets: Secrets, model: boolean) {
  const view: Relationship[] = []
  for (const relationship of relationshipsOf(caller.config)) {
    if (model && relationship.declared.hidden === true) {
      continue
    }
    const flag = relationship.declared.optional
    if (typeof flag === "string" && !(yield* flagEnabled(caller.scope, flag, secrets))) {
      continue
    }
    view.push(relationship)
  }
  return view
})

// A call's side and its view (rule 11): the model's view leaves out hidden relationships, and code's does not. A nested
// prompt's model sees its own empty config, and its code sees the owning side's.
export const callerView = Effect.fnUntraced(function* callerView(
  turn: ToolEnvironment,
  run: Execution | undefined,
  secrets: Secrets,
  model: boolean
) {
  const caller = callerOf(model ? turn : sideOf(turn), run)
  return { side: caller.side, view: yield* viewOf(caller, secrets, model) }
})

export const modelView = (turn: ToolEnvironment, run: Execution | undefined, secrets: Secrets) =>
  Effect.map(callerView(turn, run, secrets, true), (caller) => caller.view)

export const sideASchema = Effect.fnUntraced(function* sideASchema(child: Loaded<AgentDefinition>) {
  const side = child.value.sideA
  if (side === undefined || typeof side.prompt !== "string") {
    return undefined
  }
  return (yield* lookup("prompt", side.prompt, child))?.value.requiredSchema
})

// R2 and review finding 4: an immediate child's empty creation payload never passed side A's schema, as a create's did.
export const bornImmediate = Effect.fnUntraced(function* bornImmediate({
  id,
  parentId,
}: Pick<Thread, "id" | "parentId">) {
  if (parentId === null) {
    return false
  }
  const row = yield* (yield* SubagentStore).get(parentId, id)
  return row !== undefined && row.spawn_group_id !== null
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

const describeRelationship = Effect.fnUntraced(function* describeRelationship(
  relationship: Relationship,
  from: Loaded<AgentDefinition>
) {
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
export const lifecycleDefinitions = Effect.fnUntraced(function* lifecycleDefinitions(
  turn: PromptSideValue,
  secrets: Secrets
) {
  const view = yield* modelView(turn, undefined, secrets)
  if (view.length === 0) {
    return []
  }
  const lines: string[] = []
  for (const relationship of view) {
    lines.push(yield* describeRelationship(relationship, turn.agent))
  }
  const agent = { type: "string", enum: view.map((relationship) => relationship.name) }
  return [
    providerTool(
      "subagents",
      "List this thread's child agents with their references and status. Call it before subagent_create, so an existing child is reused rather than duplicated.",
      { type: "object", properties: {}, additionalProperties: false }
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
      }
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
