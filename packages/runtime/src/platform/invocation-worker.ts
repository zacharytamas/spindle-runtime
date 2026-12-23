import { once } from "node:events"
import { Worker } from "node:worker_threads"
import { Clock, ConfigProvider, Duration, Effect } from "effect"
import { PlatformLive } from "#platform"
import { commandEnvironment, takeSnapshot } from "#runtime/execution/config-snapshot.ts"
import { describeTool } from "#runtime/invocation/describe.ts"
import { invoke } from "#runtime/invocation/invoke.ts"
import { reportProgress } from "#runtime/invocation/progress.ts"
import { failure, invalidConfig } from "#runtime/invocation/result.ts"
import type { ToolRegistration } from "#runtime/operator/tools.ts"
import type { WorkerRequest } from "#runtime/platform/invocation-host.ts"
import { Registry } from "#runtime/registry/Registry.ts"

const request = Effect.callback<WorkerRequest>((resume) => {
  process.once("message", (value: WorkerRequest) => resume(Effect.succeed(value)))
  process.send?.("ready")
})

type Turn = Extract<WorkerRequest, { readonly kind: "start" | "answer" }>

const turn = Effect.fnUntraced(function* (operation: Turn, deadline: bigint) {
  const { settings } = yield* takeSnapshot([])
  const routes = new Map(operation.routes)
  const registryFor = (tool: ToolRegistration) => Registry.layer(tool.project, routes)
  const host = {
    tools: new Map(operation.tools),
    workspace: operation.workspace,
    directory: operation.directory,
    settings,
    ttl: Duration.seconds(operation.ttlSeconds),
    deadline,
  }
  if (operation.kind === "answer") {
    const { answerInteractive } = yield* Effect.promise(() => import("#runtime/invocation/answer.ts"))
    return yield* answerInteractive({ ...host, registryFor }, operation.payload)
  }
  const { alias } = operation
  const tool = host.tools.get(alias)
  if (!tool) {
    return failure("invalid_config")
  }
  const { startInteractive } = yield* Effect.promise(() => import("#runtime/invocation/interactive.ts"))
  return yield* startInteractive({ ...host, alias, registry: registryFor(tool) }, operation.payload)
})

const run = Effect.fnUntraced(function* (operation: WorkerRequest) {
  if (operation.kind === "describe") {
    return yield* describeTool(operation.alias, operation.tool)
  }
  const deadline = (yield* Clock.monotonicTimeNanos) + BigInt(operation.remaining)
  if (operation.kind !== "invoke") {
    return yield* turn(operation, deadline)
  }
  const { alias, tool } = operation
  const registry = Registry.layer(tool.project, new Map(operation.routes))
  return yield* invoke({ alias, tool, workspace: operation.workspace, registry, deadline }, operation.payload)
})

// On POSIX the host ends this process's group with the call. A tool that would give a child its own group, to stop it
// later, reads this to leave the child in reach. It names a process, since a child inherits the variable.
if (process.platform !== "win32") {
  process.env.SPINDLE_WORKER_GROUP = String(process.pid)
}
// The parent owns the worker through receipt of the reply. No definition loads before the guard watches the parent.
await once(new Worker(new URL(import.meta.resolve("#runtime/platform/invocation-guard.ts"))), "online")
const call = await Effect.runPromise(request)
const work = call.progress
  ? reportProgress(run(call), (progress) => process.send?.({ id: call.id, progress }))
  : run(call)
const result = await Effect.runPromise(
  work.pipe(
    Effect.catch((error) => Effect.succeed(invalidConfig(error))),
    Effect.provide([PlatformLive, ConfigProvider.layer(commandEnvironment)]),
    Effect.catchCause(() => Effect.succeed(failure("failed"))),
  ),
)
process.send?.({ id: call.id, result })
