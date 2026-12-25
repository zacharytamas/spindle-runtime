import { expect, test } from "vitest"
import { halved, lastResult, repository, reviewers } from "#code-reviewer/test/fixture.ts"
import type { Call } from "#code-reviewer/test/fixture.ts"

const open = reviewers()

const finding = {
  severity: "low",
  category: "defect",
  title: "average of an empty list is NaN",
  location: { path: "src/average.js", start: 1, end: 1 },
  claim: "average([]) divides 0 by 0 and returns NaN",
  evidence: "reduce starts at 0 and xs.length is 0",
}
const start: Call[] = [{ name: "inspect_changes" }, { name: "read_diff" }]
const record: Call = { name: "record_assessment", args: { summary: "Adds half.", findings: [finding] } }
const look: Call = { name: "read_file", args: { path: "src/average.js" } }
const looks = (count: number) => Array.from({ length: count }, () => look)

test("keeps the last steps for delivery, so a review that keeps investigating still finishes", async () => {
  const repo = repository({ "src/average.js": halved })
  const approve: Call = {
    name: "finish_review",
    args: {
      verdict: "approve",
      summary: "Reviewed.",
      resolutions: [{ id: "F1", disposition: "kept", basis: "evidence", reason: "Still true." }],
    },
  }
  // Steps 3 to 72 may investigate. Step 73 is the first of the eight kept back.
  const server = await open(repo.root, [...start, ...looks(71), record, approve])
  const final = await server.review()
  expect(lastResult(server, 72)).toContain("export const half")
  expect(lastResult(server, 73)).toContain("7 steps are left")
  expect(lastResult(server, 73)).toContain("record_assessment")
  expect(final).toMatchObject({
    status: "completed",
    result: { status: "complete", verdict: "approve", findings: [{ id: "F1" }] },
  })
}, 60_000)

test("ends incomplete with the recorded findings when the steps run out, even after a malformed last call", async () => {
  const repo = repository({ "src/average.js": halved })
  const malformed: Call = { name: "read_file", args: {} }
  const server = await open(repo.root, [...start, record, ...looks(76), malformed, look])
  const final = await server.review()
  expect(server.requests).toHaveLength(81)
  expect(final).toMatchObject({
    status: "completed",
    result: {
      status: "incomplete",
      reason: expect.stringContaining("steps"),
      preliminary: { findings: [{ id: "F1" }] },
    },
  })
}, 60_000)
