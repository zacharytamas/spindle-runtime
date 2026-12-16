import { Clock, Effect, Layer, Option, Result } from "effect"
import type { FileSystem, Path } from "effect"
import { z } from "zod"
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
import { createInvocationRoot } from "#runtime/invocation/root.ts"
import type { resolveWorkspace } from "#runtime/invocation/workspace.ts"
import type { ToolRegistration } from "#runtime/operator/tools.ts"
import { Registry } from "#runtime/registry/service.ts"
import { MessageStore } from "#runtime/store/MessageStore.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { layer as stores } from "#runtime/store/sqlite.ts"
import { SubagentStore } from "#runtime/store/SubagentStore.ts"
import { someIndex } from "#runtime/untrusted.ts"

const messages = {
  invalid_input: "Expected only a nonblank message string.",
  invalid_config: "Cannot load the registered agent or its settings.",
  needs_input: "The agent needs human input.",
  no_result: "The agent stopped without the requested result.",
  failed: "The invocation failed.",
  cancelled: "The invocation was cancelled.",
  timeout: "The invocation exceeded its deadline.",
}

type Code = keyof typeof messages
type InvocationResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly code: Code; readonly message: string }

const failure = (code: Code, message = messages[code]) => ({ ok: false as const, code, message })

// The host selects all of these before accepting input. Loading the registry layer is part of the deadline.
interface Invocation {
  readonly alias: string
  readonly tool: ToolRegistration
  readonly workspace: Effect.Success<ReturnType<typeof resolveWorkspace>>
  readonly registry: Layer.Layer<Registry, unknown, FileSystem.FileSystem | Path.Path>
  readonly deadline: bigint
  readonly signal?: AbortSignal
}

const inputSchema = z.strictObject({ message: z.string().refine((text) => text.trim() !== "") })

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

const deliver = Effect.fnUntraced(function* (host: Invocation, message: string, secrets: Set<string>) {
  const { alias, tool, workspace, deadline } = host
  yield* learnRegistrySecrets(newSecrets(secrets))
  const created = yield* Effect.result(createInvocationRoot(alias, tool, workspace, { deadline, secrets }))
  if (Result.isFailure(created)) {
    const error = created.failure
    if (error._tag === "SetupError") {
      return failure("invalid_config", sanitize(redactor(secrets)(error.message)).slice(0, 512))
    }
    return failure("failed")
  }
  const { id } = created.success
  const supervisor = yield* ThreadSupervisor
  const { outcome, stillQueued, failedDelivery } = yield* supervisor.send(id, message)
  if (failedDelivery || stillQueued || !outcome || outcome.status !== "idle") {
    return failure("failed")
  }
  if (yield* supervisor.awaitQuiet(id)) {
    return failure("failed")
  }
  return { id, flowId: outcome.flowId, reason: outcome.reason }
})

const execute = Effect.fnUntraced(function* (host: Invocation, message: string) {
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
  const result = yield* Effect.raceFirst(blocked, deliver(host, message, secrets)).pipe(Effect.provide(supervisor))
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
  const reason = host.tool.completion === "session" ? "state_stop_session" : "stop_on_response"
  if (result.reason !== reason || !latest.answer) {
    return failure("no_result")
  }
  // An after_create_message hook can revise or delete the inserted reply before settlement.
  const { answer } = latest
  let value: string | undefined
  if ("replySeq" in answer) {
    const reply = yield* (yield* MessageStore).messageAt(result.id, answer.replySeq)
    if (reply?.role === "assistant" && reply.status === "completed") {
      value = reply.content ?? undefined
    }
  } else {
    value = answer.session
  }
  if (!value?.trim()) {
    return failure("no_result")
  }
  const current = yield* currentSecrets(result.id)
  const text = redactor(new Set([...secrets, ...current]))(value)
  return { ok: true as const, text }
})

const cancelled = (signal: AbortSignal) =>
  Effect.callback<InvocationResult>((resume) => {
    const abort = () => resume(Effect.succeed(failure("cancelled")))
    signal.addEventListener("abort", abort, { once: true })
    if (signal.aborted) {
      abort()
    }
    return Effect.sync(() => signal.removeEventListener("abort", abort))
  })

export const invoke = Effect.fnUntraced(function* (host: Invocation, input: unknown) {
  const { signal, deadline } = host
  if (signal?.aborted) {
    return failure("cancelled")
  }
  if ((yield* Clock.monotonicTimeNanos) >= deadline) {
    return failure("timeout")
  }
  const parsed = inputSchema.safeParse(input)
  if (!parsed.success) {
    return failure("invalid_input")
  }
  const run = Effect.gen(function* () {
    if (someIndex((yield* Registry).issues, (issue) => issue.severity === "error")) {
      return failure("invalid_config")
    }
    const db = stores.pipe(Layer.provide(SqliteLive({ filename: ":memory:" })))
    return yield* execute(host, parsed.data.message).pipe(
      Effect.provide(Layer.fresh(db)),
      Effect.catchCause(() => Effect.succeed(failure("failed"))),
    )
  }).pipe(
    Effect.provide(host.registry),
    Effect.catchCause(() => Effect.succeed(failure("invalid_config"))),
  )
  const result = yield* beforeDeadline(signal ? Effect.raceFirst(cancelled(signal), run) : run, deadline)
  if (signal?.aborted) {
    return failure("cancelled")
  }
  return Option.isNone(result) ? failure("timeout") : result.value
})
