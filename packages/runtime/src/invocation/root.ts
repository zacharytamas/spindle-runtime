import { Effect, Path } from "effect"
import { ZodDefault, ZodNever, ZodObject, ZodOptional, ZodString } from "zod"
import type { RootOptions } from "#runtime/execution/trigger.ts"
import { createThread } from "#runtime/execution/trigger.ts"
import { loadAgent, lookup, SetupError } from "#runtime/execution/turn.ts"
import type { resolveWorkspace } from "#runtime/invocation/workspace.ts"
import type { ToolRegistration } from "#runtime/operator/tools.ts"
import { Registry } from "#runtime/registry/service.ts"

type Workspace = Effect.Success<ReturnType<typeof resolveWorkspace>>

// Inspect only declarations. Probing with a sample value would run defaults and refinements.
const unwrap = (schema: unknown): unknown => {
  if (schema instanceof ZodOptional || schema instanceof ZodDefault) {
    return unwrap(schema.unwrap())
  }
  return schema
}

const fieldsOf = (schema: unknown) => {
  if (!(schema instanceof ZodObject) || !(unwrap(schema.shape.workspace) instanceof ZodString)) {
    return undefined
  }
  const config = unwrap(schema.shape.config)
  if (!(config instanceof ZodObject)) {
    return undefined
  }
  const { catchall } = config.def
  if (catchall !== undefined && !(catchall instanceof ZodNever)) {
    return undefined
  }
  const fields = new Set(Object.keys(config.shape))
  return fields.size === 0 ? undefined : fields
}

const argumentsFor = Effect.fnUntraced(function* (tool: ToolRegistration, workspace: Workspace) {
  const path = yield* Path.Path
  if (path.resolve(tool.project) !== path.resolve((yield* Registry).root)) {
    return yield* new SetupError({ message: "The loaded project does not match the registered project" })
  }
  const agent = yield* loadAgent(tool.agent)
  const { sideA, sideB } = agent.value
  if (
    typeof sideA.prompt !== "string" ||
    !sideA.prompt ||
    sideA.human !== undefined ||
    sideA.handler !== undefined ||
    sideB.human !== true ||
    sideB.prompt !== undefined ||
    sideB.handler !== undefined
  ) {
    return yield* new SetupError({ message: "Expected a prompt on side A and a human on side B" })
  }
  const prompt = yield* lookup("prompt", sideA.prompt, agent)
  if (!prompt) {
    return yield* new SetupError({ message: "Cannot resolve the registered agent's side A prompt" })
  }
  const { configId } = tool
  if (configId === undefined) {
    return { arguments: {} }
  }
  const fields = yield* Effect.try({
    try: () => fieldsOf(prompt.value.requiredSchema),
    catch: () => new SetupError({ message: "Cannot inspect the side A requiredSchema" }),
  })
  if (!fields) {
    return yield* new SetupError({
      message: "The side A requiredSchema must declare a workspace string and a config object with fixed, named fields",
    })
  }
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
