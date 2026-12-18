import { defineTool } from "@standardagents/spec"
import { z } from "zod"
import * as git from "#code-reviewer/git.ts"
import { withheldFor, withheldNote } from "#code-reviewer/withheld.ts"
import {
  capped,
  ensureReview,
  guarded,
  MAX_OUTPUT_CHARS,
  RefusedError,
  renamedFrom,
  viewing,
} from "#code-reviewer/workflow.ts"

const readDiff = defineTool({
  description:
    "Read the reviewed diff, for one file or the whole change. Long output is cut; read files one at a time then.",
  args: z.object({ path: z.string().optional().describe("A changed file. Omit for the whole change.") }),
  execute: guarded(async (state, { path }) => {
    const { review, repo } = await ensureReview(state)
    const { snapshot } = review
    if (path !== undefined) {
      const reason = withheldFor(snapshot.withheld, path)
      if (reason !== undefined) {
        return withheldNote(path, reason)
      }
      if (!snapshot.files.includes(path)) {
        throw new RefusedError(`${path} is not a changed file. Pick one listed by inspect_changes, or omit path.`)
      }
    }
    const withheldCount = snapshot.withheld.length
    const note =
      path === undefined && withheldCount > 0
        ? `[withheld: ${withheldCount} files whose names suggest credentials. inspect_changes lists them.]`
        : undefined
    let body: string
    if (snapshot.files.length === 0) {
      body = "No differences."
    } else {
      const from = renamedFrom(snapshot, path)
      const files =
        path === undefined
          ? snapshot.files.flatMap((file) => [file, renamedFrom(snapshot, file) ?? []].flat())
          : [path, ...(from === undefined ? [] : [from])]
      const text = git.diff(
        repo,
        snapshot.base,
        snapshot.head,
        files,
        snapshot.withheld.map((item) => item.path),
      )
      if (text.length <= MAX_OUTPUT_CHARS) {
        await viewing(state, review, path === undefined ? review.snapshot.files : [path])
        body = text || "No differences."
      } else {
        body = capped(text, "Read one file at a time.")
      }
    }
    return note === undefined ? body : `${body}\n${note}`
  }),
})

export default readDiff
