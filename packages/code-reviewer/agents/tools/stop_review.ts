import { defineTool } from "@standardagents/spec"
import { z } from "zod"
import { endIncomplete } from "#code-reviewer/delivery.ts"
import { guarded } from "#code-reviewer/steps.ts"
import { load, RefusedError } from "#code-reviewer/workflow.ts"

const stopReview = defineTool({
  description:
    "End the review without a verdict, keeping the work so far as preliminary. Use only when the review cannot finish: the answers cannot be read or are unusable for the review, the target cannot be read, or the snapshot is gone. Otherwise call finish_review, with inconclusive when undecided.",
  args: z.object({
    reason: z.string().regex(/\S/u).max(2000).describe("Why the review cannot finish"),
  }),
  execute: guarded(async (state, { reason }) => {
    const current = await load(state)
    try {
      await endIncomplete(state, current, reason)
    } catch (error) {
      throw new RefusedError(error instanceof Error ? error.message : "The review could not be stopped.")
    }
    return "Ended incomplete."
  }),
})

export default stopReview
