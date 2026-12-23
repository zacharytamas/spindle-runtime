import { fork } from "node:child_process"
import type { ChildProcess, StdioOptions } from "node:child_process"
import { fileURLToPath } from "node:url"
import { Clock, Effect, Option, Predicate } from "effect"
import type { ZodType } from "zod"
import { beforeDeadline } from "#runtime/execution/deadline.ts"
import { interactiveWorkerReply } from "#runtime/invocation/interactive-result.ts"
import { descriptionResult, failure, invocationResult } from "#runtime/invocation/result.ts"
import type { WorkspaceBinding } from "#runtime/invocation/workspace.ts"
import type { ToolRegistration } from "#runtime/operator/tools.ts"
import type { Route } from "#runtime/providers/routes.ts"
import type { JsonObject } from "#runtime/store/json.ts"

const entry = fileURLToPath(import.meta.resolve("#runtime/platform/invocation-worker.ts"))
const execArgv = entry.endsWith(".ts") ? ["--conditions=spindle-source"] : process.execArgv

interface Registration {
  readonly alias: string
  readonly tool: ToolRegistration
}

interface Invocation extends Registration {
  readonly workspace: WorkspaceBinding
  readonly routes: readonly [string, Route][]
  readonly payload: JsonObject
}

interface Turn {
  readonly workspace: WorkspaceBinding
  readonly tools: readonly [string, ToolRegistration][]
  readonly routes: readonly [string, Route][]
  readonly directory: string
  readonly ttlSeconds: number
  readonly payload: JsonObject
}

type Start = Turn & { readonly alias: string }

type Request =
  | (Registration & { readonly kind: "describe" })
  | (Invocation & { readonly kind: "invoke" })
  | (Start & { readonly kind: "start" })
  | (Turn & { readonly kind: "answer" })

type Progress = (line: string) => void

export type WorkerRequest = Request & {
  readonly id: string
  // Whether the host wants status lines. Without a listener the worker runs as it would unwatched.
  readonly progress: boolean
  readonly remaining: string
}

// Keep all three standard streams away from definition code. Only the IPC channel carries the call and reply.
const start = (request: Request, deadline: bigint, clock: Clock.Clock, onProgress?: Progress) => {
  const id = crypto.randomUUID()
  const closed = Promise.withResolvers<undefined>()
  const answer = Promise.withResolvers<unknown>()
  const lost = () => answer.resolve(failure("failed"))
  // The fourth stream is the guard's pipe. It closes when this process ends, however it ends.
  const stdio: StdioOptions = ["ignore", "ignore", "ignore", "pipe", "ipc"]
  // Keep terminal signals in the parent. A worker exiting first would turn Ctrl-C into a lost reply.
  const child = fork(entry, [], { execArgv, stdio, detached: process.platform !== "win32" })
  child.on("error", lost)
  child.once("disconnect", lost)
  // A process that a tool detached can hold the guard's pipe open, so the exit ends the wait. A worker that never
  // started has no exit, only a close.
  const over = () => {
    // A fork that found no free descriptor leaves stdio unset, whatever its type says.
    const streams: ChildProcess["stdio"] | undefined = child.stdio
    streams?.[3]?.destroy()
    closed.resolve(undefined)
  }
  child.once("exit", over)
  child.once("close", () => {
    lost()
    over()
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
      child.send({
        ...request,
        id,
        remaining: remaining.toString(),
        progress: onProgress !== undefined,
      } satisfies WorkerRequest)
    }
    // A library loaded by the agent can also use process.send. Only accept our worker's own messages.
    if (Predicate.isObject(value) && value.id === id) {
      if (typeof value.progress === "string") {
        onProgress?.(value.progress)
      } else {
        answer.resolve(value.result)
      }
    }
  })
  return { child, closed, answer }
}

// The worker leads its own process group on POSIX, which holds every process its tools started and did not detach.
const kill = (child: ChildProcess) => {
  if (process.platform !== "win32" && child.pid !== undefined) {
    try {
      process.kill(-child.pid, "SIGKILL")
      return
    } catch {
      // The group is already gone.
    }
  }
  child.kill("SIGKILL")
}

// The host owns the deadline across input, startup and cleanup.
const runWorker = <A>(request: Request, deadline: bigint, schema: ZodType<A>, onProgress?: Progress) =>
  Effect.acquireUseRelease(
    Effect.map(Clock.Clock, (clock) => start(request, deadline, clock, onProgress)),
    ({ answer }) =>
      Effect.map(
        Effect.promise(() => answer.promise),
        (value) => {
          const parsed = schema.safeParse(value)
          return parsed.success ? parsed.data : failure("failed")
        },
      ),
    // Even a successful agent can leave timers behind. Reap the worker before publishing any result.
    ({ child, closed }) =>
      Effect.promise(() => {
        kill(child)
        return closed.promise
      }),
  ).pipe(
    (worker) => beforeDeadline(worker, deadline),
    Effect.map((reply) => Option.getOrElse(reply, () => failure("timeout"))),
    Effect.catchCause(() => Effect.succeed(failure("failed"))),
  )

export const runDescribeWorker = (registration: Registration, deadline: bigint) =>
  runWorker({ ...registration, kind: "describe" }, deadline, descriptionResult)

export const runInvokeWorker = (invocation: Invocation, deadline: bigint, onProgress?: Progress) =>
  runWorker({ ...invocation, kind: "invoke" }, deadline, invocationResult, onProgress)

export const runStartWorker = (operation: Start, deadline: bigint, onProgress?: Progress) =>
  runWorker({ ...operation, kind: "start" }, deadline, interactiveWorkerReply, onProgress)

export const runAnswerWorker = (operation: Turn, deadline: bigint, onProgress?: Progress) =>
  runWorker({ ...operation, kind: "answer" }, deadline, interactiveWorkerReply, onProgress)
