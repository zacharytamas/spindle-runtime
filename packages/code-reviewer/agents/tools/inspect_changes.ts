import { defineTool } from "@standardagents/spec"
import { z } from "zod"
import * as git from "#code-reviewer/git.ts"
import { methodologies } from "#code-reviewer/methodologies.ts"
import { ensureReview, guarded } from "#code-reviewer/workflow.ts"

const inspectChanges = defineTool({
  description:
    "Fix the review target and list the changed files with line counts. Call this first. The listed revision is what you review, even if the files change later.",
  args: z.object({}),
  execute: guarded(async (state) => {
    const { review, repo } = await ensureReview(state)
    const { snapshot } = review
    const files = git
      .changedFiles(repo, snapshot.base, snapshot.head)
      .filter((file) => snapshot.files.includes(file.path))
    const rows = files.map((file) => {
      const counts = file.added === null ? "binary" : `+${file.added} -${file.removed}`
      return `${file.status}\t${counts}\t${file.from ? `${file.from} -> ` : ""}${file.path}`
    })
    const catalog = [...methodologies.values()].map((item) => `- ${item.name}: ${item.description}`)
    return [
      `Reviewing commit ${snapshot.head.slice(0, 12)} (${snapshot.target.commit}) against ${snapshot.base.slice(0, 12)}.`,
      rows.length === 0 ? "No changes." : `${rows.length} changed files:\n${rows.join("\n")}`,
      `Methodologies you can load with load_methodology:\n${catalog.join("\n")}`,
    ]
      .filter(Boolean)
      .join("\n\n")
  }),
})

export default inspectChanges
