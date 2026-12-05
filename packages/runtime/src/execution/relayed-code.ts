import type { Message, MessageUpdates, ToolResult } from "@standardagents/spec"
import { Effect, Predicate, Result } from "effect"
import type { SqlError } from "effect/sql/SqlError"
import { pendingOn, type TargetGuard, targetGuard, untilChainAbort } from "#runtime/execution/abort-link.ts"
import {
  notJson,
  type Provenance,
  plainFields,
  plainMetadata,
  SecretInArguments,
} from "#runtime/execution/admission.ts"
import { type Authority, originOf, sourceOf } from "#runtime/execution/authority.ts"
import { redactedResult } from "#runtime/execution/crossing-files.ts"
import { newSecrets } from "#runtime/execution/env.ts"
import {
  type CrossedWrite,
  injectMessage,
  redactFields,
  redactMetadata,
  redactUpdates,
  updateMessage,
  type WriteContext,
} from "#runtime/execution/messages.ts"
import { holdsSecret, isPlain, redactor } from "#runtime/execution/redact.ts"
import { agentDeclares } from "#runtime/execution/relationships.ts"
import { atRest, type DirectCall, type ThreadControl } from "#runtime/execution/thread-state.ts"
import { callTarget, failed } from "#runtime/execution/tools.ts"
import { assignedAgent, type FunctionTool, type Loaded } from "#runtime/execution/turn.ts"
import type { Registry } from "#runtime/registry/Registry.ts"
import { toPlainObject } from "#runtime/store/json.ts"
import { MessageStore } from "#runtime/store/MessageStore.ts"
import {
  type FlowEnded,
  type HandleExpired,
  type IdentifiedMessage,
  InvalidArguments,
  MessageNotFound,
  type NewMessage,
  SecretInValue,
  type Thread,
  type ThreadNotFound,
  type ThreadTerminated,
  type ValueNotJson,
  type WriteOrigin,
} from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import type { Stores } from "#runtime/store/sqlite.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"

// Design note section 6a: the members of a relayed handle that run code of the target. A message write runs the
// target's at-rest hooks inside the caller's call (rule C23), and invokeTool starts a direct run that serves the caller
// (rule C24). Each takes its data in the call, before its first suspension (rule C36), and ends with the flows of its
// chain (rule C29).

const isRecord = (value: unknown): value is Record<string, unknown> => Predicate.isObject(value) && isPlain(value)

// Rule C12 and brief answer 5: a write toward a child names the thread it came from, and a write toward a parent names
// the child it came from.
const provenanceOf = (authority: Authority): Provenance => {
  const source = sourceOf(authority)
  if (source === undefined) return {}
  return authority.target.parentId === source ? { forwarded_from: source } : { subagent_id: source }
}

// Review R6: a caller's key that the provenance names is dropped, the rest is redacted, and the provenance is written
// after, so a set that holds a key or the reference cannot redact it.
const withProvenance = (
  metadata: Record<string, unknown> | undefined,
  provenance: Provenance,
  redact: (text: string) => string,
) => {
  const kept = Object.entries(metadata ?? {}).filter(([key]) => !Object.hasOwn(provenance, key))
  return { ...redactMetadata(Object.fromEntries(kept), redact), ...provenance }
}

// Rules C20, C23, C26, C27, and C32: the write runs the hooks of the target's current agent at rest. Each hook gets a local
// state of the target, the target its writer, bounded by the chain, under the caller's deadline at one more than its
// depth. Rule C28: the hooks redact with the authority's live set itself, with the target's names, and learn into it.
// Fix round 1, S2: the hooks' chain ends with the guard's link, and each hook enters only through the guard's check.
const targetWrite = (authority: Authority, control: ThreadControl, target: Thread, guard: TargetGuard) =>
  Effect.map(
    atRest(target, control, { learn: true, secrets: authority.secrets, chain: [...authority.chain, guard.link] }),
    ({ hooks, secrets }): WriteContext => ({
      threadId: target.id,
      hooks: { ...hooks, deadlineNanos: authority.deadline, enter: guard.enter },
      secrets,
      call: authority.writeCall,
      parent: undefined,
      history: undefined,
      origin: originOf(authority),
    }),
  )

