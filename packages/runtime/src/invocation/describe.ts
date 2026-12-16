import { Effect } from "effect"
import { ZodDefault, ZodObject, ZodOptional } from "zod"
import { SetupError } from "#runtime/execution/turn.ts"
import { messageInput, publicInputSchema } from "#runtime/invocation/input.ts"
import { registeredTarget } from "#runtime/invocation/target.ts"
import type { ToolRegistration } from "#runtime/operator/tools.ts"
import { loadProject } from "#runtime/registry/Registry.ts"

const inputOf = (tool: ToolRegistration, schema: unknown) => {
  const structured = tool.input === "structured"
  if (schema === undefined && !structured) {
    return messageInput
  }
  if (!(schema instanceof ZodObject)) {
    throw new TypeError("Expected a side A argument schema")
  }
  for (const [key, field] of Object.entries(schema.shape)) {
    if ((structured && key === "input") || (tool.configId !== undefined && (key === "workspace" || key === "config"))) {
      continue
    }
    if (!(field instanceof ZodOptional || field instanceof ZodDefault)) {
      throw new TypeError("Missing binding for a required argument")
    }
  }
  return structured ? schema.shape.input : messageInput
}

// The host owns the deadline and worker. Discovery only needs the definition index, never a workspace or store.
export const describeTool = Effect.fnUntraced(function* (alias: string, tool: ToolRegistration) {
  const { agent, prompt } = yield* registeredTarget(tool, yield* loadProject(tool.project))
  const description = tool.description ?? agent.value.toolDescription
  if (typeof description !== "string" || !description.trim()) {
    return yield* new SetupError({ message: "A registered tool needs a nonblank description" })
  }
  const inputSchema = yield* Effect.try({
    try: () => publicInputSchema(inputOf(tool, prompt.value.requiredSchema)),
    catch: () => new SetupError({ message: "The side A requiredSchema does not support the registered input" }),
  })
  return { name: alias, description, inputSchema }
})
