import type { Assessment, Coverage, Snapshot } from "#code-reviewer/review.ts"

// Below the workflow's MAX_OUTPUT_CHARS (60_000), leaving room for notes.
export const DIFF_PAGE_CHARS = 50_000
export const NO_COVERAGE: Coverage = { complete: [], partial: [] }

// Pages of at most `size` chars. Breaks just after a "\n" when the page holds one; a longer line is split by chars.
// pages.join("") === text. "" gives [""] (one empty page). Deterministic; never splits a UTF-16 surrogate pair.
export const paginate = (text: string, size = DIFF_PAGE_CHARS): string[] => {
  if (!Number.isInteger(size) || size < 1) {
    throw new RangeError("Page size must be a positive integer.")
  }
  if (text === "") {
    return [""]
  }
  const pages: string[] = []
  let offset = 0
  while (offset < text.length) {
    let end = offset + size
    if (end >= text.length) {
      pages.push(text.slice(offset))
      break
    }
    const newline = text.lastIndexOf("\n", end - 1)
    if (newline >= offset) {
      end = newline + 1
    } else if ((text.codePointAt(end - 1) ?? 0) > 0xff_ff) {
      // End the page one unit early so the next page starts on the whole pair.
      end -= 1
      if (end === offset) {
        end = offset + 2
      }
    }
    pages.push(text.slice(offset, end))
    offset = end
  }
  return pages
}

const byPath = (a: string, b: string) => {
  if (a < b) {
    return -1
  }
  if (a > b) {
    return 1
  }
  return 0
}

// Whole diffs delivered for these paths: each becomes complete and leaves partial.
export const deliverWhole = (coverage: Coverage, paths: readonly string[]): Coverage => {
  const complete = new Set(coverage.complete)
  const done = new Set([...coverage.complete, ...paths])
  const partial = coverage.partial.filter((item) => !done.has(item.path))
  if (paths.every((path) => complete.has(path)) && partial.length === coverage.partial.length) {
    return coverage
  }
  return { complete: [...done].toSorted(byPath), partial }
}

// Page `page` of `pages` delivered for `path`. Idempotent and order independent. A complete path stays complete.
// When every page 1..pages has been delivered the path moves to complete. pages === 1 is the same as deliverWhole.
export const deliverPage = (coverage: Coverage, path: string, page: number, pages: number): Coverage => {
  if (!Number.isInteger(pages) || pages < 1 || !Number.isInteger(page) || page < 1 || page > pages) {
    throw new RangeError(`Page ${page} of ${path} is outside 1..${pages}.`)
  }
  if (coverage.complete.includes(path)) {
    return coverage
  }
  if (pages === 1) {
    return deliverWhole(coverage, [path])
  }
  const existing = coverage.partial.find((item) => item.path === path)
  const previous = existing?.pages === pages ? existing.read : []
  if (existing?.pages === pages && previous.includes(page)) {
    return coverage
  }
  const read = [...new Set([...previous, page])].toSorted((a, b) => a - b)
  if (read.length === pages) {
    return deliverWhole(coverage, [path])
  }
  const partial = [...coverage.partial.filter((item) => item.path !== path), { path, pages, read }].toSorted((a, b) =>
    byPath(a.path, b.path),
  )
  return { complete: coverage.complete, partial }
}

// snapshot.files minus snapshot.unsupported, in snapshot order.
export const readableFiles = (snapshot: Pick<Snapshot, "files" | "unsupported">): string[] => {
  const unsupported = new Set(snapshot.unsupported)
  return snapshot.files.filter((file) => !unsupported.has(file))
}

// Readable files without complete coverage, in snapshot order.
export const uncovered = (snapshot: Snapshot, coverage: Coverage): string[] => {
  const complete = new Set(coverage.complete)
  return readableFiles(snapshot).filter((file) => !complete.has(file))
}

// Each file as named in a refusal, with the pages read of a partly read one.
const unreadList = (coverage: Coverage, files: readonly string[]) => {
  const partial = new Map(coverage.partial.map((item) => [item.path, item]))
  return files.map((file) => {
    const item = partial.get(file)
    return item === undefined ? file : `${file} (pages ${item.read.join(", ")} of ${item.pages} read)`
  })
}

// Why record_assessment is refused for its skipped list and coverage, or undefined when it may proceed.
export const assessmentGap = (
  snapshot: Snapshot,
  coverage: Coverage,
  skipped: Assessment["skipped"],
): string | undefined => {
  const readable = new Set(readableFiles(snapshot))
  const problems: string[] = []
  const skippedPaths = new Set<string>()
  for (const item of skipped) {
    if (skippedPaths.has(item.path)) {
      problems.push(`${item.path} is skipped more than once.`)
      continue
    }
    skippedPaths.add(item.path)
    if (snapshot.withheld.some((file) => file.path === item.path)) {
      problems.push(`${item.path} is already withheld, nothing to skip.`)
    } else if (snapshot.unsupported.includes(item.path)) {
      problems.push(`${item.path} is a binary change with no text diff, nothing to skip.`)
    } else if (!readable.has(item.path) && !Object.hasOwn(snapshot.filtered, item.path)) {
      problems.push(`${item.path} is not a changed file or a filtered file, so it cannot be skipped.`)
    }
  }
  const missing = uncovered(snapshot, coverage).filter((file) => !skippedPaths.has(file))
  if (missing.length > 0) {
    problems.push(
      `Read these changed files in full with read_diff, or list them in skipped with a reason:\n${unreadList(coverage, missing).join("\n")}`,
    )
  }
  return problems.length > 0 ? problems.join("\n") : undefined
}

// Why approve / approve_with_comments is not allowed, or undefined.
export const approvalGap = (snapshot: Snapshot, coverage: Coverage): string | undefined => {
  const readable = readableFiles(snapshot)
  if (readable.length === 0) {
    const empty =
      snapshot.files.length === 0 && snapshot.withheld.length === 0 && Object.keys(snapshot.filtered).length === 0
    return empty
      ? undefined
      : "No readable files in this change, so it could not be reviewed. Use inconclusive, or request_changes with a supported finding."
  }
  const missing = uncovered(snapshot, coverage)
  if (missing.length === 0) {
    return undefined
  }
  return [
    "Approve and approve_with_comments need every readable change read in full with read_diff before record_assessment.",
    `Not fully read: ${unreadList(coverage, missing).join(", ")}.`,
    "Use request_changes or inconclusive.",
  ].join(" ")
}

// Machine readable summary for the final result's reviewed.coverage.
export const report = (
  snapshot: Snapshot,
  coverage: Coverage,
): {
  readable: number
  inspected: number
  partial: { path: string; read: number; pages: number }[]
  unsupported: string[]
} => {
  const readable = readableFiles(snapshot)
  const readableSet = new Set(readable)
  const complete = new Set(coverage.complete)
  const partial = coverage.partial
    .filter((item) => readableSet.has(item.path))
    .map((item) => ({ path: item.path, read: item.read.length, pages: item.pages }))
    .toSorted((a, b) => byPath(a.path, b.path))
  return {
    readable: readable.length,
    inspected: readable.filter((file) => complete.has(file)).length,
    partial,
    unsupported: [...snapshot.unsupported],
  }
}
