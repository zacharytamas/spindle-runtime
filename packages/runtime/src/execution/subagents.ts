import type { AgentDefinition, SubagentRelationship } from "@standardagents/spec"
import { Data, Duration, Effect, Predicate, Result } from "effect"
import type { SqlClient } from "effect/sql/SqlClient"
import type { SqlError } from "effect/sql/SqlError"
import { z } from "zod"
import { codeMessage } from "#runtime/execution/admission.ts"
import { cross } from "#runtime/execution/authority.ts"
import type { CrossingSource } from "#runtime/execution/authority.ts"
import { awaitAnswer, newWait, watching } from "#runtime/execution/blocking.ts"
import { classify, fullSetAt, within } from "#runtime/execution/call-context.ts"
import { Callback } from "#runtime/execution/callback.ts"
import { createSelector, crossedMessage } from "#runtime/execution/crossing-files.ts"
import { loadThreadSecrets } from "#runtime/execution/env.ts"
import type { EnvScope, Secrets } from "#runtime/execution/env.ts"
import type { HookScope } from "#runtime/execution/hooks.ts"
import { announceChildren, spawnImmediate } from "#runtime/execution/immediate.ts"
import { mapStrings, redactor } from "#runtime/execution/redact.ts"
import {
  callerView,
  declaresRelationships,
  descriptionOf,
  modelView,
  sideASchema,
} from "#runtime/execution/relationships.ts"
import { newGaps, presentTransfers, resolveTransfers, SubagentEnvRequired } from "#runtime/execution/scoped-env.ts"
import type { Gaps, Transfer } from "#runtime/execution/scoped-env.ts"
import { describe, scopeFor, toolFailure } from "#runtime/execution/tools.ts"
import type { ToolContext, ToolOutcome } from "#runtime/execution/tools.ts"
import { lookup } from "#runtime/execution/turn.ts"
import type { LifecycleTool, Loaded, Relationship, Side, ToolEntry } from "#runtime/execution/turn.ts"
import type { Registry } from "#runtime/registry/service.ts"
import { insertRequest } from "#runtime/store/env-requests.ts"
import { toJson, toPlainObject } from "#runtime/store/json.ts"
import { originFlow } from "#runtime/store/model.ts"
import type { FlowEnded, ThreadNotFound, ThreadTerminated, WriteOrigin } from "#runtime/store/model.ts"
import {
  classifiedAt,
  envRowsAt,
  SubagentMaxInstances,
  SubagentStore,
  SubagentWaitCycle,
  statusOf,
} from "#runtime/store/SubagentStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"

// Design note section 4: the three lifecycle tools, run for a model call or for code.
interface LifecycleCall {
  readonly context: ToolContext
  readonly side: Side
  readonly view: readonly { readonly name: string; readonly declared: SubagentRelationship }[]
  readonly origin: WriteOrigin
  // Rule 46: the env the calling code reads, where a create resolves the values it transfers.
  readonly scope: EnvScope
  // Server rule 44: the calling entry, whose records a bootstrap request keeps.
  readonly entry?: ToolEntry | undefined
}

// What a create's rows read from its caller: a lifecycle call's own, or its parent's at rest for a bootstrap POST
// (execution/bootstrap.ts). gaps collects the graph's names and holds the values a POST supplies.
export interface CreateFrame {
  readonly parentId: string
  readonly side: Side
  readonly scope: EnvScope
  readonly secrets: Secrets
  readonly callerSecrets: ReadonlySet<string> | undefined
  readonly creatorAgent: string
  readonly gaps: Gaps
}

