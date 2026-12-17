import { Clock, Effect, Layer, Option, Result } from "effect"
import type { FileSystem, Path } from "effect"
import { SqliteLive } from "#platform"
import { CONTROL_POLL } from "#runtime/execution/abort-link.ts"
import { localWaits } from "#runtime/execution/blocking.ts"
import { currentSecrets } from "#runtime/execution/current-secrets.ts"
import { beforeDeadline } from "#runtime/execution/deadline.ts"
import { newSecrets } from "#runtime/execution/env.ts"
import type { RootAnswer } from "#runtime/execution/Execution.ts"
import { redactor, sanitize } from "#runtime/execution/redact.ts"
import { learnRegistrySecrets } from "#runtime/execution/registry-secrets.ts"
import { layer as supervisorLayer, ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import type { SendOptions } from "#runtime/execution/ThreadSupervisor.ts"
import { messageInput, objectInputError, snapshotObject } from "#runtime/invocation/input.ts"
import { failure, maxMessageLength } from "#runtime/invocation/result.ts"
import type { InvocationResult } from "#runtime/invocation/result.ts"
import { createInvocationRoot } from "#runtime/invocation/root.ts"
import type { WorkspaceBinding } from "#runtime/invocation/workspace.ts"
import type { ToolRegistration } from "#runtime/operator/tools.ts"
import { Registry } from "#runtime/registry/service.ts"
import type { JsonObject } from "#runtime/store/json.ts"
import { MessageStore } from "#runtime/store/MessageStore.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { layer as stores } from "#runtime/store/sqlite.ts"
import { SubagentStore } from "#runtime/store/SubagentStore.ts"
import { someIndex } from "#runtime/untrusted.ts"

// The host selects all of these before accepting input. Loading the registry layer is part of the deadline.
export interface InvocationHost {
  readonly registry: Layer.Layer<Registry, unknown, FileSystem.FileSystem | Path.Path>
  readonly deadline: bigint
  readonly signal?: AbortSignal
}

interface Invocation extends InvocationHost {
  readonly alias: string
  readonly tool: ToolRegistration
  readonly workspace: WorkspaceBinding
}

export interface Payload {
  readonly message: string
  readonly input?: JsonObject
}

type Failure = ReturnType<typeof failure>

const snapshot = (mode: ToolRegistration["input"], input: unknown): Payload | undefined => {
  if (mode === "message") {
    return messageInput.safeParse(input).data
  }
  return snapshotObject(input)
}

// A creation hook can already be waiting on a blocking child. The wait list is process-wide,
// but only this invocation's private database can answer for one of its own children.
const blocked = Effect.gen(function* () {
  const store = yield* SubagentStore
  while (true) {
    const children = [...localWaits()]
    if (children.length && (yield* store.parkedHumans(children, true)).length) {
      return failure("needs_input")
    }
    yield* Effect.sleep(CONTROL_POLL)
  }
})

interface Candidate {
  readonly threadId: string
  readonly flowId: string
  answer?: RootAnswer
}

const sendToRoot = Effect.fnUntraced(function* (id: string, message: string, options?: SendOptions) {
  const supervisor = yield* ThreadSupervisor
  const { outcome, stillQueued, failedDelivery } = yield* supervisor.send(id, message, options)
  if (failedDelivery || stillQueued || !outcome || outcome.status !== "idle") {
    return failure("failed")
  }
  if (yield* supervisor.awaitQuiet(id)) {
    return failure("failed")
  }
  return {
    id,
    holderId: supervisor.holderId,
    flowId: outcome.flowId,
    reason: outcome.reason,
    stopTool: outcome.stopTool,
  }
})

const createAndSend = Effect.fnUntraced(function* (host: Invocation, payload: Payload, secrets: Set<string>) {
  const { alias, tool, workspace, deadline } = host
  const created = yield* Effect.result(
    createInvocationRoot(alias, tool, workspace, { deadline, secrets, input: payload.input }),
  )
  if (Result.isFailure(created)) {
    const error = created.failure
    if (error._tag === "SetupError") {
      const code = error.callerInput ? "invalid_input" : "invalid_config"
      return failure(code, sanitize(redactor(secrets)(error.message)).slice(0, maxMessageLength))
    }
    return failure("failed")
  }
  return yield* sendToRoot(created.success.id, payload.message)
})

type Delivery =
  | { readonly host: Invocation; readonly payload: Payload }
  | { readonly root: string; readonly message: string; readonly admitIf: NonNullable<SendOptions["admitIf"]> }

export const settleRoot = Effect.fnUntraced(function* (delivery: Delivery) {
  const secrets = new Set<string>()
  let latest: Candidate | undefined
  let closeFailed = false
  const supervisor = supervisorLayer(
    { secrets },
    {
      onRootRun: (threadId, flowId) => {
        // A successor invalidates the old slot even if the old flow finishes reporting later.
        const slot: Candidate = { threadId, flowId }
        latest = slot
        return (answer) => {
          slot.answer = answer
        }
      },
      onCloseFailure: () => {
        closeFailed = true
      },
    },
  )
  const send =
    "root" in delivery
      ? sendToRoot(delivery.root, delivery.message, { admitIf: delivery.admitIf })
      : createAndSend(delivery.host, delivery.payload, secrets)
  const result = yield* Effect.raceFirst(blocked, Effect.andThen(learnRegistrySecrets(newSecrets(secrets)), send)).pipe(
    Effect.provide(supervisor),
  )
  if (closeFailed) {
    return failure("failed")
  }
  if ("ok" in result) {
    return result
  }
  // A due effect can still claim the root after the quiet check. Only the closed supervisor
  // guarantees that no later run can replace this slot or extend the live classifications.
  if (latest?.threadId !== result.id || latest.flowId !== result.flowId) {
    return failure("failed")
  }
  const parked = yield* (yield* SubagentStore).parkedHumans([result.id], false)
  if (result.reason === "awaiting_human" || someIndex(parked, (row) => row.id !== result.id)) {
    return failure("needs_input")
  }
  if (yield* (yield* RunStore).treeHasQueue(result.id)) {
    return failure("failed")
  }
  return {
    id: result.id,
    holderId: result.holderId,
    reason: result.reason,
    stopTool: result.stopTool,
    answer: latest.answer,
    due: parked[0]?.due,
    secrets: Effect.map(currentSecrets(result.id), (current) => new Set([...secrets, ...current])),
  }
})

const execute = Effect.fnUntraced(function* (host: Invocation, payload: Payload) {
  const settled = yield* settleRoot({ host, payload })
  if ("ok" in settled) {
    return settled
  }
  const { id, answer } = settled
  const reason = host.tool.completion === "session" ? "state_stop_session" : "stop_on_response"
  if (settled.reason !== reason || !answer) {
    return failure("no_result")
  }
  // An after_create_message hook can revise or delete the inserted reply before settlement.
  let value: string | undefined
  if ("replySeq" in answer) {
    const reply = yield* (yield* MessageStore).messageAt(id, answer.replySeq)
    if (reply?.role === "assistant" && reply.status === "completed") {
      value = reply.content ?? undefined
    }
  } else {
    value = answer.session
  }
  if (!value?.trim()) {
    return failure("no_result")
  }
  return { ok: true as const, text: redactor(yield* settled.secrets)(value) }
})

const cancelled = (signal: AbortSignal) =>
  Effect.callback<Failure>((resume) => {
    const abort = () => resume(Effect.succeed(failure("cancelled")))
    signal.addEventListener("abort", abort, { once: true })
    if (signal.aborted) {
      abort()
    }
    return Effect.sync(() => signal.removeEventListener("abort", abort))
  })

export const withinDeadline = <A, R>(
  host: Pick<InvocationHost, "deadline" | "signal">,
  run: Effect.Effect<A | Failure, never, R>,
) =>
  Effect.gen(function* () {
    const { signal, deadline } = host
    if (signal?.aborted) {
      return failure("cancelled")
    }
    if ((yield* Clock.monotonicTimeNanos) >= deadline) {
      return failure("timeout")
    }
    const result = yield* beforeDeadline(signal ? Effect.raceFirst(cancelled(signal), run) : run, deadline)
    if (signal?.aborted) {
      return failure("cancelled")
    }
    return Option.isNone(result) ? failure("timeout") : result.value
  })

export const withRegistry = <A, R>(host: InvocationHost, body: Effect.Effect<A | Failure, unknown, R>) =>
  Effect.gen(function* () {
    if (someIndex((yield* Registry).issues, (issue) => issue.severity === "error")) {
      return failure("invalid_config")
    }
    return yield* body.pipe(Effect.catchCause(() => Effect.succeed(failure("failed"))))
  }).pipe(
    Effect.provide(host.registry),
    Effect.catchCause(() => Effect.succeed(failure("invalid_config"))),
  )

// Snapshot before returning the lazy effect. The caller can reuse or mutate its object immediately.
export const runInvocation = <A, R>(
  host: InvocationHost,
  tool: ToolRegistration | undefined,
  input: unknown,
  body: (payload: Payload, selected: ToolRegistration) => Effect.Effect<A | Failure, unknown, R | Registry>,
) => {
  const payload = tool && !host.signal?.aborted ? snapshot(tool.input, input) : undefined
  return withinDeadline(
    host,
    Effect.gen(function* () {
      if (!tool) {
        return failure("invalid_config")
      }
      if (!payload) {
        return tool.input === "structured" ? failure("invalid_input", objectInputError) : failure("invalid_input")
      }
      return yield* withRegistry(host, body(payload, tool))
    }),
  )
}

const memory = stores.pipe(Layer.provide(SqliteLive({ filename: ":memory:" })))

export const invoke = (
  host: Invocation,
  input: unknown,
): Effect.Effect<InvocationResult, never, FileSystem.FileSystem | Path.Path> =>
  runInvocation(host, host.tool, input, (payload) => execute(host, payload).pipe(Effect.provide(Layer.fresh(memory))))
