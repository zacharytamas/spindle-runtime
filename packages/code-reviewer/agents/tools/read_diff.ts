import type { ThreadState } from "@standardagents/spec"
import { defineTool } from "@standardagents/spec"
import { z } from "zod"
import {
  deliverPage,
  deliverWhole,
  DIFF_PAGE_CHARS,
  paginate,
  readableFiles,
  uncovered,
} from "#code-reviewer/coverage.ts"
import * as git from "#code-reviewer/git.ts"
import type { Review, Snapshot } from "#code-reviewer/review.ts"
import { investigating } from "#code-reviewer/steps.ts"
import { withheldFor, withheldNote } from "#code-reviewer/withheld.ts"
import {
  ensureReview,
  MAX_OUTPUT_CHARS,
  narrate,
  recordCoverage,
  RefusedError,
  renamedFrom,
} from "#code-reviewer/workflow.ts"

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

const diffFor = (snapshot: Snapshot, repo: git.Repo, paths: readonly string[]) => {
  const files = paths.flatMap((file) => {
    const from = renamedFrom(snapshot, file)
    return from === undefined ? [file] : [file, from]
  })
  return git.diff(
    repo,
    snapshot.base,
    snapshot.head,
    files,
    snapshot.withheld.map((item) => item.path),
  )
}

const batchNote = (count: number, unread: number, large: readonly string[]) => {
  const read = `${count} ${count === 1 ? "file" : "files"} read by this call.`
  if (unread > large.length) {
    return `[${read} ${unread} are still unread. Call read_diff again without path.]`
  }
  if (large.length > 0) {
    return `[${read} Only files too large to batch are left. Read each with path and page: ${large.join(", ")}]`
  }
  return `[${read} Every readable file has been read.]`
}

// The next unread files whose whole diffs fit in one result, in snapshot order. A file that needs pages is left to its
// own reads, so a generated one can be skipped instead of filling the results.
const readBatch = async (state: ThreadState, review: Review, repo: git.Repo) => {
  if (review.assessment) {
    throw new RefusedError(
      "The change does not fit in one read, and reads after the assessment do not change coverage. Pass path to read one file.",
    )
  }
  const { snapshot } = review
  const unread = uncovered(snapshot, review.coverage)
  if (unread.length === 0) {
    return "Every readable file has been read. Pass path to read one again."
  }
  const batch: string[] = []
  const large: string[] = []
  let body = ""
  for (const file of unread) {
    const text = diffFor(snapshot, repo, [file])
    if (text.length > DIFF_PAGE_CHARS) {
      large.push(file)
      continue
    }
    if (body.length + text.length > MAX_OUTPUT_CHARS) {
      break
    }
    batch.push(file)
    body += text
  }
  const [first] = batch
  if (first !== undefined) {
    narrate(state, `Reading the changes in ${first}${batch.length > 1 ? ` and ${batch.length - 1} more` : ""}`)
    await recordCoverage(state, review, (coverage) => deliverWhole(coverage, batch))
  }
  return `${body}${batchNote(batch.length, unread.length - batch.length, large)}`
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
    const text = diffFor(snapshot, repo, snapshot.files)
    if (text.length <= MAX_OUTPUT_CHARS) {
      narrate(state, "Reading the whole change")
      await recordCoverage(state, review, (coverage) => deliverWhole(coverage, readableFiles(snapshot)))
      body = text || "No differences."
    } else {
      body = await readBatch(state, review, repo)
    }
  }
  return note === undefined ? body : `${body}\n${note}`
}

const pageStatus = (updated: Review, path: string, pages: number) => {
  if (updated.coverage.complete.includes(path)) {
    return `Every page of ${path} has been read.`
  }
  if (updated.assessment) {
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
  const text = diffFor(snapshot, repo, [path])
  const pages = paginate(text)
  const pageNumber = page ?? 1
  if (pageNumber > pages.length) {
    throw new RefusedError(
      pages.length === 1
        ? `${path} has 1 page. Omit page.`
        : `${path} has ${pages.length} pages. Ask for a page from 1 to ${pages.length}.`,
    )
  }
  const unsupported = snapshot.unsupported.includes(path)
  const updated = unsupported
    ? review
    : await recordCoverage(state, review, (coverage) => deliverPage(coverage, path, pageNumber, pages.length))
  if (pages.length === 1) {
    return text || "No differences."
  }
  const status = pageStatus(updated, path, pages.length)
  return `${pages[pageNumber - 1] ?? ""}\n[page ${pageNumber} of ${pages.length} of ${path}. ${status}]`
}

const readDiff = defineTool({
  description:
    "Read the reviewed diff, for the whole change or one file. Only read_diff counts as reading a change; read_file and search_code do not. Without path, it returns the whole change when that fits, otherwise as many unread files as fit; call it again without path for the next ones. It leaves out files too large to batch and names them at the end. Read those one at a time with path and page until the marker says every page of the file has been read.",
  args: z.object({
    path: z
      .string()
      .optional()
      .describe("A changed file. Omit for the whole change, or its next unread files when it is large."),
    page: z.number().int().min(1).optional().describe("1-based page of one file's diff. Needs path."),
  }),
  execute: investigating(async (state, { path, page }) => {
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
    narrate(state, `Reading the changes in ${path}`)
    return readPage(state, review, repo, path, page)
  }),
})

export default readDiff