const frameOf = ({ context, side, scope }: LifecycleCall): CreateFrame => ({
  parentId: context.thread.id,
  side,
  scope,
  secrets: context.secrets,
  callerSecrets: context.execution.callerSecrets,
  creatorAgent: context.turn.agent.qualifiedName,
  gaps: newGaps(),
})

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
  if (typeof plain !== "string") {
    return Result.fail(toolFailure(`The arguments for ${tool} must be plain JSON data`))
  }
  const parsed = schema.safeParse(JSON.parse(plain))
  if (parsed.success) {
    return Result.succeed(parsed.data)
  }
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
  if (found) {
    return Result.succeed(found)
  }
  const names = call.view.map((relationship) => relationship.name).join(", ") || "none"
  return Result.fail(toolFailure(`${name} is not a relationship this side can use. It can use ${names}.`))
}

const valueAt = (value: unknown, path: readonly PropertyKey[]) => {
  let current = value
  for (const key of path) {
    current = Predicate.isObject(current) ? (current as Record<PropertyKey, unknown>)[key] : undefined
  }
  return current
}

// Rule 13 and review finding 12: the child keeps the schema's output (Subagents section 5.1). It comes from user code,
// so it is read once into inert data, and an output that is not a plain JSON object fails the call.
const validatedOf = (output: unknown, name: string) =>
  Result.mapError(toPlainObject(output), () =>
    toolFailure(`The validated arguments for relationship ${name} are not a plain JSON object`)
  )

// Rule 13: arguments are checked against the child's side A requiredSchema when the call runs. The schema is user code,
// so it runs under the tool time limit and the inherited deadline, as an ordinary tool's validation does.
const checkArguments = Effect.fnUntraced(function* checkArguments(
  context: ToolContext,
  child: Loaded<AgentDefinition>,
  name: string,
  args: Record<string, unknown>
) {
  const schema = yield* sideASchema(child)
  if (schema === undefined) {
    return Result.succeed(args)
  }
  const timeout = context.toolTimeout?.("subagent_create")
  const validator = new Callback(context.deadlineNanos)
  // Rule C42 and fix round 1, B10: the schema is a callback, so an abort keeps the claim until it settles.
  const operation = context.crossing?.label ?? "tool subagent_create"
  const parsing = Effect.tryPromise({
    try: () => context.execution.call(validator, operation, () => schema.safeParseAsync(structuredClone(args))),
    catch: (cause) => `Validating the arguments for relationship ${name} threw: ${describe(cause)}`,
  })
  const parsed = yield* Effect.result(
    timeout === undefined && context.deadlineNanos === undefined
      ? parsing
      : validator.within(
          parsing,
          timeout ?? Duration.infinity,
          () => `Validating the arguments for relationship ${name} timed out`,
          context.scope
        )
  )
  if (Result.isFailure(parsed)) {
    return Result.fail(toolFailure(parsed.failure))
  }
  if (parsed.success.success) {
    return validatedOf(parsed.success.data, name)
  }
  const missing: string[] = []
  const invalid: string[] = []
  for (const issue of parsed.success.error.issues) {
    ;(valueAt(args, issue.path) === undefined ? missing : invalid).push(issue.path.map(String).join("."))
  }
  return Result.fail(
    errorResult(
      `The arguments for relationship ${name} do not match the requiredSchema of its side A prompt.`,
      "subagent_arguments_required",
      { missing, invalid }
    )
  )
})

// Rule C5: a lifecycle call crosses from its own origin, after the chain its context was reached through.
const lifecycleSource = (call: LifecycleCall): CrossingSource => {
  const { origin } = call
  const own: WriteOrigin = origin.kind === "handle" ? { ...origin, chain: [] } : origin
  return {
    threadId: call.context.thread.id,
    origin: own,
    chain: origin.kind === "handle" ? origin.chain : undefined,
    secrets: call.context.secrets.values,
    names: call.context.secrets.names,
  }
}

const maxInstancesResult = (error: SubagentMaxInstances) => {
  const live = error.references.length
  return errorResult(
    `Relationship ${error.relationship} allows ${error.maxInstances} live ${error.maxInstances === 1 ? "instance" : "instances"}. ${error.references.join(", ")} ${live === 1 ? "is" : "are"} live. Call subagent_message with one of these references to continue it.`,
    "subagent_max_instances",
    { maxInstances: error.maxInstances, references: [...error.references] }
  )
}

