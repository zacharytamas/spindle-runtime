import type { ThreadState } from "@standardagents/spec"
import { defineTool } from "@standardagents/spec"
import { z } from "zod"
import { deliverPage, deliverWhole, paginate, readableFiles } from "#code-reviewer/coverage.ts"
import * as git from "#code-reviewer/git.ts"
import type { Review, Snapshot } from "#code-reviewer/review.ts"
import { withheldFor, withheldNote } from "#code-reviewer/withheld.ts"
import {
  capped,
  ensureReview,
  guarded,
  MAX_OUTPUT_CHARS,
  recordCoverage,
  RefusedError,
  renamedFrom,
} from "#code-reviewer/workflow.ts"

const PAGE_HINT = "No file was counted as read. Read files one at a time with path."

const checkSinglePath = (snapshot: Snapshot, path: string) => {
  const reason = withheldFor(snapshot.withheld, path)
  if (reason !== undefined) {
    return withheldNote(path, reason)
  }
  if (!snapshot.files.includes(path)) {
    throw new RefusedError(`${path} is not a changed file. Pick one listed by inspect_changes, or omit path.`)
  }
  return undefined
}

const readWhole = async (state: ThreadState, review: Review, repo: git.Repo) => {
  const { snapshot } = review
  const withheldCount = snapshot.withheld.length
  const note =
    withheldCount > 0
      ? `[withheld: ${withheldCount} files whose names suggest credentials. inspect_changes lists them.]`
      : undefined
  let body: string
  if (snapshot.files.length === 0) {
    body = "No differences."
  } else {
    const files = snapshot.files.flatMap((file) => [file, renamedFrom(snapshot, file) ?? []].flat())
    const text = git.diff(
      repo,
      snapshot.base,
      snapshot.head,
      files,
      snapshot.withheld.map((item) => item.path),
    )
    if (text.length <= MAX_OUTPUT_CHARS) {
      await recordCoverage(state, review, (coverage) => deliverWhole(coverage, readableFiles(snapshot)))
      body = text || "No differences."
    } else {
      body = capped(text, PAGE_HINT)
    }
  }
  return note === undefined ? body : `${body}\n${note}`
}

const pageStatus = (review: Review, updated: Review, path: string, pages: number) => {
  if (updated.coverage.complete.includes(path)) {
    return `Every page of ${path} has been read.`
  }
  if (review.assessment) {
    return "Reads after the assessment do not change coverage."
  }
  const partial = updated.coverage.partial.find((item) => item.path === path)
  const read = new Set(partial?.read)
  let next = 1
  while (next <= pages && read.has(next)) {
    next += 1
  }
  return `Next unread: page ${next}.`
}

const readPage = async (state: ThreadState, review: Review, repo: git.Repo, path: string, page: number | undefined) => {
  const { snapshot } = review
  const from = renamedFrom(snapshot, path)
  const files = [path, ...(from === undefined ? [] : [from])]
  const text = git.diff(
    repo,
    snapshot.base,
    snapshot.head,
    files,
    snapshot.withheld.map((item) => item.path),
  )
  const pages = paginate(text)
  const pageNumber = page ?? 1
  if (pageNumber > pages.length) {
    throw new RefusedError(
      pages.length === 1
        ? `${path} has 1 page. Omit page.`
        : `${path} has ${pages.length} pages. Ask for a page from 1 to ${pages.length}.`,
    )
  }
  if (pages.length === 1) {
    if (!snapshot.unsupported.includes(path)) {
      await recordCoverage(state, review, (coverage) => deliverWhole(coverage, [path]))
    }
    return text || "No differences."
  }
  const unsupported = snapshot.unsupported.includes(path)
  const updated = unsupported
    ? review
    : await recordCoverage(state, review, (coverage) => deliverPage(coverage, path, pageNumber, pages.length))
  const status = pageStatus(review, updated, path, pages.length)
  return `${pages[pageNumber - 1] ?? ""}\n[page ${pageNumber} of ${pages.length} of ${path}. ${status}]`
}

const readDiff = defineTool({
  description:
    "Read the reviewed diff, for one file or the whole change. Only read_diff counts as reading a change; read_file and search_code do not. A whole-change read that is not cut counts for every readable file; a cut whole diff counts for none. Read large files one at a time with path and page until the marker says every page of the file has been read.",
  args: z.object({
    path: z.string().optional().describe("A changed file. Omit for the whole change."),
    page: z.number().int().min(1).optional().describe("1-based page of one file's diff. Needs path."),
  }),
  execute: guarded(async (state, { path, page }) => {
    const { review, repo } = await ensureReview(state)
    if (path === undefined) {
      if (page !== undefined) {
        throw new RefusedError("page requires path. Read one file at a time with path and page.")
      }
      return readWhole(state, review, repo)
    }
    const refusal = checkSinglePath(review.snapshot, path)
    if (refusal !== undefined) {
      return refusal
    }
    return readPage(state, review, repo, path, page)
  }),
})

export default readDiff