// Rule C38: the member resolves if and only if its own commit committed. An abort of a flow of the chain, or the end of
// the member's termination condition on the target (S2), interrupts the hook that runs. The guard watches from before the
// precheck, so a termination committed after it still stops the write before its first hook.
const crossedWrite = <E, R>(
  authority: Authority,
  operation: "insert" | "write",
  write: (
    crossed: Pick<CrossedWrite<never>, "onCommitted">,
    guard: TargetGuard,
    precheck: ReturnType<RunStore["Service"]["precheck"]>,
  ) => Effect.Effect<Message, E, R>,
) =>
  Effect.gen(function* () {
    const runs = yield* RunStore
    const precheck = runs.precheck(
      authority.target.id,
      originOf(authority),
      operation === "insert" ? "insert" : undefined,
    )
    const guard = targetGuard(runs, authority.target.id, authority.terminated, operation, precheck)
    let committed: Message | undefined
    const work = write(
      {
        onCommitted: (message) => {
          committed = message
        },
      },
      guard,
      precheck,
    )
    return yield* untilChainAbort(authority.chain, work, () => committed, guard)
  })

const invalidInput = (message: string) => Result.fail(new InvalidArguments({ message }))

interface Draft {
  readonly role: "user" | "assistant" | "system"
  readonly content: string
  readonly silent: boolean | undefined
  readonly metadata: Record<string, unknown> | undefined
}

// Rule C36: a draft is read once in the call into inert data.
const takeDraft = (
  input: unknown,
  secrets: ReadonlySet<string>,
): Result.Result<Draft, InvalidArguments | ValueNotJson> => {
  if (!Predicate.isObject(input)) return invalidInput("injectMessage takes a message object")
  const fields = plainFields(input, ["role", "content", "silent", "metadata"], secrets)
  if (Result.isFailure(fields)) return Result.fail(fields.failure)
  const { role, content, silent, metadata } = fields.success
  if (role !== "user" && role !== "assistant" && role !== "system")
    return invalidInput("injectMessage takes the role user, assistant or system")
  if (typeof content !== "string") return invalidInput("injectMessage takes string content")
  if (silent !== undefined && typeof silent !== "boolean") return invalidInput("silent must be boolean")
  if (metadata !== undefined && !isRecord(metadata)) return invalidInput("metadata must be an object")
  const plain = metadata === undefined ? Result.succeed(undefined) : plainMetadata(metadata, secrets)
  return Result.map(plain, (taken) => ({ role, content, silent, metadata: taken }))
}

// Rule C36: a patch is read once in the call into inert data. Only content and metadata are updates.
const takePatch = (
  updates: unknown,
  secrets: ReadonlySet<string>,
): Result.Result<MessageUpdates, InvalidArguments | ValueNotJson> => {
  if (!Predicate.isObject(updates)) return invalidInput("updateMessage takes an updates object")
  const fields = plainFields(updates, ["content", "metadata"], secrets)
  if (Result.isFailure(fields)) return Result.fail(fields.failure)
  const { content, metadata } = fields.success
  if (content !== undefined && typeof content !== "string") return invalidInput("content must be a string")
  if (metadata !== undefined && !isRecord(metadata)) return invalidInput("metadata must be an object")
  const plain = metadata === undefined ? Result.succeed(undefined) : plainMetadata(metadata, secrets)
  return Result.map(
    plain,
    (taken): MessageUpdates => ({
      ...(content !== undefined && { content }),
      ...(taken !== undefined && { metadata: taken }),
    }),
  )
}

// Rule C36: what a relayed update stores is redacted again with the full set its transaction reads.
const redactPatch = (redact: (text: string) => string) => (patch: MessageUpdates) =>
  redactUpdates({ ...patch }, redact) as MessageUpdates

