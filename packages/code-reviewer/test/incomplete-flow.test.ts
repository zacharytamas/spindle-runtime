import { mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { expect, test } from "vitest"
import { committed, halved, lastResult, repository, reviewers } from "#code-reviewer/test/fixture.ts"
import type { Call } from "#code-reviewer/test/fixture.ts"

const open = reviewers()

const finding = {
  severity: "high",
  category: "defect",
  title: "average of an empty list is NaN",
  location: { path: "src/average.js", start: 1, end: 1 },
  claim: "average([]) divides 0 by 0 and returns NaN",
  evidence: "reduce starts at 0 and xs.length is 0",
}

const kept = { id: "F1", disposition: "kept", basis: "evidence", reason: "Unchanged by the answers." }

const record = (extra: Record<string, unknown> = {}): Call => ({
  name: "record_assessment",
  args: { summary: "Reviewed the change.", findings: [finding], ...extra },
})

const finish = (verdict: string, resolutions: unknown[] = [], extra: Record<string, unknown> = {}): Call => ({
  name: "finish_review",
  args: { verdict, summary: "Reviewed.", resolutions, ...extra },
})

const stop = (reason: string): Call => ({ name: "stop_review", args: { reason } })

const hasKey = (value: unknown, key: string): boolean => {
  if (Array.isArray(value)) {
    return value.some((item) => hasKey(item, key))
  }
  if (typeof value === "object" && value !== null) {
    return Object.entries(value).some(([name, item]) => name === key || hasKey(item, key))
  }
  return false
}

const snapshotDirs = (temporary: string) => {
  const [root] = readdirSync(temporary)
  if (root === undefined) {
    return []
  }
  return readdirSync(path.join(temporary, root)).filter((name) => name.startsWith("snapshot-"))
}

test("keeps the work without a verdict when stop_review runs before assessment", async () => {
  const repo = repository({ "src/average.js": halved })
  const temporary = mkdtempSync(path.join(tmpdir(), "reviewer-tmp-"))
  const server = await open(
    repo.root,
    [{ name: "inspect_changes" }, { name: "read_diff" }, stop("The host is unreachable.")],
    { TMPDIR: temporary },
  )
  const final = await server.review()
  const { result } = final as { result: Record<string, unknown> }
  expect(final).toMatchObject({
    status: "completed",
    result: {
      status: "incomplete",
      reason: "The host is unreachable.",
      interview: [],
      reviewed: {
        target: { kind: "uncommitted" },
        files: 1,
        coverage: { readable: 1, inspected: 1 },
        skipped: [],
        withheld: [],
        changedSince: [],
      },
    },
  })
  expect({ preliminary: "preliminary" in result, verdict: hasKey(result, "verdict") }).toStrictEqual({
    preliminary: false,
    verdict: false,
  })
  expect(snapshotDirs(temporary)).toStrictEqual([])
}, 60_000)

test("keeps a stopped assessment after an interview as preliminary work and removes the snapshot", async () => {
  const repo = repository({ "src/average.js": halved })
  const temporary = mkdtempSync(path.join(tmpdir(), "reviewer-tmp-"))
  const question = { audience: "host", prompt: "Must average accept an empty list?", affects: ["F1"] }
  const unverified = ["Whether callers ever pass an empty list."]
  const summary = "Adds half without guarding empty input."
  const server = await open(
    repo.root,
    [
      { name: "inspect_changes" },
      { name: "read_diff" },
      record({ summary, unverified, questions: [question] }),
      { name: "ask_host" },
      stop("The host cannot be reached."),
    ],
    { TMPDIR: temporary },
  )
  const first = await server.review()
  expect(first).toMatchObject({ status: "needs_input" })
  expect(snapshotDirs(temporary)).toHaveLength(1)
  repo.write("src/average.js", "export const average = () => 0\n")
  const final = await server.answer(first.continuation, [{ id: "host-1", answer: "Empty lists are allowed." }])
  const { result } = final as { result: Record<string, unknown> }
  expect(final).toMatchObject({
    status: "completed",
    result: {
      status: "incomplete",
      reason: "The host cannot be reached.",
      preliminary: {
        note: expect.stringContaining("not a verdict"),
        summary,
        findings: [{ id: "F1", origin: "independent", title: finding.title }],
        uncertainties: unverified,
      },
      interview: [
        {
          id: "host-1",
          audience: "host",
          question: question.prompt,
          answer: "Empty lists are allowed.",
        },
      ],
      reviewed: { changedSince: ["src/average.js"] },
    },
  })
  expect(hasKey(result, "verdict")).toBe(false)
  expect(snapshotDirs(temporary)).toStrictEqual([])
}, 60_000)

test("keeps preliminary work when ask_host has no staged questions and keeps the pre-assessment shape", async () => {
  const repo = repository({ "src/average.js": halved })
  const questionlessTemporary = mkdtempSync(path.join(tmpdir(), "reviewer-tmp-"))
  const stopped = await open(
    repo.root,
    [{ name: "inspect_changes" }, { name: "read_diff" }, record({ summary: "Adds half." }), { name: "ask_host" }],
    { TMPDIR: questionlessTemporary },
  )
  const assessed = await stopped.review()
  const { result: assessedResult } = assessed as { result: Record<string, unknown> }
  expect(assessed).toMatchObject({
    status: "completed",
    result: {
      status: "incomplete",
      reason: expect.stringContaining("staged questions"),
      preliminary: { summary: "Adds half.", findings: [{ id: "F1" }] },
      reviewed: { target: { kind: "uncommitted" }, files: 1, changedSince: [] },
    },
  })
  expect(hasKey(assessedResult, "verdict")).toBe(false)
  expect(snapshotDirs(questionlessTemporary)).toStrictEqual([])

  const preTemporary = mkdtempSync(path.join(tmpdir(), "reviewer-tmp-"))
  const early = await open(repo.root, [{ name: "inspect_changes" }, { name: "ask_host" }], {
    TMPDIR: preTemporary,
  })
  const beforeAssessment = await early.review()
  const { result: earlyResult } = beforeAssessment as { result: Record<string, unknown> }
  expect(beforeAssessment).toMatchObject({
    status: "completed",
    result: {
      status: "incomplete",
      reason: expect.stringContaining("staged questions"),
      interview: [],
      reviewed: {
        target: { kind: "uncommitted" },
        files: 1,
        coverage: { readable: 1, inspected: 0 },
        changedSince: [],
      },
    },
  })
  expect({ preliminary: "preliminary" in earlyResult, verdict: hasKey(earlyResult, "verdict") }).toStrictEqual({
    preliminary: false,
    verdict: false,
  })
  expect(snapshotDirs(preTemporary)).toStrictEqual([])
}, 60_000)

test("keeps the snapshot across a refused finish and removes it after the final delivery", async () => {
  const repo = repository({ "src/average.js": halved })
  const temporary = mkdtempSync(path.join(tmpdir(), "reviewer-tmp-"))
  const question = { audience: "host", prompt: "Must average accept an empty list?", affects: ["F1"] }
  const followUpQuestion = { audience: "host", prompt: "Will callers check for an empty list first?", affects: ["F1"] }
  const server = await open(
    repo.root,
    [
      { name: "inspect_changes" },
      { name: "read_diff" },
      record({ questions: [question] }),
      { name: "ask_host" },
      finish("request_changes"),
      { name: "follow_up", args: { questions: [followUpQuestion] } },
      { name: "ask_host" },
      finish("request_changes", [kept]),
    ],
    { TMPDIR: temporary },
  )
  const first = await server.review()
  expect(first).toMatchObject({ status: "needs_input" })
  expect(snapshotDirs(temporary)).toHaveLength(1)
  const second = await server.answer(first.continuation, [{ id: "host-1", answer: "Yes." }])
  expect(second).toMatchObject({ status: "needs_input" })
  expect(lastResult(server, 5)).toContain("Resolve these findings: F1")
  expect(snapshotDirs(temporary)).toHaveLength(1)
  const final = await server.answer(second.continuation, [{ id: "host-2", answer: "Yes." }])
  expect(final).toMatchObject({
    status: "completed",
    result: {
      status: "complete",
      verdict: "request_changes",
      reviewed: { changedSince: [] },
    },
  })
  expect(snapshotDirs(temporary)).toStrictEqual([])
}, 60_000)

test("refuses an oversized finish as retryable, then completes on the next finish", async () => {
  const repo = repository({ "src/average.js": halved })
  const temporary = mkdtempSync(path.join(tmpdir(), "reviewer-tmp-"))
  const large = {
    severity: "low",
    category: "design",
    title: "A long claim",
    location: { path: "src/average.js", start: 1, end: 1 },
    claim: "x".repeat(100_000),
    evidence: "Evidence.",
  }
  const added = Array.from({ length: 6 }, () => ({ ...large }))
  const server = await open(
    repo.root,
    [
      { name: "inspect_changes" },
      { name: "read_diff" },
      { name: "record_assessment", args: { summary: "Reviewed.", findings: [] } },
      finish("inconclusive", [], { added }),
      finish("inconclusive"),
    ],
    { TMPDIR: temporary },
  )
  const final = await server.review()
  expect(lastResult(server, 4)).toContain("bytes")
  expect(final).toMatchObject({
    status: "completed",
    result: { status: "complete", verdict: "inconclusive" },
  })
  expect(snapshotDirs(temporary)).toStrictEqual([])
}, 60_000)

test("stops a commit review without creating a snapshot and reports no drift", async () => {
  const repo = committed({ "src/average.js": halved }, "add half")
  const temporary = mkdtempSync(path.join(tmpdir(), "reviewer-tmp-"))
  const question = { audience: "host", prompt: "Must average accept an empty list?", affects: [] }
  const server = await open(
    repo.root,
    [
      { name: "inspect_changes" },
      { name: "read_diff" },
      record({ questions: [question] }),
      { name: "ask_host" },
      stop("The target cannot be read any more."),
    ],
    { TMPDIR: temporary },
  )
  const first = await server.review({ commit: "HEAD" })
  expect(first).toMatchObject({ status: "needs_input" })
  expect(snapshotDirs(temporary)).toStrictEqual([])
  const final = await server.answer(first.continuation, [{ id: "host-1", answer: "Yes." }])
  const { result } = final as { result: Record<string, unknown> }
  expect(final).toMatchObject({
    status: "completed",
    result: {
      status: "incomplete",
      reason: "The target cannot be read any more.",
      interview: [{ id: "host-1", audience: "host", answer: "Yes." }],
      reviewed: { target: { kind: "commit", commit: "HEAD" }, changedSince: [] },
    },
  })
  expect(hasKey(result, "verdict")).toBe(false)
  expect(snapshotDirs(temporary)).toStrictEqual([])
}, 60_000)

test("bounds an incomplete result from many large findings and marks it truncated", async () => {
  const repo = repository({ "src/average.js": halved })
  const temporary = mkdtempSync(path.join(tmpdir(), "reviewer-tmp-"))
  const largeFindings = Array.from({ length: 60 }, (_, index) => ({
    severity: "low",
    category: "design",
    title: `Large finding ${index + 1}`,
    location: { path: "src/average.js", start: 1, end: 1 },
    claim: "x".repeat(20_000),
    evidence: "Evidence.",
  }))
  const server = await open(
    repo.root,
    [
      { name: "inspect_changes" },
      { name: "read_diff" },
      { name: "record_assessment", args: { summary: "Large assessment.", findings: largeFindings } },
      stop("The host is unreachable."),
    ],
    { TMPDIR: temporary },
  )
  const final = await server.review()
  const { result } = final as { result: Record<string, unknown> }
  expect(final).toMatchObject({
    status: "completed",
    result: {
      status: "incomplete",
      reason: "The host is unreachable.",
      preliminary: { summary: "Large assessment.", findings: expect.any(Array), uncertainties: [] },
      truncated: expect.any(Object),
    },
  })
  expect(new TextEncoder().encode(JSON.stringify(result)).length).toBeLessThanOrEqual(512 * 1024)
  expect(snapshotDirs(temporary)).toStrictEqual([])
}, 60_000)

test("refuses finish_review and ends incomplete when the snapshot expired during the interview", async () => {
  const repo = repository({ "src/average.js": halved })
  const temporary = mkdtempSync(path.join(tmpdir(), "reviewer-tmp-"))
  const question = { audience: "host", prompt: "Must average accept an empty list?", affects: ["F1"] }
  const server = await open(
    repo.root,
    [
      { name: "inspect_changes" },
      { name: "read_diff" },
      record({ summary: "Adds half without guarding empty input.", questions: [question] }),
      { name: "ask_host" },
      finish("request_changes", [kept]),
      stop("The snapshot expired."),
    ],
    { TMPDIR: temporary },
  )
  const first = await server.review()
  expect(first).toMatchObject({ status: "needs_input" })
  expect(snapshotDirs(temporary)).toHaveLength(1)
  const root = path.join(temporary, readdirSync(temporary)[0] ?? "")
  for (const name of snapshotDirs(temporary)) {
    rmSync(path.join(root, name), { recursive: true, force: true })
  }
  expect(snapshotDirs(temporary)).toStrictEqual([])
  const final = await server.answer(first.continuation, [{ id: "host-1", answer: "Yes." }])
  expect(lastResult(server, 5)).toContain("snapshot is gone")
  const { result } = final as { result: Record<string, unknown> }
  expect(final).toMatchObject({
    status: "completed",
    result: {
      status: "incomplete",
      reason: "The snapshot expired.",
      preliminary: {
        findings: [{ id: "F1" }],
      },
      interview: [
        {
          id: "host-1",
          audience: "host",
          question: question.prompt,
          answer: "Yes.",
        },
      ],
      reviewed: { changedSince: null },
    },
  })
  expect(hasKey(result, "verdict")).toBe(false)
}, 60_000)
