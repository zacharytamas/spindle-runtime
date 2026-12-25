import { defineTool } from "@standardagents/spec"
import { z } from "zod"
import { methodologies } from "#code-reviewer/methodologies.ts"
import { guarded } from "#code-reviewer/steps.ts"
import { ensureReview, narrate, RefusedError, save } from "#code-reviewer/workflow.ts"

const loadMethodology = defineTool({
  description: "Load one review methodology by name. Load only those that fit this change.",
  args: z.object({ name: z.string().min(1) }),
  execute: guarded(async (state, { name }) => {
    const methodology = methodologies.get(name)
    if (!methodology) {
      throw new RefusedError(`No methodology ${name}. Available: ${[...methodologies.keys()].join(", ")}.`)
    }
    narrate(state, `Loading the ${name} methodology`)
    const { review } = await ensureReview(state)
    if (!review.methodologies.includes(name)) {
      await save(state, { ...review, methodologies: [...review.methodologies, name] })
    }
    return methodology.body
  }),
})

export default loadMethodology
