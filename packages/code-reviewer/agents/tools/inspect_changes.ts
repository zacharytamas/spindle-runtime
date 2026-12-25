import { defineTool } from "@standardagents/spec"
import { z } from "zod"
import * as git from "#code-reviewer/git.ts"
import type { Snapshot } from "#code-reviewer/review.ts"
import { briefing } from "#code-reviewer/settings.ts"
import { guarded } from "#code-reviewer/steps.ts"
import { ensureReview, narrate, settings } from "#code-reviewer/workflow.ts"

const subjectOf = (snapshot: Snapshot) => {
  const { target } = snapshot
  if (target.kind === "commit") {
    return `commit ${snapshot.head.slice(0, 12)} (${target.commit}) against ${snapshot.base.slice(0, 12)}`
  }
  if (target.kind === "branch") {
    return `the uncommitted work and the commits since ${target.base}, against merge base ${snapshot.base.slice(0, 12)}, snapshot as tree ${snapshot.head.slice(0, 12)}`
  }
  return `the ${target.kind} changes against HEAD, snapshot as tree ${snapshot.head.slice(0, 12)}`
}

const inspectChanges = defineTool({
  description:
    "Fix the review target and list the changed files with line counts. Call this first. The listed revision is what you review, even if the files change later.",
  args: z.object({}),
  execute: guarded(async (state) => {
    narrate(state, "Listing the changed files")
    const { review, repo } = await ensureReview(state)
    const { policy } = settings(state)
    const { snapshot } = review
    const files = git
      .changedFiles(repo, snapshot.base, snapshot.head)
      .filter((file) => snapshot.files.includes(file.path))
    const rows = files.map((file) => {
      const counts = file.added === null ? "binary" : `+${file.added} -${file.removed}`
      return `${file.status}\t${counts}\t${file.from ? `${file.from} -> ` : ""}${file.path}`
    })
    const subject = subjectOf(snapshot)
    const unreviewed = Object.keys(snapshot.filtered).toSorted()
    const filtered =
      unreviewed.length === 0
        ? ""
        : `Not reviewed: these files may have changed. Only running their filter driver could confirm it. The diff shows tracked files at their staged version and omits untracked files:\n${unreviewed.join("\n")}`
    const withheldRows = snapshot.withheld.map((item) => `${item.path}\t${item.reason}`)
    const withheld =
      withheldRows.length === 0
        ? ""
        : `Withheld: names suggest credentials, so their contents are never shown and they need no review:\n${withheldRows.join("\n")}`
    const unsupported =
      snapshot.unsupported.length === 0
        ? ""
        : `No text diff: binary changes. They need no read and are reported in reviewed.coverage.unsupported:\n${snapshot.unsupported.join("\n")}`
    return [
      `Reviewing ${subject}.`,
      rows.length === 0 ? "No changes." : `${rows.length} changed files:\n${rows.join("\n")}`,
      unsupported,
      filtered,
      withheld,
      briefing(policy),
    ]
      .filter(Boolean)
      .join("\n\n")
  }),
})

export default inspectChanges
