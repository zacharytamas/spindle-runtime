import { Effect } from "effect"
import { SetupError } from "#runtime/execution/turn.ts"
import { registeredInput } from "#runtime/invocation/input.ts"
import { interactiveTargetFor, registeredTarget } from "#runtime/invocation/target.ts"
import type { ToolRegistration } from "#runtime/operator/tools.ts"
import { loadProject } from "#runtime/registry/Registry.ts"

// The host owns the deadline and worker. Discovery only needs the definition index, never a workspace or store.
export const describeTool = Effect.fnUntraced(function* (alias: string, tool: ToolRegistration) {
  const project = yield* loadProject(tool.project)
  const { agent, prompt } = yield* tool.completion === "interactive"
    ? interactiveTargetFor(tool, project)
    : registeredTarget(tool, project)
  const description = tool.description ?? agent.value.toolDescription
  if (typeof description !== "string" || !description.trim()) {
    return yield* new SetupError({ message: "A registered tool needs a nonblank description" })
  }
  const { inputSchema } = yield* registeredInput(tool, prompt.value.requiredSchema)
  return { name: alias, description, inputSchema }
})
