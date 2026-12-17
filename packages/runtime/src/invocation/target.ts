import { Effect, Path } from "effect"
import { ZodDefault, ZodNever, ZodObject, ZodOptional, ZodString } from "zod"
import { lookupCallable, resolveLoaded, SetupError } from "#runtime/execution/turn.ts"
import type { ToolRegistration } from "#runtime/operator/tools.ts"
import { Registry } from "#runtime/registry/service.ts"
import { someIndex } from "#runtime/untrusted.ts"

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

export const registeredTarget = Effect.fnUntraced(function* (
  tool: ToolRegistration,
  project: Pick<Registry["Service"], "root" | "resolve" | "issues">,
) {
  if (someIndex(project.issues, (issue) => issue.severity === "error")) {
    return yield* new SetupError({ message: "Cannot load the registered project" })
  }
  const path = yield* Path.Path
  if (path.resolve(tool.project) !== path.resolve(project.root)) {
    return yield* new SetupError({ message: "The loaded project does not match the registered project" })
  }
  const agent = resolveLoaded(project, "agent", tool.agent, undefined)
  if (!agent) {
    return yield* new SetupError({ message: "Cannot resolve the registered agent" })
  }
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
  const prompt = resolveLoaded(project, "prompt", sideA.prompt, agent)
  if (!prompt) {
    return yield* new SetupError({ message: "Cannot resolve the registered agent's side A prompt" })
  }
  if (tool.configId === undefined) {
    return { agent, prompt, settings: undefined }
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
  return { agent, prompt, settings: { configId: tool.configId, fields } }
})

export const interactiveTarget = Effect.fnUntraced(function* (tool: ToolRegistration) {
  const { agent, prompt } = yield* registeredTarget(tool, yield* Registry)
  const { stopTool, stopToolResponseProperty } = agent.value.sideA
  if (
    typeof stopTool !== "string" ||
    !stopTool ||
    typeof stopToolResponseProperty !== "string" ||
    !stopToolResponseProperty
  ) {
    return yield* new SetupError({ message: "Side A must declare a stopTool and stopToolResponseProperty" })
  }
  const questionTool = yield* lookupCallable(stopTool, agent)
  if (questionTool) {
    for (const entry of prompt.value.tools ?? []) {
      const name = typeof entry === "string" ? entry : entry.name
      if ((yield* lookupCallable(name, prompt)) === questionTool) {
        return { agent, questionTool, binding: { stopTool, stopToolResponseProperty } }
      }
    }
  }
  return yield* new SetupError({ message: "Side A's prompt must offer the configured stopTool" })
})
