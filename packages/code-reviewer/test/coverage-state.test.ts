import type { ThreadState } from "@standardagents/spec"
import { expect, test } from "vitest"
import { conclude } from "#code-reviewer/conclude.ts"
import { STATE_KEY } from "#code-reviewer/review.ts"
import type { Review } from "#code-reviewer/review.ts"
import { load } from "#code-reviewer/workflow.ts"

const approve = { verdict: "approve" as const, summary: "Fine.", resolutions: [] }

// A review stored before coverage replaced viewed: the file counted as viewed after a one-line read_file.
const legacy = {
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

const stateWith = (value: unknown) =>
  ({ getValue: async (key: string) => (key === STATE_KEY ? value : undefined) }) as unknown as ThreadState

test("a review stored with a viewed list loads with no coverage and cannot be approved", async () => {
  const review = (await load(stateWith(legacy))) as Review
  expect(review.coverage).toStrictEqual({ complete: [], partial: [] })
  expect(review.snapshot.unsupported).toStrictEqual([])
  expect(review).not.toHaveProperty("viewed")
  expect(conclude(review, approve)).toContain("Not fully read: src/average.js.")
  expect(conclude(review, { ...approve, verdict: "inconclusive" })).toMatchObject({
    verdict: "inconclusive",
    reviewed: { files: 1, coverage: { readable: 1, inspected: 0, partial: [], unsupported: [] } },
  })
})

test("approval follows the coverage recorded with the review", async () => {
  const covered = { ...legacy, coverage: { complete: ["src/average.js"], partial: [] } }
  const review = (await load(stateWith(covered))) as Review
  expect(conclude(review, approve)).toMatchObject({
    verdict: "approve",
    reviewed: { coverage: { readable: 1, inspected: 1, partial: [], unsupported: [] } },
  })
  const partly = (await load(
    stateWith({ ...legacy, coverage: { complete: [], partial: [{ path: "src/average.js", pages: 3, read: [1, 3] }] } }),
  )) as Review
  for (const verdict of ["approve", "approve_with_comments"] as const) {
    expect(conclude(partly, { ...approve, verdict })).toContain("src/average.js (pages 1, 3 of 3 read)")
  }
  expect(conclude(partly, { ...approve, verdict: "inconclusive" })).toMatchObject({
    reviewed: { coverage: { inspected: 0, partial: [{ path: "src/average.js", read: 2, pages: 3 }] } },
  })
})

test("no review is stored before the first inspection", async () => {
  await expect(load(stateWith(undefined))).resolves.toBeUndefined()
})
