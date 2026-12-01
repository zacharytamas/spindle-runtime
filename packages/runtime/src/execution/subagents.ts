import type {
  AgentDefinition,
  ProviderTool,
  SubagentRegistryEntry,
  SubagentRelationship,
  ToolArgs,
} from "@standardagents/spec"
import { parseQualifiedName } from "@standardagents/spec"
import { Context, Effect, Predicate, Result } from "effect"
import type { SqlError } from "effect/sql/SqlError"
import { z } from "zod"
import type { Execution, ExecutionWork } from "#runtime/execution/Execution.ts"
import { type EnvScope, flagEnabled, loadThreadSecrets, newSecrets, type Secrets } from "#runtime/execution/env.ts"
import { makeHistory } from "#runtime/execution/history.ts"
import { agentHooks, countHooks, observeHooks, strictHooks } from "#runtime/execution/hooks.ts"
import { redactor } from "#runtime/execution/redact.ts"
import { learnRegistrySecrets } from "#runtime/execution/registry-secrets.ts"
import type { ExecutionOptions } from "#runtime/execution/step.ts"
import type { Bridge, StateContext, ThreadControl } from "#runtime/execution/thread-state.ts"
import { makeToolScope } from "#runtime/execution/tool-scope.ts"
import {
  describe,
  scopeFor,
  type ToolContext,
  type ToolEnvironment,
  type ToolOutcome,
  toolFailure,
} from "#runtime/execution/tools.ts"
import { relayedState } from "#runtime/execution/trigger.ts"
import {
  assignedAgent,
  type LifecycleTool,
  type Loaded,
  loadAgent,
  lookup,
  type PromptSideValue,
  SetupError,
  type Side,
} from "#runtime/execution/turn.ts"
import type { Registry } from "#runtime/registry/Registry.ts"
import { toJson } from "#runtime/store/json.ts"
import {
  type Chain,
  type FlowEnded,
  invalid,
  originFlow,
  type Thread,
  type ThreadNotFound,
  type ThreadTerminated,
  type WriteOrigin,
} from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { SubagentMaxInstances, type SubagentRow, SubagentStore, statusOf } from "#runtime/store/SubagentStore.ts"
import type { Stores } from "#runtime/store/sqlite.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"

type SideConfig = AgentDefinition["sideA"]

export interface Relationship {
  readonly name: string
  readonly declared: SubagentRelationship
}

