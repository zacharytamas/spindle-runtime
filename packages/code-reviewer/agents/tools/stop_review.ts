import { defineTool } from "@standardagents/spec"
import { z } from "zod"
import { endIncomplete } from "#code-reviewer/delivery.ts"
import { guarded, load, recordAnswers } from "#code-reviewer/workflow.ts"

const stopReview = defineTool({
  description:
    "End the review without a verdict, keeping the work so far as preliminary. Use only when the review cannot finish: answers never arrive or cannot be read, the target cannot be read, or the snapshot is gone. Otherwise call finish_review, with inconclusive when undecided.",
  args: z.object({
    reason: z.string().regex(/\S/u).max(2000).describe("Why the review cannot finish"),
  }),
  execute: guarded(async (state, { reason }) => {
    const current = await load(state)
    const review = current?.assessment ? await recordAnswers(state, current) : current
    await endIncomplete(state, review, reason)
    return "Ended incomplete."
  }),
})

export default stopReview