// Fix round 2: a row that another handle of the caller wrote after the arguments were redacted, and that the caller
// classifies, would reach the child unvalidated or in plain text, so the commit refuses it.
// Recheck 2: fixed text, so a relationship name that holds the new secret is not echoed.
const argumentsClassified =
  "The arguments gained a secret while Spindle validated and stored them, so it created nothing. Call subagent_create again."
class ArgumentsClassified extends Data.TaggedError("ArgumentsClassified") {
  override get message() {
    return argumentsClassified
  }
}

type Lost = FlowEnded | ThreadTerminated | ThreadNotFound | SqlError
const lost = new Set(["FlowEnded", "ThreadTerminated", "ThreadNotFound", "SqlError"])
const isLost = (error: { readonly _tag: string }): error is Lost => lost.has(error._tag)

// A write that the parent's origin no longer allows fails the step that made it, as a handoff does. A refusal of the
// write itself is the call's error result.
const refused = (
  context: ToolContext,
  error: { readonly _tag: string; readonly message: string }
): Effect.Effect<ToolOutcome | undefined, Lost> => {
  if (error instanceof SubagentMaxInstances) {
    return Effect.succeed(maxInstancesResult(error))
  }
  if (error instanceof SubagentWaitCycle) {
    return Effect.succeed(errorResult(error.message, "subagent_wait_cycle", { reference: error.reference }))
  }
  // Server rule 44: exactly the missing names and the id of the request the create recorded.
  if (error instanceof SubagentEnvRequired) {
    return Effect.succeed(
      errorResult(error.message, "subagent_env_required", {
        missing: [...error.missing],
        ...(error.requestId !== undefined && { requestId: error.requestId }),
      })
    )
  }
  if (error._tag === "HandleExpired") {
    return Effect.undefined
  }
  if (!isLost(error)) {
    return Effect.succeed(toolFailure(error.message))
  }
  context.execution.failPrompt(error)
  return Effect.fail(error)
}

// Rule 19 and review finding 3: the hooks run with the creating call's inherited deadline, and each hook's state writes
// under the lifecycle call's origin. Each hook's child handle is cross of that hook's own state, the same crossing as a
// lookup through the state, so both end with that hook call and with the lifecycle call before it.
const afterCreated = (call: LifecycleCall, reference: string) => {
  const { context } = call
  const own = lifecycleSource(call)
  const link = { threadId: own.threadId, origin: own.origin }
  const hooks: HookScope = {
    ...context.hooks,
    deadlineNanos: context.deadlineNanos,
    stateFor: (hook, hookCall) => context.hooks.stateFor(hook, hookCall, [link]),
  }
  return announceChildren(hooks, [reference])
}

// Rule 61: the child's immediate tree, in the create's transaction. Recheck 1 F6: a promoted display value also redacts
// what a row of the caller's classifies under another name. Server rule 44: the tree holds the graph's last edges, so
// every name the graph misses, at any depth, refuses the create once, here.
const immediateTree = (
  sql: SqlClient,
  frame: CreateFrame,
  relationship: string,
  born: {
    readonly id: string
    readonly child: Loaded<AgentDefinition, "agent">
    readonly secrets: ReadonlySet<string>
    readonly transfers: readonly Transfer[]
  }
) =>
  Effect.flatMap(envRowsAt(sql, frame.parentId), (rows) => {
    const named = rows.filter((row) => row.type === "secret" || row.transfer || frame.secrets.names.has(row.name))
    return spawnImmediate(sql, {
      id: born.id,
      agent: born.child,
      env: born.transfers,
      ancestors: [born.child.qualifiedName],
      known: born.secrets,
      caller: frame.callerSecrets,
      live: frame.secrets.values,
      named,
      creatorAgent: frame.creatorAgent,
      gaps: frame.gaps,
      path: [relationship],
    })
  }).pipe(
    Effect.flatMap((tree) =>
      frame.gaps.missing.length > 0
        ? Effect.fail(new SubagentEnvRequired({ relationship, missing: [...frame.gaps.missing] }))
        : Effect.succeed(tree.map((spawned) => spawned.reference))
    )
  )

