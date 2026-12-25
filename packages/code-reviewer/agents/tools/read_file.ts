import { defineTool } from "@standardagents/spec"
import { z } from "zod"
import * as git from "#code-reviewer/git.ts"
import { investigating } from "#code-reviewer/steps.ts"
import { withheldFor, withheldNote } from "#code-reviewer/withheld.ts"
import {
  capped,
  ensureReview,
  linesOf,
  MAX_READ_LINES,
  narrate,
  numbered,
  RefusedError,
} from "#code-reviewer/workflow.ts"

const readFile = defineTool({
  description: `Read numbered lines of a file as reviewed (head) or as it was before the change (base). At most ${MAX_READ_LINES} lines per call.`,
  args: z.object({
    path: z.string().min(1),
    version: z.enum(["head", "base"]).optional().describe("head (default) or base"),
    start: z.number().int().min(1).optional(),
    end: z.number().int().min(1).optional(),
  }),
  execute: investigating(async (state, { path, version = "head", start = 1, end }) => {
    const { review, repo } = await ensureReview(state)
    const { snapshot } = review
    const tree = version === "head" ? snapshot.head : snapshot.base
    const name = git.canonical(repo, tree, path)
    const reason = withheldFor(snapshot.withheld, name ?? path)
    if (reason !== undefined) {
      return withheldNote(path, reason)
    }
    if (name === undefined) {
      throw new RefusedError(`${path} is not a file in the ${version} version.`)
    }
    const text = git.blob(repo, tree, name)
    if (text === undefined) {
      throw new RefusedError(`${path} is not a file in the ${version} version.`)
    }
    narrate(state, `Reading ${name}`)
    const lines = linesOf(text)
    if (lines.length === 0) {
      return `${path} (${version}) is empty.`
    }
    if (start > lines.length || (end !== undefined && end < start)) {
      throw new RefusedError(`${path} has ${lines.length} lines. Ask for a range from 1 to ${lines.length}.`)
    }
    const last = Math.min(end ?? start + MAX_READ_LINES - 1, start + MAX_READ_LINES - 1, lines.length)
    const body = numbered(lines.slice(start - 1, last).join("\n"), start)
    return capped(`${path} (${version}, lines ${start}-${last} of ${lines.length})\n${body}`, "Read fewer lines.")
  }),
})

export default readFile
