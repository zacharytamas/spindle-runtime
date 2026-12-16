import { Clock, ConfigProvider, Effect } from "effect"
import { PlatformLive } from "#platform"
import { commandEnvironment } from "#runtime/execution/config-snapshot.ts"
import { describeTool } from "#runtime/invocation/describe.ts"
import { invoke } from "#runtime/invocation/invoke.ts"
import { failure, invalidConfig } from "#runtime/invocation/result.ts"
import type { WorkerRequest } from "#runtime/platform/invocation-host.ts"
import { Registry } from "#runtime/registry/Registry.ts"

const request = Effect.callback<WorkerRequest>((resume) => {
  process.once("message", (value: WorkerRequest) => resume(Effect.succeed(value)))
  process.send?.("ready")
})

const run = Effect.fnUntraced(function* (operation: WorkerRequest) {
  const { alias, tool } = operation
  if (operation.kind === "describe") {
    return yield* describeTool(alias, tool)
  }
  const deadline = (yield* Clock.monotonicTimeNanos) + BigInt(operation.remaining)
  const registry = Registry.layer(tool.project, new Map(operation.routes))
  return yield* invoke({ alias, tool, workspace: operation.workspace, registry, deadline }, operation.payload)
})

// The parent owns the worker through receipt of the reply. Exit if the parent disappears.
process.once("disconnect", () => process.exit(1))
const call = await Effect.runPromise(request)
const result = await Effect.runPromise(
  run(call).pipe(
    Effect.catch((error) => Effect.succeed(invalidConfig(error))),
    Effect.provide([PlatformLive, ConfigProvider.layer(commandEnvironment)]),
    Effect.catchCause(() => Effect.succeed(failure("failed"))),
  ),
)
process.send?.({ id: call.id, result })