// Rule 17: what a create writes, every value derived from the validated arguments and the definitions redacted with
// the parent's classification at commit, so none reaches the child or its registry entry in plain text (review finding
// 11, fix round 2). Rule 50: the files its caller named cross from the caller's tree in the create's transaction. Rules
// 46 and 61: the transferred values go to the child verbatim, and its immediate tree spawns in the same transaction.
export const childRow = Effect.fnUntraced(function* childRow(
  frame: CreateFrame,
  { name: relationship, declared }: Relationship,
  child: Loaded<AgentDefinition, "agent">,
  name: string,
  given: Record<string, unknown>,
  files: readonly unknown[],
  secrets: ReadonlySet<string>,
  transfers: readonly Transfer[]
) {
  const { parentId } = frame
  const services = yield* Effect.context<Registry>()
  const redact = redactor(secrets)
  const args = mapStrings(given, redact, redact)
  const label = declared.initAgentNameProperty === undefined ? undefined : args[declared.initAgentNameProperty]
  const first = declared.initUserMessageProperty === undefined ? undefined : args[declared.initUserMessageProperty]
  const content = typeof first === "string" ? first : JSON.stringify(args)
  const message = { role: "user", content }
  const policy = yield* codeMessage(message, secrets, { forwarded_from: parentId })
  const admitted = yield* policy()
  return {
    side: frame.side,
    relationship,
    agentId: child.qualifiedName,
    title: typeof child.value.title === "string" ? redact(child.value.title) : null,
    description: redact(descriptionOf(declared, child)),
    blocking: declared.blocking === true ? 1 : 0,
    threadName: redact(typeof label === "string" && label !== "" ? label : name),
    parentCommunication: declared.parentCommunication ?? "implicit",
    maxInstances: declared.maxInstances ?? Number.POSITIVE_INFINITY,
    creationArguments: args,
    transfers,
    immediate: (sql: SqlClient, id: string) =>
      Effect.provideContext(immediateTree(sql, frame, relationship, { id, child, secrets, transfers }), services),
    firstMessage: admitted.entry.message,
    withCopies: (sql: SqlClient, target: string) =>
      crossedMessage(
        sql,
        admitted.entry.message,
        { source: parentId, items: files, secrets: { values: secrets, names: frame.secrets.names } },
        target
      ),
  } as const
}, Effect.orDie)

// Review findings 2 and 7: a fresh child's transfers read the parent's rows through the create's transaction, so a value
// committed while the arguments were validated is the one the child gets.
// Server rule 44: the direct edge records its names and misses in the frame's graph instead of refusing.
export const transfersAt = Effect.fnUntraced(function* transfersAt(
  sql: SqlClient,
  frame: CreateFrame,
  { name, declared }: Relationship,
  target: string
) {
  const rows = new Map((yield* envRowsAt(sql, frame.parentId)).map((row) => [row.name, row]))
  const secrets = { ...frame.secrets, threadEnv: (variable: string) => Effect.succeed(rows.get(variable)) }
  const at = { gaps: frame.gaps, path: [name], side: frame.side, target }
  return yield* resolveTransfers(name, declared, frame.scope, secrets, frame.parentId, at)
})

// Rule 16: the live instance that a blocking singleton's create would continue, which its transaction selects again.
const liveSingleton = (call: LifecycleCall, { name, declared }: LifecycleCall["view"][number]) =>
  declared.blocking === true && declared.maxInstances === 1
    ? Effect.map(
        SubagentStore.use((store) => store.list(call.context.thread.id)),
        (rows) => rows.find((row) => row.relationship === name && row.terminated_at === null)
      )
    : Effect.undefined

