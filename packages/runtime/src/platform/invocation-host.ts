import { fork } from "node:child_process"
import { fileURLToPath } from "node:url"
import { Clock, Effect, Predicate } from "effect"
import { descriptionResult, failure, invocationResult } from "#runtime/invocation/result.ts"
import type { DescriptionResult, InvocationResult } from "#runtime/invocation/result.ts"
import type { WorkspaceBinding } from "#runtime/invocation/workspace.ts"
import type { ToolRegistration } from "#runtime/operator/tools.ts"
import type { Route } from "#runtime/providers/routes.ts"
import type { JsonObject } from "#runtime/store/json.ts"

const entry = fileURLToPath(import.meta.resolve("#runtime/platform/invocation-worker.ts"))
const execArgv = entry.endsWith(".ts") ? ["--conditions=spindle-source"] : process.execArgv

type Operation =
  | { readonly kind: "describe"; readonly alias: string }
  | {
      readonly kind: "message" | "input"
      readonly alias: string
      readonly workspace: string | WorkspaceBinding
      readonly payload: JsonObject
    }

// Long-lived hosts select the registration and routes once. One-shot CLI workers load their own.
type Request = Operation & {
  readonly binding?: { readonly tool: ToolRegistration; readonly routes: readonly [string, Route][] }
}

export type WorkerRequest = Request & {
  readonly id: string
  readonly remaining: string
}

// Keep all three standard streams away from definition code. Only the IPC channel carries the call and reply.
const start = (request: Request, deadline: bigint, clock: Clock.Clock) => {
  const id = crypto.randomUUID()
  const closed = Promise.withResolvers<undefined>()
  const answer = Promise.withResolvers<InvocationResult | DescriptionResult>()
  const lost = () => answer.resolve(failure("failed"))
  // Keep terminal signals in the parent. A worker exiting first would turn Ctrl-C into a lost reply.
  const child = fork(entry, [], { execArgv, stdio: "ignore", detached: process.platform !== "win32" })
  child.on("error", lost)
  child.once("disconnect", lost)
  child.once("close", () => {
    lost()
    closed.resolve(undefined)
  })
  let sent = false
  child.on("message", (value: unknown) => {
    if (!sent && value === "ready") {
      sent = true
      // Monotonic origins can differ across processes. Charge startup to the parent's deadline.
      const remaining = deadline - clock.monotonicTimeNanosUnsafe()
      if (remaining <= 0n) {
        answer.resolve(failure("timeout"))
        return
      }
      child.send({ ...request, id, remaining: remaining.toString() } satisfies WorkerRequest)
    }
    // A library loaded by the agent can also use process.send. Only accept our worker's own reply.
    if (Predicate.isObject(value) && value.id === id) {
      const schema = request.kind === "describe" ? descriptionResult : invocationResult
      const parsed = schema.safeParse(value.result)
      answer.resolve(parsed.success ? parsed.data : failure("failed"))
    }
  })
  return { child, closed, answer }
}

// The host owns the deadline across input, startup and cleanup.
export const invokeInWorker = (request: Request, deadline: bigint) =>
  Effect.acquireUseRelease(
    Effect.map(Clock.Clock, (clock) => start(request, deadline, clock)),
    ({ answer }) => Effect.promise(() => answer.promise),
    // Even a successful agent can leave timers behind. Reap the worker before publishing any result.
    ({ child, closed }) =>
      Effect.promise(() => {
        child.kill("SIGKILL")
        return closed.promise
      }),
  ).pipe(Effect.catchCause(() => Effect.succeed(failure("failed"))))