// Rule C23: injectMessage through a relayed handle. The draft is read once in the call, then refused on what the store
// already shows (rule C38), and redacted with the full set before the first target hook and again at commit (rule C36).
export const relayedInject = (authority: Authority, control: ThreadControl, input: unknown) => {
  const taken = takeDraft(input, authority.secrets)
  const provenance = provenanceOf(authority)
  // Fix round 1, S5: the commit redacts every text field the target's hooks could write, and the provenance is written
  // after, so the full set cannot redact it.
  const atCommit = (full: ReadonlySet<string>) => (message: IdentifiedMessage) => {
    const redact = redactor(full)
    return { ...redactFields(message, redact), metadata: withProvenance(message.metadata, provenance, redact) }
  }
  return Effect.gen(function* () {
    const { role, content, silent, metadata } = yield* Effect.fromResult(taken)
    return yield* crossedWrite(authority, "insert", (crossed, guard, precheck) =>
      Effect.gen(function* () {
        const redact = redactor(yield* precheck)
        const draft: NewMessage = {
          role,
          content: redact(content),
          ...(silent !== undefined && { silent }),
          metadata: withProvenance(metadata, provenance, redact),
          ...(provenance.subagent_id !== undefined && { subagent_id: provenance.subagent_id }),
          status: "completed",
        }
        const target = yield* (yield* ThreadStore).getThread(authority.target.id)
        const write = yield* targetWrite(authority, control, target, guard)
        return (yield* injectMessage(write, draft, { ...crossed, atCommit })).message
      }),
    )
  })
}

// Rule C23: updateMessage through a relayed handle. Its id is an identifier, refused before any hook when it holds a
// value of the full set, and a message that does not exist is refused there too (rules C36 and C38).
export const relayedUpdate = (authority: Authority, control: ThreadControl, id: unknown, updates: unknown) => {
  const taken =
    typeof id === "string" ? takePatch(updates, authority.secrets) : invalidInput("updateMessage takes a string id")
  const threadId = authority.target.id
  return Effect.gen(function* () {
    const given = yield* Effect.fromResult(taken)
    const messageId = id as string
    const atCommit = (set: ReadonlySet<string>) => redactPatch(redactor(set))
    return yield* crossedWrite(authority, "write", (crossed, guard, precheck) =>
      Effect.gen(function* () {
        const full = yield* precheck
        if (holdsSecret(full, undefined, messageId)) return yield* new SecretInValue()
        if ((yield* (yield* MessageStore).getMessage(threadId, messageId)) === null)
          return yield* new MessageNotFound({ threadId, messageId })
        const write = yield* targetWrite(authority, control, yield* (yield* ThreadStore).getThread(threadId), guard)
        return yield* updateMessage(write, messageId, redactPatch(redactor(full))(given), { ...crossed, atCommit })
      }),
    )
  })
}

// Design note rules C15, C36, and C37: what a direct run on another thread adds to a local one. Its tool is checked
// against the writer's uses list, its arguments are checked at each disclosure, and its result crosses back. A refusal
// after the claim ends the run before its tool, and the call fails with it.
export interface DirectCrossing {
  readonly caller: Loaded<FunctionTool> | undefined
  readonly disclose: Effect.Effect<boolean, SqlError, Stores>
  // Fix round 1, S1: the flow that produced the result, which must still hold the run when the result is published.
  readonly returned: (
    result: ToolResult,
    flowId: string,
  ) => Effect.Effect<ToolResult, SqlError | ThreadNotFound | FlowEnded, Stores>
  readonly refusal: () => SecretInArguments | SecretInValue | HandleExpired | ThreadTerminated | undefined
}

// Rule C36: a value classified while the run initialized or the tool prepared refuses the arguments at the tool's
// disclosure and at a handoff's commit. The tool name is an identifier there too.
const disclosure = (origin: WriteOrigin, name: string, args: Record<string, unknown>) =>
  Effect.map(
    RunStore.use((runs) => runs.fullSet(origin)),
    (full) =>
      holdsSecret(full, undefined, name)
        ? new SecretInValue()
        : holdsSecret(full, args)
          ? new SecretInArguments()
          : undefined,
  )

