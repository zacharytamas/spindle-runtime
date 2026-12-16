import { Clock, ConfigProvider, Effect } from "effect"
import { PlatformLive } from "#platform"
import { commandEnvironment } from "#runtime/execution/config-snapshot.ts"
import { sanitize } from "#runtime/execution/redact.ts"
import { describeTool } from "#runtime/invocation/describe.ts"
import { invoke } from "#runtime/invocation/invoke.ts"
import { failure } from "#runtime/invocation/result.ts"
import { resolveWorkspace } from "#runtime/invocation/workspace.ts"
import { loadOperatorConfig } from "#runtime/operator/config.ts"
import type { WorkerRequest } from "#runtime/platform/invocation-host.ts"
import { Registry } from "#runtime/registry/Registry.ts"

const request = Effect.callback<WorkerRequest>((resume) => {
  process.once("message", (value: WorkerRequest) => resume(Effect.succeed(value)))
  process.send?.("ready")
})

const registration = Effect.fnUntraced(function* ({ alias, binding }: WorkerRequest) {
  if (binding) {
    return { tool: binding.tool, routes: new Map(binding.routes) }
  }
  const { tools, routes } = yield* loadOperatorConfig
  return { tool: tools.get(alias), routes }
})

const run = Effect.fnUntraced(function* (operation: WorkerRequest) {
  const { alias, remaining } = operation
  const deadline = (yield* Clock.monotonicTimeNanos) + BigInt(remaining)
  const { tool, routes } = yield* registration(operation)
  if (!tool) {
    return failure("invalid_config", "Unknown agent tool. Run spindle tools list to see registered aliases.")
  }
  if (operation.kind === "describe") {
    return yield* describeTool(alias, tool)
  }
  if (operation.kind === "message" && tool.input === "structured") {
    return failure("invalid_input", "Use --input with a JSON object for a structured tool.")
  }
  const workspace = yield* resolveWorkspace(operation.workspace)
  return yield* invoke(
    { alias, tool, workspace, registry: Registry.layer(tool.project, routes), deadline },
    operation.payload,
  )
})

// The parent owns the worker through receipt of the reply. Exit if the parent disappears.
process.once("disconnect", () => process.exit(1))
const call = await Effect.runPromise(request)
const result = await Effect.runPromise(
  run(call).pipe(
    Effect.catch((error) =>
      Effect.succeed(
        failure("invalid_config", sanitize(typeof error === "string" ? error : error.message).slice(0, 512)),
      ),
    ),
    Effect.provide([PlatformLive, ConfigProvider.layer(commandEnvironment)]),
    Effect.catchCause(() => Effect.succeed(failure("failed"))),
  ),
)
process.send?.({ id: call.id, result })
