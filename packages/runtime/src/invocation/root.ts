import { Effect } from "effect"
import type { RootOptions } from "#runtime/execution/trigger.ts"
import { createThread } from "#runtime/execution/trigger.ts"
import { SetupError } from "#runtime/execution/turn.ts"
import { registeredInput } from "#runtime/invocation/input.ts"
import { registeredTarget } from "#runtime/invocation/target.ts"
import { settingsFor } from "#runtime/invocation/workspace.ts"
import type { WorkspaceBinding } from "#runtime/invocation/workspace.ts"
import type { ToolRegistration } from "#runtime/operator/tools.ts"
import { Registry } from "#runtime/registry/service.ts"
import type { JsonObject } from "#runtime/store/json.ts"

const argumentsFor = Effect.fnUntraced(function* (
  tool: ToolRegistration,
  workspace: WorkspaceBinding,
  input?: JsonObject,
) {
  const { prompt, settings } = yield* registeredTarget(tool, yield* Registry)
  const args: Record<string, unknown> = {}
  let inputFields: ReadonlySet<string> | undefined
  if (tool.input === "structured") {
    inputFields = (yield* registeredInput(tool, prompt.value.requiredSchema)).fields
    if (input === undefined) {
      return yield* new SetupError({ callerInput: true, message: "Expected a structured input object" })
    }
    args.input = input
  }
  const fieldPath = (field: string) => `agents.${JSON.stringify(settings?.configId)}.${JSON.stringify(field)}`
  if (settings) {
    const config = yield* settingsFor(workspace, settings.configId).pipe(
      Effect.mapError((message) => new SetupError({ message })),
    )
    for (const key of Object.keys(config)) {
      if (!settings.fields.has(key)) {
        return yield* new SetupError({ message: `Unknown setting ${fieldPath(key)}` })
      }
    }
    args.workspace = workspace.root
    args.config = config
  }
  return {
    arguments: args,
    // A refinement can put arbitrary text in its issue path. Only repeat declared names.
    argumentIssue: ([scope, field]: readonly PropertyKey[]) => {
      if (inputFields && scope === "input") {
        const known = typeof field === "string" && inputFields.has(field)
        return new SetupError({
          callerInput: true,
          message: known ? `Invalid input field ${JSON.stringify(field)}` : "Invalid structured input",
        })
      }
      if (settings && scope === "workspace") {
        return new SetupError({ message: "The workspace does not match the side A requiredSchema" })
      }
      if (scope === "config" && typeof field === "string" && settings?.fields.has(field)) {
        return new SetupError({ message: `Invalid setting ${fieldPath(field)}` })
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
  workspace: WorkspaceBinding,
  {
    input,
    deadline,
    secrets,
  }: Pick<RootOptions, "deadline" | "secrets"> & { readonly input?: JsonObject | undefined } = {},
) =>
  Effect.gen(function* () {
    const options = yield* argumentsFor(tool, workspace, input)
    return yield* createThread(tool.agent, { ...options, deadline, secrets })
  }).pipe(
    Effect.catchTag("SetupError", (error) =>
      Effect.fail(error.callerInput ? error : new SetupError({ message: `Tool ${alias}: ${error.message}` })),
    ),
  )