// Rule C24: the direct run a relayed invokeTool starts on the target. It takes the authority whole: its deadline, its
// write call, its chain, and its live set, which the run's own set is linked over (rule C28). Its tool resolves in the
// agent the claim fixed and is checked against the writer's uses list there (rules C15 and C32). Its result crosses back
// to the writer's thread (rule C37).
export const crossingCall = (authority: Authority, name: string, args: Record<string, unknown>): DirectCall => {
  const origin = originOf(authority)
  let refusal: SecretInArguments | SecretInValue | HandleExpired | ThreadTerminated | undefined
  // Rule C37: a fence that refuses the return fails the call, and the run settles as it would have.
  const refuseReturn = (result: ToolResult) => (error: HandleExpired | ThreadTerminated) =>
    Effect.sync(() => {
      refusal ??= error
      return result
    })
  return {
    name,
    args,
    from: undefined,
    deadlineNanos: authority.deadline,
    writeCall: authority.writeCall,
    secrets: newSecrets(authority.secrets),
    chain: authority.chain,
    crossing: {
      caller: authority.writer.tool,
      disclose: Effect.map(disclosure(origin, name, args), (refused) => {
        refusal ??= refused
        return refused === undefined
      }),
      returned: (result, flowId) =>
        RunStore.use((runs) =>
          runs.returnResult(result, authority.target.id, authority.writer.threadId, origin, flowId),
        ).pipe(Effect.catchTags({ HandleExpired: refuseReturn(result), ThreadTerminated: refuseReturn(result) })),
      refusal: () => refusal,
    },
  }
}

// Rule C15: before the claim, the tool resolves in the target's current agent and is checked against the writer's tool's
// uses list. A refusal is the call's error result, and nothing is claimed.
const callProblem = (authority: Authority, name: string) =>
  Effect.gen(function* () {
    const { agentId } = yield* (yield* ThreadStore).getThread(authority.target.id)
    const resolved = yield* callTarget(
      authority.writer.tool,
      yield* assignedAgent(agentId),
      name,
      yield* agentDeclares(agentId),
    )
    return Result.isFailure(resolved) ? resolved.failure : undefined
  })

// Rule C40 and review problem 9: a relayed call's pending label is operator output, so it names the member and the
// target thread and never the tool name the caller passed.
export const crossedLabel = (threadId: string) => `invokeTool on thread ${threadId}`

// How a relayed handle runs an effect: its chain checked in memory, then its gate.
export type Runner = <A, E>(effect: Effect.Effect<A, E, Registry | Stores>) => Promise<A>

// Rule C24: invokeTool through a relayed handle. The arguments are taken in the call and refused before the claim when
// the live set holds a value of them (rule C9). The call is pending on every flow of its chain from the call itself.
export const relayedInvoke = (
  authority: Authority,
  direct: (name: string, args: Record<string, unknown>) => ReturnType<ThreadControl["direct"]>,
  name: unknown,
  input: unknown,
  run: Runner,
): Promise<ToolResult> => {
  if (typeof name !== "string") return run(Effect.fromResult(invalidInput("invokeTool takes a string name")))
  if (!Predicate.isObject(input)) return run(Effect.fromResult(invalidInput("invokeTool takes an object of arguments")))
  const plain = toPlainObject(input)
  if (Result.isFailure(plain))
    return run(Effect.fail(notJson("the invokeTool arguments", plain.failure, authority.secrets)))
  const args = plain.success
  const release = pendingOn(authority.chain, crossedLabel(authority.target.id))
  const call = Effect.gen(function* () {
    if (holdsSecret(authority.secrets, args)) return yield* new SecretInArguments()
    const runs = yield* RunStore
    yield* runs.refuseHeld(originOf(authority), name)
    const problem = yield* callProblem(authority, name)
    const result = problem !== undefined ? failed(problem) : yield* direct(name, args)
    // Fix round 1, S9: every result the caller sees, a lookup refusal included, is redacted last with the full set.
    return redactedResult(result, yield* runs.fullSet(originOf(authority)))
  })
  return run(call).finally(release)
}
