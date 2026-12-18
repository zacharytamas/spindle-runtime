import { defineTool } from "@standardagents/spec"
import { z } from "zod"
import * as git from "#code-reviewer/git.ts"
import { withheldNote } from "#code-reviewer/withheld.ts"
import {
  capped,
  ensureReview,
  guarded,
  linesOf,
  MAX_READ_LINES,
  numbered,
  RefusedError,
  viewing,
  withheldIn,
} from "#code-reviewer/workflow.ts"

const readFile = defineTool({
  description: `Read numbered lines of a file as reviewed (head) or as it was before the change (base). At most ${MAX_READ_LINES} lines per call.`,
  args: z.object({
    path: z.string().min(1),
    version: z.enum(["head", "base"]).optional().describe("head (default) or base"),
    start: z.number().int().min(1).optional(),
    end: z.number().int().min(1).optional(),
  }),
  execute: guarded(async (state, { path, version = "head", start = 1, end }) => {
    const { review, repo } = await ensureReview(state)
    const { snapshot } = review
    const tree = version === "head" ? snapshot.head : snapshot.base
    const byPath = withheldIn(snapshot, path)
    if (byPath !== undefined) {
      return withheldNote(path, byPath)
    }
    const name = git.canonical(repo, tree, path)
    if (name === undefined) {
      throw new RefusedError(`${path} is not a file in the ${version} version.`)
    }
    const byName = withheldIn(snapshot, name)
    if (byName !== undefined) {
      return withheldNote(path, byName)
    }
    const text = git.blob(repo, tree, name)
    if (text === undefined) {
      throw new RefusedError(`${path} is not a file in the ${version} version.`)
    }
    const lines = linesOf(text)
    if (lines.length === 0) {
      await viewing(state, review, [name])
      return `${path} (${version}) is empty.`
    }
    if (start > lines.length || (end !== undefined && end < start)) {
      throw new RefusedError(`${path} has ${lines.length} lines. Ask for a range from 1 to ${lines.length}.`)
    }
    await viewing(state, review, [name])
    const last = Math.min(end ?? start + MAX_READ_LINES - 1, start + MAX_READ_LINES - 1, lines.length)
    const body = numbered(lines.slice(start - 1, last).join("\n"), start)
    return capped(`${path} (${version}, lines ${start}-${last} of ${lines.length})\n${body}`, "Read fewer lines.")
  }),
})

export default readFile