// Design note rule 6: a relationship is named by its as, or by the unqualified part of its agent. A definition is user
// data, so a hole or a malformed entry declares nothing.
export const relationshipsOf = (config: SideConfig | undefined): ReadonlyArray<Relationship> => {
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

export const modelView = (turn: ToolEnvironment, run: Execution | undefined, secrets: Secrets) =>
  viewOf(callerOf(turn, run), secrets, true)

const sideASchema = Effect.fnUntraced(function* (child: Loaded<AgentDefinition>) {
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
const descriptionOf = (declared: SubagentRelationship, child: Loaded<AgentDefinition> | undefined) =>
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
const deferredOption = (declared: SubagentRelationship) =>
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

interface LifecycleCall {
  readonly context: ToolContext
  readonly caller: Caller
  readonly view: ReadonlyArray<Relationship>
  readonly origin: WriteOrigin
}

const success = (value: unknown): ToolOutcome => ({
  originalStatus: "success",
  result: { status: "success", result: JSON.stringify(value) },
})

const errorResult = (error: string, code: string, data: Record<string, unknown>): ToolOutcome => ({
  originalStatus: "error",
  result: { status: "error", error, error_code: code, error_data: data },
})

// The input is user data. One JSON copy reads every field once, and only the copy is checked.
const inputOf = <A>(schema: z.ZodType<A>, tool: string, input: unknown): Result.Result<A, ToolOutcome> => {
  const plain = toJson(input === undefined ? {} : input)
  if (typeof plain !== "string") return Result.fail(toolFailure(`The arguments for ${tool} must be plain JSON data`))
  const parsed = schema.safeParse(JSON.parse(plain))
  if (parsed.success) return Result.succeed(parsed.data)
  const issues = parsed.error.issues
    .map((issue) => `${issue.path.length === 0 ? "(arguments)" : issue.path.map(String).join(".")}: ${issue.message}`)
    .join("; ")
  return Result.fail(toolFailure(`The arguments for ${tool} do not match its schema. ${issues}`))
}

const createInput = z.object({
  agent: z.string(),
  name: z.string().min(1),
  arguments: z.record(z.string(), z.unknown()).optional(),
})
const messageInput = z.object({
  agent: z.string(),
  reference: z.string(),
  content: z.string(),
  attachments: z.array(z.string()).optional(),
})

// Rule 10: a name outside the caller's view creates and reaches nothing.
const inView = (call: LifecycleCall, name: string) => {
  const found = call.view.find((relationship) => relationship.name === name)
  if (found) return Result.succeed(found)
  const names = call.view.map((relationship) => relationship.name).join(", ") || "none"
  return Result.fail(toolFailure(`${name} is not a relationship this side can use. It can use ${names}.`))
}

const valueAt = (value: unknown, path: ReadonlyArray<PropertyKey>) => {
  let current = value
  for (const key of path)
    current = Predicate.isObject(current) ? (current as Record<PropertyKey, unknown>)[key] : undefined
  return current
}

// Rule 13: arguments are checked against the child's side A requiredSchema when the call runs.
const checkArguments = Effect.fnUntraced(function* (
  child: Loaded<AgentDefinition>,
  name: string,
  args: Record<string, unknown>,
) {
  const schema = yield* sideASchema(child)
  if (schema === undefined) return undefined
  const parsed = yield* Effect.result(
    Effect.tryPromise({ try: () => schema.safeParseAsync(structuredClone(args)), catch: describe }),
  )
  if (Result.isFailure(parsed))
    return toolFailure(`Validating the arguments for relationship ${name} threw: ${parsed.failure}`)
  if (parsed.success.success) return undefined
  const missing: Array<string> = []
  const invalid: Array<string> = []
  for (const issue of parsed.success.error.issues)
    (valueAt(args, issue.path) === undefined ? missing : invalid).push(issue.path.map(String).join("."))
  return errorResult(
    `The arguments for relationship ${name} do not match the requiredSchema of its side A prompt.`,
    "subagent_arguments_required",
    { missing, invalid },
  )
})

const chainOf = (origin: WriteOrigin): Chain => (origin.kind === "handle" ? (origin.chain ?? []) : [])

const maxInstancesResult = (error: SubagentMaxInstances) => {
  const live = error.references.length
  return errorResult(
    `Relationship ${error.relationship} allows ${error.maxInstances} live ${error.maxInstances === 1 ? "instance" : "instances"}. ${error.references.join(", ")} ${live === 1 ? "is" : "are"} live. Call subagent_message with one of these references to continue it.`,
    "subagent_max_instances",
    { maxInstances: error.maxInstances, references: [...error.references] },
  )
}

type Lost = FlowEnded | ThreadTerminated | ThreadNotFound | SqlError
const lost = new Set(["FlowEnded", "ThreadTerminated", "ThreadNotFound", "SqlError"])
const isLost = (error: { readonly _tag: string }): error is Lost => lost.has(error._tag)

// A write that the parent's origin no longer allows fails the step that made it, as a handoff does. A refusal of the
// write itself is the call's error result.
const refused = (
  context: ToolContext,
  error: { readonly _tag: string; readonly message: string },
): Effect.Effect<ToolOutcome | undefined, Lost> => {
  if (error instanceof SubagentMaxInstances) return Effect.succeed(maxInstancesResult(error))
  if (error._tag === "HandleExpired") return Effect.undefined
  if (!isLost(error)) return Effect.succeed(toolFailure(error.message))
  context.execution.failPrompt(error)
  return Effect.fail(error)
}

// Rule 19: the hook's child handle relays through the creating call's origin until the hooks have run.
const afterCreated = Effect.fnUntraced(
  function* (call: LifecycleCall, reference: string) {
    const { context, origin } = call
    if (countHooks(context.hooks, "after_subagent_created") === 0) return
    let done = false
    const expired = () => done || (origin.kind === "handle" && origin.expired())
    const link = {
      threadId: context.thread.id,
      origin: { kind: "handle", flowId: originFlow(origin), terminated: null, expired } as const,
    }
    const target = yield* (yield* ThreadStore).getThread(reference)
    const handle = yield* relayedState(
      target,
      [...chainOf(origin), link],
      context.control.of(reference),
      context.thread.id,
    )
    yield* observeHooks(context.hooks, "after_subagent_created", [handle], { shared: true }).pipe(
      Effect.ensuring(Effect.sync(() => (done = true))),
    )
  },
  Effect.catch((error) => Effect.logWarning(`Spindle could not run after_subagent_created: ${error.message}`)),
)

// Rule 17: one fenced transaction writes the child, then this process claims it and the parent's hooks run.
const commitChild = Effect.fnUntraced(function* (
  call: LifecycleCall,
  relationship: Relationship,
  child: Loaded<AgentDefinition>,
  name: string,
  args: Record<string, unknown>,
) {
  const { context, origin } = call
  const { declared } = relationship
  const redact = redactor(context.secrets.values)
  const label = declared.initAgentNameProperty === undefined ? undefined : args[declared.initAgentNameProperty]
  const first = declared.initUserMessageProperty === undefined ? undefined : args[declared.initUserMessageProperty]
  const created = yield* Effect.result(
    (yield* SubagentStore).create(
      context.thread.id,
      {
        side: call.caller.side,
        relationship: relationship.name,
        agentId: child.qualifiedName,
        title: typeof child.value.title === "string" ? child.value.title : null,
        description: descriptionOf(declared, child),
        blocking: 0,
        threadName: redact(typeof label === "string" && label !== "" ? label : name),
        parentCommunication: declared.parentCommunication ?? "implicit",
        maxInstances: declared.maxInstances ?? Number.POSITIVE_INFINITY,
        creationArguments: args,
        firstMessage: {
          role: "user",
          content: redact(typeof first === "string" ? first : JSON.stringify(args)),
          metadata: { forwarded_from: context.thread.id },
        },
      },
      origin,
    ),
  )
  if (Result.isFailure(created)) return yield* refused(context, created.failure)
  const { reference } = created.success
  yield* context.control.of(reference).wake
  yield* afterCreated(call, reference)
  return success({ reference, relationship: relationship.name, status: "running" })
})

const createChild = Effect.fnUntraced(function* (call: LifecycleCall, input: unknown) {
  const parsed = inputOf(createInput, "subagent_create", input)
  if (Result.isFailure(parsed)) return parsed.failure
  const relationship = inView(call, parsed.success.agent)
  if (Result.isFailure(relationship)) return relationship.failure
  const deferred = deferredOption(relationship.success.declared)
  if (deferred !== undefined) return toolFailure(deferred)
  const child = yield* lookup("agent", relationship.success.declared.agent, call.context.turn.agent)
  if (child === undefined) return toolFailure(`No agent named ${relationship.success.declared.agent} is defined`)
  if (yield* hasImmediate(child, newSecrets())) return toolFailure(immediateRefusal)
  const args = parsed.success.arguments ?? {}
  const problem = yield* checkArguments(child, relationship.success.name, args)
  if (problem !== undefined) return problem
  return yield* commitChild(call, relationship.success, child, parsed.success.name, args)
})

// Rule 14: a user message to a child of the named relationship, admitted with a wake through the caller's chain.
const messageChild = Effect.fnUntraced(function* (call: LifecycleCall, input: unknown) {
  const { context, origin } = call
  const parsed = inputOf(messageInput, "subagent_message", input)
  if (Result.isFailure(parsed)) return parsed.failure
  const relationship = inView(call, parsed.success.agent)
  if (Result.isFailure(relationship)) return relationship.failure
  if ((parsed.success.attachments ?? []).length > 0)
    return toolFailure(notAvailable("subagent_message with attachments", "M3b-4"))
  const { reference, content } = parsed.success
  const registry = yield* SubagentStore
  const row = yield* registry.get(context.thread.id, reference)
  if (row?.relationship !== relationship.success.name)
    return toolFailure(
      `No child of this thread with reference ${reference} was created under relationship ${relationship.success.name}.`,
    )
  const relayed: WriteOrigin = {
    kind: "handle",
    flowId: null,
    terminated: null,
    expired: () => false,
    chain: [...chainOf(origin), { threadId: context.thread.id, origin }],
  }
  const message = { role: "user" as const, content, metadata: { forwarded_from: context.thread.id } }
  const admitted = yield* Effect.result(
    context.control.of(reference).queueMessage(message, context.secrets, relayed, true),
  )
  // A terminated child refuses the entry, which is this call's error and not the parent's.
  if (Result.isFailure(admitted))
    return admitted.failure._tag === "ThreadTerminated"
      ? toolFailure(admitted.failure.message)
      : yield* refused(context, admitted.failure)
  const after = yield* registry.get(context.thread.id, reference)
  return success({ reference, relationship: relationship.success.name, status: after ? statusOf(after) : "running" })
})

// Rule 12: the caller's view of the registry, in creation order.
const listChildren = Effect.fnUntraced(function* (call: LifecycleCall) {
  const names = new Set(call.view.map((relationship) => relationship.name))
  const rows = yield* (yield* SubagentStore).list(call.context.thread.id)
  return success(
    rows
      .filter((row) => names.has(row.relationship))
      .map((row) => ({
        reference: row.reference,
        relationship: row.relationship,
        agent: row.agent,
        name: row.thread_name,
        status: statusOf(row),
        statusText: row.status_text,
        initialArguments: row.creation_arguments === null ? null : JSON.parse(row.creation_arguments),
        createdAt: row.created_at,
      })),
  )
})

export const runLifecycle = Effect.fnUntraced(function* (
  context: ToolContext,
  tool: LifecycleTool,
  input: unknown,
  origin: WriteOrigin,
) {
  const caller = callerOf(context.turn, context.execution)
  const view = yield* viewOf(caller, context.secrets, tool.caller === "model")
  const call = { context, caller, view, origin }
  if (tool.name === "subagents") return yield* listChildren(call)
  if (tool.name === "subagent_create") return yield* createChild(call, input)
  return yield* messageChild(call, input)
})

// Rule 25: one registry entry of ThreadState.children.
export const registryEntry = (row: SubagentRow): SubagentRegistryEntry & { readonly statusText: string | null } => ({
  reference: row.reference,
  relationship: row.relationship,
  name: row.agent,
  ...(row.title === null ? {} : { title: row.title }),
  description: row.description,
  blocking: row.blocking === 1,
  threadName: row.thread_name,
  ...(row.creation_arguments === null ? {} : { initialArguments: JSON.parse(row.creation_arguments) }),
  ...(row.spawn_group_id === null ? {} : { spawnGroupId: row.spawn_group_id }),
  createdAt: row.created_at,
  status: statusOf(row),
  parentCommunication: row.parent_communication,
  statusText: row.status_text,
})

// Ownership decision 7: a child's first run runs after_thread_created under its own flow, then records it.
const initialize = Effect.fnUntraced(function* (
  threadId: string,
  run: Execution,
  control: ThreadControl,
  options: ExecutionOptions,
) {
  const thread = yield* (yield* ThreadStore).getThread(threadId)
  if (thread.parentId === null || thread.initializedAt !== null) return
  const agent = yield* loadAgent(thread.agentId, true)
  const known = newSecrets(options.secrets)
  yield* learnRegistrySecrets(known)
  const secrets = yield* loadThreadSecrets(threadId, known, { kind: "flow", flowId: run.flowId })
  const services = yield* Effect.context<Registry | Stores>()
  const base = { thread, control, run, services, history: makeHistory(threadId), context: {}, secrets }
  const { hooks } = yield* makeToolScope(base, { kind: "agent", agent }, yield* agentHooks(agent), options)
  yield* strictHooks(hooks, "after_thread_created", []).pipe(
    Effect.mapError((error) => new SetupError({ message: error.message })),
  )
  yield* (yield* RunStore).markInitialized(threadId, run.flowId)
})

type Prepare = (
  threadId: string,
  run: Execution,
  control: ThreadControl,
  options: ExecutionOptions,
) => Effect.Effect<ExecutionWork>

export const withInitialization =
  (prepare: Prepare): Prepare =>
  (threadId, run, control, options) =>
    Effect.map(prepare(threadId, run, control, options), (work) => ({
      ...work,
      advance: Effect.andThen(initialize(threadId, run, control, options), work.advance),
    }))

const laterMember = (bridge: Bridge, member: string) => async () => {
  bridge.check()
  throw new Error(notAvailable(`ThreadState.${member}`, "M3b-2"))
}

const ownSession = (bridge: Bridge, member: string) => async () => {
  bridge.check()
  return invalid(`${member} acts on the caller's own session, so a handle on another thread cannot call it`)
}

// Rules 25 to 28 and brief answer 9: the registry snapshot, the relayed handles, and the members a child or a relayed
// handle does not offer yet.
export const treeMembers = (state: StateContext, bridge: Bridge) => {
  const threadId = state.thread.id
  const registry = Context.get(state.services, SubagentStore)
  const threads = Context.get(state.services, ThreadStore)
  const chain: Chain = [...(state.chain ?? []), { threadId, origin: bridge.origin }]
  const relay = (target: Thread) => relayedState(target, chain, state.control.of(target.id), threadId)
  const parentId = state.thread.parentId
  return {
    children: Effect.runSyncWith(state.services)(registry.list(threadId)).map(registryEntry),
    getChildThread: (id: string) =>
      typeof id !== "string"
        ? invalid("getChildThread takes a string reference id")
        : bridge.run(
            Effect.gen(function* () {
              if (!(yield* registry.isChild(threadId, id))) return null
              return yield* relay(yield* threads.getThread(id))
            }),
          ),
    getParentThread: () =>
      bridge.run(parentId === null ? Effect.succeed(null) : Effect.flatMap(threads.getThread(parentId), relay)),
    ...(parentId !== null && {
      setStatus: laterMember(bridge, "setStatus"),
      notifyParent: laterMember(bridge, "notifyParent"),
    }),
    ...(state.source !== undefined && {
      stopSession: ownSession(bridge, "stopSession"),
      notifyParent: ownSession(bridge, "notifyParent"),
    }),
  }
}

const bases = new WeakMap<NonNullable<ExecutionOptions["observe"]>, NonNullable<ExecutionOptions["observe"]>>()

// Brief answer 7: a command prints a child's messages after its thread name. The label replaces any label of the
// settings it came from, so a grandchild is named as itself.
export const childOutput = <O extends ExecutionOptions>(threadId: string, settings: O) => {
  const given = settings.observe
  if (given === undefined) return Effect.succeed(settings)
  const observe = bases.get(given) ?? given
  return Effect.gen(function* () {
    const thread = yield* (yield* ThreadStore).getThread(threadId)
    const row = thread.parentId === null ? undefined : yield* (yield* SubagentStore).get(thread.parentId, threadId)
    if (row === undefined) return settings
    const label = `[${row.thread_name}] `
    const labelled: NonNullable<ExecutionOptions["observe"]> = (event) =>
      observe(
        event.type === "message" && event.message.role !== "tool" && event.message.content
          ? { ...event, message: { ...event.message, content: label + event.message.content } }
          : event,
      )
    bases.set(labelled, observe)
    return { ...settings, observe: labelled }
  }).pipe(Effect.orElseSucceed(() => settings))
}

// The lifecycle tools reach tools.ts through ToolContext, as a handoff does, so tools.ts imports no module that imports
// it back.
export const subagentTools = { run: runLifecycle, modelView, declares: declaresRelationships }
export type SubagentTools = typeof subagentTools
