import { defineTool } from "@standardagents/spec"
import { z } from "zod"
import * as git from "#code-reviewer/git.ts"
import { investigating } from "#code-reviewer/steps.ts"
import { ensureReview, narrate } from "#code-reviewer/workflow.ts"

const history = defineTool({
  description:
    "Show recent commits that touched a file before this change. Use it to learn why existing code is the way it is.",
  args: z.object({ path: z.string().min(1), limit: z.number().int().min(1).max(30).optional() }),
  execute: investigating(async (state, { path, limit = 10 }) => {
    const { review, repo } = await ensureReview(state)
    narrate(state, "Checking the history of a file")
    const { target, head, since } = review.snapshot
    // Uncommitted work has no commit of its own, and a branch review is fixed at HEAD; both use history at HEAD.
    const from = target.kind === "commit" ? head : since
    return (from === undefined ? "" : git.log(repo, from, path, limit)) || "No history."
  }),
})

export default history