// What a lifecycle create commits: the thread name, the arguments as the caller gave them, redacted, the schema's
// output, the files they name, and whether the fresh child's transfers hid part of them (recheck 1 R1).
interface Made {
  readonly name: string
  readonly input: Record<string, unknown>
  readonly validated: Record<string, unknown>
  readonly files: readonly unknown[]
  readonly hidden: boolean
}

// Server rule 44: the records the call's scope merged, kept apart so that a POST rebuilds the same scope (scopeFor).
const recordsOf = ({ context: { turn }, scope, entry }: LifecycleCall) => ({
  handoff: turn.kind === "agent" ? undefined : turn.entryEnv,
  prompt: scope.prompt,
  tool: entry?.env,
})

// Server rule 44: a fresh child's graph that misses names records the create's request, its input and validated
// arguments apart. Fix round 1, F3: each is redacted with the set the child's rows are, keys and dropped fields
// included. F8: the attachment selector goes as the caller named it, which the request seals.
const requestOf =
  (call: LifecycleCall, frame: CreateFrame, target: string, made: Made, secrets: ReadonlySet<string>) =>
  (sql: SqlClient, { relationship, missing }: SubagentEnvRequired) => {
    const redact = redactor(secrets)
    return insertRequest(sql, frame.parentId, {
      side: call.side,
      relationship,
      target,
      ownerFlow: originFlow(call.origin),
      scope: { ...recordsOf(call), edges: frame.gaps.edges },
      input: mapStrings({ agent: relationship, name: made.name, arguments: made.input }, redact, redact),
      validated: mapStrings(made.validated, redact, redact),
      files: made.files,
    }).pipe(Effect.map((requestId) => new SubagentEnvRequired({ relationship, missing, requestId })))
  }

// Fix round 2: the rows of the caller classified when the create commits, which the live set may never learn, must
// leave the validated arguments as they are. Rule C5: then a continuation's message redacts what subagent_message's
// crossing would, so the target's classification joins the caller's live set before the message is built. Rules C40
// and C41: a create a relayed invokeTool runs reads the call's full set in its own transaction, and redacts every row it
// derives with it instead of refusing what was classified while it ran.
const rowPolicy = (
  call: LifecycleCall,
  relationship: Relationship,
  child: Loaded<AgentDefinition, "agent">,
  made: Made
) => {
  const { context } = call
  const crossed = context.crossing?.call
  const frame = frameOf(call)
  return (singleton: string | undefined, sql: SqlClient) =>
    Effect.gen(function* rowPolicy() {
      const full = crossed ? yield* fullSetAt(crossed, sql) : []
      const classified = yield* classifiedAt(sql, frame.parentId, { values: new Set(full), names: frame.secrets.names })
      // Review findings 3 and 7: a continuation transfers nothing, and a value a fresh child gets now must leave the
      // validated arguments as they are too.
      const transfers = singleton === undefined ? yield* transfersAt(sql, frame, relationship, child.qualifiedName) : []
      const redact = redactor(new Set([...classified, ...transfers.map((row) => row.value)]))
      const changed = JSON.stringify(mapStrings(made.validated, redact, redact)) !== JSON.stringify(made.validated)
      // Recheck 1 R1: arguments that a fresh child's transfers redacted must not reach a singleton made meanwhile.
      if ((changed && !crossed) || (singleton !== undefined && made.hidden)) {
        return yield* new ArgumentsClassified()
      }
      if (singleton !== undefined) {
        const target = yield* Effect.orDie(ThreadStore.use((store) => store.getThread(singleton)))
        yield* Effect.orDie(classify(target, context.secrets.values))
      }
      // Decision D4: an ordinary field never shows a transferred value, whatever its display type.
      const secrets = new Set([...classified, ...context.secrets.values, ...transfers.map((row) => row.value)])
      const { name, validated, files } = made
      const request = requestOf(call, frame, child.qualifiedName, made, secrets)
      return { ...(yield* childRow(frame, relationship, child, name, validated, files, secrets, transfers)), request }
    })
}

