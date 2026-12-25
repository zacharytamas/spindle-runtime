import { defineTool } from "@standardagents/spec"
import { z } from "zod"
import * as git from "#code-reviewer/git.ts"
import { investigating } from "#code-reviewer/steps.ts"
import { withheldFor } from "#code-reviewer/withheld.ts"
import { capped, ensureReview, MAX_SEARCH_LINES, narrate } from "#code-reviewer/workflow.ts"

const search = defineTool({
  description:
    "Search the reviewed version of the whole repository with an extended regular expression. Use it to find callers, related code and existing helpers. Files whose names suggest credentials are never searched.",
  args: z.object({
    pattern: z.string().min(1),
    paths: z.array(z.string()).optional().describe("Limit to these paths or globs, for example src/ or *.ts"),
  }),
  execute: investigating(async (state, { pattern, paths = [] }) => {
    const { review, repo } = await ensureReview(state)
    narrate(state, "Searching the repository")
    const hits = git
      .grep(repo, review.snapshot.head, pattern, paths)
      .filter((hit) => withheldFor(review.snapshot.withheld, hit.file) === undefined)
    if (hits.length === 0) {
      return "No matches."
    }
    const shown = hits
      .slice(0, MAX_SEARCH_LINES)
      .map((hit) => hit.line)
      .join("\n")
    const listed =
      hits.length > MAX_SEARCH_LINES
        ? `${shown}\n[${hits.length - MAX_SEARCH_LINES} more matches. Narrow the search.]`
        : shown
    return capped(listed, "Narrow the search.")
  }),
})

export default search
