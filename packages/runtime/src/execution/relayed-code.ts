import type { Message, MessageUpdates, ToolResult } from "@standardagents/spec"
import { Cause, Effect, Exit, Option, Predicate, Result } from "effect"
import type { SqlError } from "effect/sql/SqlError"
import {
  callerEnded,
  pendingOn,
  type TargetGuard,
  targetGuard,
  untilChainAbort,
} from "#runtime/execution/abort-link.ts"
import {
  notJson,
  type Provenance,
  plainFields,
  plainMetadata,
  SecretInArguments,
} from "#runtime/execution/admission.ts"
import { type Authority, sourceOf } from "#runtime/execution/authority.ts"
import {
  type Call,
  callOrigin,
  currentCall,
  detachedUntil,
  dispatch,
  fencedOrigin,
  originOf,
  spanned,
  transaction,
  within,
} from "#runtime/execution/call-context.ts"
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
  type DeclarationsPending,
  type FlowEnded,
  HandleExpired,
  type IdentifiedMessage,
  InvalidArguments,
  MessageNotFound,
  type NewMessage,
  refusedAfterTool,
  SecretInValue,
  type Thread,
  type ThreadNotFound,
  type ThreadTerminated,
  type ValueNotJson,
} from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import type { Stores } from "#runtime/store/sqlite.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { describeCause } from "#runtime/untrusted.ts"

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
// precheck, so a termination committed after it still stops the write before its first hook. Fix round 2, recheck
// finding 1: the guard checks liveness alone and the commit classifies, so a memo miss never ends the guard between hooks.
const crossedWrite = <E, R>(
  authority: Authority,
  operation: "insert" | "write",
  write: (
    crossed: Pick<CrossedWrite<never>, "onCommitted" | "retry">,
    guard: TargetGuard,
    precheck: ReturnType<RunStore["Service"]["precheck"]>,
  ) => Effect.Effect<Message, E, R>,
) =>
  Effect.gen(function* () {
    const runs = yield* RunStore
    const insert = operation === "insert" ? "insert" : undefined
    const precheck = runs.precheck(authority.target.id, originOf(authority), insert)
    const alive = runs.precheck(authority.target.id, fencedOrigin(authority), insert)
    const guard = targetGuard(runs, authority.target.id, authority.terminated, operation, alive)
    let committed: Message | undefined
    const work = write(
      {
        onCommitted: (message) => {
          committed = message
        },
        retry: transaction,
      },
      guard,
      precheck,
    )
    return yield* untilChainAbort(authority.chain, work, () => committed, guard, authority.deadline)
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

// Design note rules C15, C36, C37, and C41: what a direct run on another thread adds to a local one. Its tool is checked
// against the writer's uses list, a commit that stores its arguments checks them with the call's full set, and its result
// crosses back. A refusal after the claim ends the run before its tool, and the call fails with it.
export interface DirectCrossing {
  // Decision D6: the call's context, passed explicitly because the run's work leaves the caller's fiber.
  readonly call: Call
  // Rule C40 and fix round 1, B8: the label the run's callbacks wait under, which names no tool the caller passed.
  readonly label: string
  // Rule C41: the publication and the receipt add the declarations of the tool the run entered.
  readonly dispatch: (names: Iterable<string>) => void
  readonly caller: Loaded<FunctionTool> | undefined
  // Rules C40 and C41: the original arguments, checked in the transaction of the commit that stores them. False ends the
  // run before its tool.
  readonly stores: (args: Record<string, unknown>) => Effect.Effect<boolean, SqlError | DeclarationsPending, Stores>
  // Fix round 1, S1: the flow that produced the result, which must still hold the run when the result is published.
  readonly returned: (
    result: ToolResult,
    flowId: string,
  ) => Effect.Effect<ToolResult, SqlError | ThreadNotFound | FlowEnded | DeclarationsPending, Registry | Stores>
  readonly refusal: () => Refusal | undefined
}

// What fails a direct call after its claim while its run settles as it would have.
type Refusal = SecretInArguments | HandleExpired | ThreadTerminated | DeclarationsPending

// Rule C24: the direct run a relayed invokeTool starts on the target. It takes the authority whole: its deadline, its
// write call, its chain, and its live set, which the run's own set is linked over (rule C28). Its tool resolves in the
// agent the claim fixed and is checked against the writer's uses list there (rules C15 and C32). Its result crosses back
// to the writer's thread (rule C37), published under the call's origin (rule C43).
export const crossingCall = (call: Call, name: string, args: Record<string, unknown>): DirectCall => {
  const { authority } = call
  const origin = callOrigin(call)
  let refusal: Refusal | undefined
  // Rule C37: a fence that refuses the return fails the call, and the run settles as it would have. Fix round 2, recheck
  // finding 3: so does the final refusal of a publication that used its retries, so the tool is not a fatal failure.
  const refuseReturn = (result: ToolResult) => (error: HandleExpired | ThreadTerminated | DeclarationsPending) =>
    Effect.sync(() => {
      refusedAfterTool(error)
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
      call,
      label: crossedLabel(authority.target.id),
      dispatch: (names) => dispatch(call, authority.target.id, names),
      caller: authority.writer.tool,
      stores: (stored) =>
        Effect.map(
          RunStore.use((runs) => runs.fullSet(origin)),
          (full) => {
            if (holdsSecret(full, stored)) refusal ??= new SecretInArguments()
            return refusal === undefined
          },
        ),
      // Rule C42: the publication is a wait of the runtime inside the span.
      returned: (result, flowId) =>
        within(
          call,
          spanned(
            authority.deadline,
            RunStore.use((runs) =>
              runs.returnResult(result, authority.target.id, authority.writer.threadId, origin, flowId),
            ),
          ),
        ).pipe(
          Effect.catchTags({
            HandleExpired: refuseReturn(result),
            ThreadTerminated: refuseReturn(result),
            DeclarationsPending: refuseReturn(result),
          }),
        ),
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

// Rule C36: the name and the arguments are read once in the call into inert data.
const takeCall = (
  name: unknown,
  input: unknown,
  secrets: ReadonlySet<string>,
): Result.Result<{ name: string; args: Record<string, unknown> }, InvalidArguments | ValueNotJson> => {
  if (typeof name !== "string") return invalidInput("invokeTool takes a string name")
  if (!Predicate.isObject(input)) return invalidInput("invokeTool takes an object of arguments")
  const plain = toPlainObject(input)
  if (Result.isFailure(plain)) return Result.fail(notJson("the invokeTool arguments", plain.failure, secrets))
  return Result.succeed({ name, args: plain.success })
}

// Rule C43: every outcome of the call reaches the caller through one receipt. It checks the caller's chain alone, from
// memory, before and after the transaction that reads the full set, which reads liveness only when a memo miss makes it
// read the gate again. It redacts a fulfilled result or screens a rejection's error as R5 does. A fulfilled result stays
// fulfilled and a rejection stays a rejection, unless a link has ended.
const receive = <E, R>(authority: Authority, work: Effect.Effect<ToolResult, E, R>) =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(work)
    const runs = yield* RunStore
    const origin = originOf(authority)
    const ended = () => callerEnded(authority.chain)
    if (ended()) return yield* new HandleExpired()
    // Fix round 1, B1: the receipt's transaction retries alone, so a miss never runs the producer again. B9: it is a
    // wait of the span, so the caller is not left pending past its deadline.
    const read = <A, E2, R2>(effect: Effect.Effect<A, E2, R2>) => spanned(authority.deadline, transaction(effect))
    if (Exit.isSuccess(exit)) {
      // Final recheck blocker 1: a fulfilled result may follow the tool's effects, so its refusal invites no retry.
      const full = yield* read(runs.fullSet(origin)).pipe(
        Effect.tapError((e) => Effect.sync(() => refusedAfterTool(e))),
      )
      if (ended()) return yield* new HandleExpired()
      return redactedResult(exit.value, full)
    }
    const error = Cause.findErrorOption(exit.cause)
    if (Option.isSome(error)) {
      const fields = Predicate.isObject(error.value) ? { ...error.value } : undefined
      yield* read(runs.refuseHeld(origin, describeCause(error.value), fields))
      if (ended()) return yield* new HandleExpired()
    }
    return yield* exit
  })

// Rule C24: invokeTool through a relayed handle. The arguments are taken in the call, and the call's check refuses them
// before the claim with the full set (rule C40). The call is pending on every flow of its chain from the call itself, and
// its deadline bounds it as one span (rule C42).
export const relayedInvoke = (
  authority: Authority,
  direct: (call: Call, name: string, args: Record<string, unknown>) => ReturnType<ThreadControl["direct"]>,
  name: unknown,
  input: unknown,
  run: Runner,
): Promise<ToolResult> => {
  const taken = takeCall(name, input, authority.secrets)
  const release = pendingOn(authority.chain, crossedLabel(authority.target.id))
  const work = Effect.gen(function* () {
    const { name, args } = yield* Effect.fromResult(taken)
    const full = yield* (yield* RunStore).precheck(authority.target.id, originOf(authority))
    if (holdsSecret(full, undefined, name)) return yield* new SecretInValue()
    if (holdsSecret(full, args)) return yield* new SecretInArguments()
    const problem = yield* callProblem(authority, name)
    return problem !== undefined ? failed(problem) : yield* direct(yield* currentCall, name, args)
  })
  return run(receive(authority, detachedUntil(authority.deadline, work))).finally(release)
}