// Rule 17: one fenced transaction writes the child, then this process claims it and the parent's hooks run. The row is
// redacted inside that transaction, after its fence, as an admission's policy is (review finding 1, recheck finding 11).
// Rules 16 and 31 and review R7: a blocking call's transaction also inserts its wait, and may continue the live
// singleton instead of creating one. A blocking create returns its wait's answer.
const commitChild = Effect.fnUntraced(function* commitChild(
  call: LifecycleCall,
  relationship: Relationship,
  child: Loaded<AgentDefinition, "agent">,
  made: Made
) {
  const { context, origin } = call
  const subagents = yield* SubagentStore
  const { declared } = relationship
  const wait = declared.blocking === true ? newWait(context) : undefined
  const continues = declared.blocking === true && declared.maxInstances === 1 ? relationship.name : undefined
  const crossed = context.crossing?.call
  const create = subagents.create(
    context.thread.id,
    rowPolicy(call, relationship, child, made),
    origin,
    wait,
    continues
  )
  const created = yield* Effect.result(crossed ? within(crossed, create) : create)
  if (Result.isFailure(created)) {
    return yield* refused(context, created.failure)
  }
  const { reference } = created.success
  const spawned = "spawned" in created.success ? created.success.spawned : []
  const wakes = Effect.forEach([reference, ...spawned], (id) => context.control.of(id).wake, {
    concurrency: 1,
    discard: true,
  })
  const started = Effect.andThen(wakes, "continued" in created.success ? Effect.void : afterCreated(call, reference))
  if (wait === undefined) {
    yield* started
    return success({ reference, relationship: relationship.name, status: "running" })
  }
  // Review R3: an expired call's HandleExpired reaches the code that started it, so nothing is delivered to it.
  const answer = awaitAnswer(context, wait, reference).pipe(
    Effect.catchTags({ FlowEnded: (error) => refused(context, error), SqlError: (error) => refused(context, error) })
  )
  return yield* watching(wait, reference, Effect.andThen(started, answer))
})

const createChild = Effect.fnUntraced(function* createChild(call: LifecycleCall, input: unknown) {
  const parsed = inputOf(createInput, "subagent_create", input)
  if (Result.isFailure(parsed)) {
    return parsed.failure
  }
  const relationship = inView(call, parsed.success.agent)
  if (Result.isFailure(relationship)) {
    return relationship.failure
  }
  const { name, declared } = relationship.success
  const child = yield* lookup("agent", declared.agent, call.context.turn.agent)
  if (child === undefined) {
    return toolFailure(`No agent named ${declared.agent} is defined`)
  }
  // Review finding 2: the child's validator sees only the snapshot the create stores, redacted with the live set. Fix
  // round 2: the live set first learns every row of the caller classified now, by type or by a declared name, which
  // another handle may have written after the set was made.
  yield* loadThreadSecrets(call.context.thread.id, call.context.secrets)
  // Review findings 3 and 7, recheck 1 R1 and R2: a continuation transfers nothing, so only a fresh child requires its
  // transfers and hides them from the validator. The transaction settles the branch again.
  // Server rule 44: a missing name no longer refuses here, so the child's schema and attachments are checked first.
  const fresh = (yield* liveSingleton(call, relationship.success)) === undefined
  const looked = fresh
    ? yield* Effect.result(presentTransfers(declared, call.scope, call.context.secrets, call.context.thread.id))
    : Result.succeed([])
  if (Result.isFailure(looked)) {
    return yield* refused(call.context, looked.failure)
  }
  const before = new Set(call.context.secrets.values)
  const seen = redactor(new Set([...before, ...looked.success.map((row) => row.value)]))
  const raw = parsed.success.arguments ?? {}
  const args = mapStrings(raw, seen, seen)
  const validated = yield* checkArguments(call.context, child, name, args)
  if (Result.isFailure(validated)) {
    // Recheck 2: a schema's diagnostic can quote a key or value the caller classified before or while it ran.
    yield* loadThreadSecrets(call.context.thread.id, call.context.secrets)
    const again = redactor(call.context.secrets.values)
    return mapStrings(validated.failure, again, again)
  }
  // A value the caller learned as secret while the child's code ran would reach a local child unvalidated or in plain
  // text. Rule C40 and fix round 1, B12: a crossed create projects the schema's output at commit instead.
  const redact = redactor(call.context.secrets.values)
  if (!call.context.crossing && JSON.stringify(mapStrings(args, redact, redact)) !== JSON.stringify(args)) {
    return toolFailure(argumentsClassified)
  }
  // R2: the files come from the caller's own arguments, never from a redacted spelling.
  const files = createSelector(declared.initAttachmentsProperty, raw, args, validated.success)
  if (Result.isFailure(files)) {
    return toolFailure(files.failure)
  }
  // Recheck 1 R1: what the fresh child's transfers hid, against the set the arguments were redacted with.
  const unhidden = redactor(before)
  const hidden = JSON.stringify(args) !== JSON.stringify(mapStrings(raw, unhidden, unhidden))
  return yield* commitChild(call, relationship.success, child, {
    name: parsed.success.name,
    input: args,
    validated: validated.success,
    files: files.success,
    hidden,
  })
})

