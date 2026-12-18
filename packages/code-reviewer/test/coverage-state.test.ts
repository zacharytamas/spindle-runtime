import { expect, test } from "vitest"
import { conclude } from "#code-reviewer/conclude.ts"
import { normalizeReview } from "#code-reviewer/workflow.ts"
import type { StoredReview } from "#code-reviewer/workflow.ts"

const approve = { verdict: "approve" as const, summary: "Fine.", resolutions: [] }

// A review stored before coverage replaced viewed: the file counted as viewed after a one-line read_file.
const legacy: StoredReview = {
  snapshot: {
    target: { kind: "commit", commit: "HEAD" },
    root: "/repo",
    repoDir: "/repo/.git",
    base: "base",
    head: "head",
    files: ["src/average.js"],
    renamed: {},
    filtered: {},
    withheld: [],
  },
  viewed: ["src/average.js"],
  methodologies: [],
  assessment: { summary: "Adds half.", findings: [], skipped: [], unverified: [] },
  rounds: [],
}

test("a review stored with a viewed list normalizes with no coverage and cannot be approved", () => {
  const review = normalizeReview(legacy)
  expect(review.coverage).toStrictEqual({ complete: [], partial: [] })
  expect(review.snapshot.unsupported).toStrictEqual([])
  expect(review).not.toHaveProperty("viewed")
  expect(conclude(review, approve)).toContain("Not fully read: src/average.js.")
  expect(conclude(review, { ...approve, verdict: "inconclusive" })).toMatchObject({
    verdict: "inconclusive",
    reviewed: { files: 1, coverage: { readable: 1, inspected: 0, partial: [], unsupported: [] } },
  })
})

test("approval follows the coverage recorded with the review", () => {
  const covered: StoredReview = { ...legacy, coverage: { complete: ["src/average.js"], partial: [] } }
  const review = normalizeReview(covered)
  expect(conclude(review, approve)).toMatchObject({
    verdict: "approve",
    reviewed: { coverage: { readable: 1, inspected: 1, partial: [], unsupported: [] } },
  })
  const partly: StoredReview = {
    ...legacy,
    coverage: { complete: [], partial: [{ path: "src/average.js", pages: 3, read: [1, 3] }] },
  }
  const partialReview = normalizeReview(partly)
  for (const verdict of ["approve", "approve_with_comments"] as const) {
    expect(conclude(partialReview, { ...approve, verdict })).toContain("src/average.js (pages 1, 3 of 3 read)")
  }
  expect(conclude(partialReview, { ...approve, verdict: "inconclusive" })).toMatchObject({
    reviewed: { coverage: { inspected: 0, partial: [{ path: "src/average.js", read: 2, pages: 3 }] } },
  })
})
