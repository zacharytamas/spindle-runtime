import { Effect } from "effect"
import type { RootOptions } from "#runtime/execution/trigger.ts"
import { createThread } from "#runtime/execution/trigger.ts"
import { SetupError } from "#runtime/execution/turn.ts"
import { registeredTarget } from "#runtime/invocation/target.ts"
import type { resolveWorkspace } from "#runtime/invocation/workspace.ts"
import type { ToolRegistration } from "#runtime/operator/tools.ts"
import { Registry } from "#runtime/registry/service.ts"

type Workspace = Effect.Success<ReturnType<typeof resolveWorkspace>>

const argumentsFor = Effect.fnUntraced(function* (tool: ToolRegistration, workspace: Workspace) {
  if (tool.input === "structured") {
    return yield* new SetupError({ message: "Structured invocation is not supported yet." })
  }
  const { settings } = yield* registeredTarget(tool, yield* Registry)
  if (!settings) {
    return { arguments: {} }
  }
  const { configId, fields } = settings
  const config = yield* workspace.settingsFor(configId).pipe(Effect.mapError((message) => new SetupError({ message })))
  const fieldPath = (field: string) => `agents.${JSON.stringify(configId)}.${JSON.stringify(field)}`
  for (const key of Object.keys(config)) {
    if (!fields.has(key)) {
      return yield* new SetupError({ message: `Unknown setting ${fieldPath(key)}` })
    }
  }
  return {
    arguments: { workspace: workspace.root, config },
    // A refinement can put arbitrary text in its issue path. Only repeat declared names.
    argumentIssue: ([scope, field]: readonly PropertyKey[]) => {
      if (scope === "workspace") {
        return "The workspace does not match the side A requiredSchema"
      }
      if (scope === "config" && typeof field === "string" && fields.has(field)) {
        return `Invalid setting ${fieldPath(field)}`
      }
      return undefined
    },
  }
})

// The host supplies the registered project's registry and a fresh store. Normal root creation
// validates the original arguments before it creates any rows, runs hooks or spawns children.
export const createInvocationRoot = (
  alias: string,
  tool: ToolRegistration,
  workspace: Workspace,
  lifecycle: Pick<RootOptions, "deadline" | "secrets"> = {},
) =>
  Effect.gen(function* () {
    const options = yield* argumentsFor(tool, workspace)
    return yield* createThread(tool.agent, { ...options, ...lifecycle })
  }).pipe(
    Effect.catchTag("SetupError", (error) =>
      Effect.fail(new SetupError({ message: `Tool ${alias}: ${error.message}` })),
    ),
  )