// Rule 14: a user message to a child of the named relationship, admitted with a wake through the caller's chain.
const messageChild = Effect.fnUntraced(function* messageChild(call: LifecycleCall, input: unknown) {
  const { context } = call
  const parsed = inputOf(messageInput, "subagent_message", input)
  if (Result.isFailure(parsed)) {
    return parsed.failure
  }
  const relationship = inView(call, parsed.success.agent)
  if (Result.isFailure(relationship)) {
    return relationship.failure
  }
  const { reference, content, attachments } = parsed.success
  const registry = yield* SubagentStore
  const row = yield* registry.get(context.thread.id, reference)
  if (row?.relationship !== relationship.success.name) {
    return toolFailure(
      `No child of this thread with reference ${reference} was created under relationship ${relationship.success.name}.`
    )
  }
  // Rule C5: the message crosses from the lifecycle call, and the admission consumes the authority (rule C12). Rule 50:
  // the admission copies its paths from the caller's tree (decision D5).
  const authority = yield* cross(lifecycleSource(call), yield* (yield* ThreadStore).getThread(reference))
  const message = {
    role: "user" as const,
    content,
    ...(attachments !== undefined && attachments.length > 0 && { attachments }),
  }
  const admitted = yield* Effect.result(
    context.control.relayed(authority).queueMessage(message, { forwarded_from: context.thread.id })
  )
  // A terminated child refuses the entry, which is this call's error and not the parent's.
  if (Result.isFailure(admitted)) {
    return admitted.failure._tag === "ThreadTerminated"
      ? toolFailure(admitted.failure.message)
      : yield* refused(context, admitted.failure)
  }
  const after = yield* registry.get(context.thread.id, reference)
  return success({ reference, relationship: relationship.success.name, status: after ? statusOf(after) : "running" })
})

// Rule 12: the caller's view of the registry, in creation order.
const listChildren = Effect.fnUntraced(function* listChildren(call: LifecycleCall) {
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
      }))
  )
})

const runLifecycle = Effect.fnUntraced(function* runLifecycle(
  context: ToolContext,
  tool: LifecycleTool,
  input: unknown,
  origin: WriteOrigin,
  entry?: ToolEntry
) {
  const { side, view } = yield* callerView(context.turn, context.execution, context.secrets, tool.caller === "model")
  const call = { context, side, view, origin, scope: scopeFor(context.turn, entry), entry }
  if (tool.name === "subagents") {
    return yield* listChildren(call)
  }
  if (tool.name === "subagent_create") {
    return yield* createChild(call, input)
  }
  return yield* messageChild(call, input)
})

// The lifecycle tools reach tools.ts through ToolContext, as a handoff does, so tools.ts imports no module that imports
// it back.
export const subagentTools = { run: runLifecycle, modelView, declares: declaresRelationships }
export type SubagentTools = typeof subagentTools
