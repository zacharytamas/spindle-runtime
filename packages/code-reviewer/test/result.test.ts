import { expect, test } from "vitest"
import { fit, incompleteResult, interviewOf, reviewedOf } from "#code-reviewer/result.ts"
import type { IncompleteResult } from "#code-reviewer/result.ts"
import type { Finding, Review } from "#code-reviewer/review.ts"

const finding = (overrides: Partial<Finding> = {}): Finding => ({
  id: "F1",
  origin: "independent",
  severity: "high",
  category: "defect",
  title: "average of an empty list is NaN",
  location: { path: "src/average.js", start: 1, end: 1 },
  claim: "average([]) divides 0 by 0",
  evidence: "reduce starts at 0",
  ...overrides,
})

const baseReview = (change: Partial<Review> = {}): Review => ({
  snapshot: {
    target: { kind: "uncommitted" },
    root: "/repo",
    repoDir: "/repo/.git",
    base: "base",
    head: "head",
    files: ["src/average.js", "src/other.js", "image.png"],
    renamed: {},
    filtered: { "assets/data.bin": "abc123" },
    withheld: [{ path: ".env", reason: "an environment file" }],
    unsupported: ["image.png"],
  },
  coverage: { complete: ["src/average.js"], partial: [] },
  methodologies: ["security"],
  rounds: [],
  ...change,
})

const filterReason =
  "A filter driver may rewrite it. The reviewer cannot verify its working copy without running the filter."

test("incomplete before any snapshot has only status, reason and an empty interview", () => {
  const result = incompleteResult(undefined, "The target cannot be read.", null)
  expect(result).toStrictEqual({ status: "incomplete", reason: "The target cannot be read.", interview: [] })
  expect(Object.keys(result)).toStrictEqual(["status", "reason", "interview"])
})

test("incomplete after a snapshot but before the assessment includes reviewed but no preliminary", () => {
  const result = incompleteResult(baseReview(), "Stopped early.", ["src/average.js"])
  expect(result).not.toHaveProperty("preliminary")
  expect(result.reviewed).toStrictEqual({
    target: { kind: "uncommitted" },
    base: "base",
    head: "head",
    files: 3,
    skipped: [{ path: "assets/data.bin", reason: filterReason }],
    withheld: [{ path: ".env", reason: "an environment file" }],
    methodologies: ["security"],
    coverage: { readable: 2, inspected: 1, partial: [], unsupported: ["image.png"] },
    changedSince: ["src/average.js"],
  })
  expect(Object.keys(result.reviewed ?? {})).toStrictEqual([
    "target",
    "base",
    "head",
    "files",
    "skipped",
    "withheld",
    "methodologies",
    "coverage",
    "changedSince",
  ])
  expect(result.interview).toStrictEqual([])
})

test("incomplete after the assessment keeps preliminary work and never carries a verdict", () => {
  const first = finding()
  const second = finding({ id: "F2", origin: "interview", title: "second" })
  const assessment = {
    summary: "Adds half.",
    findings: [first, second],
    skipped: [{ path: "src/other.js", reason: "Generated file." }],
    unverified: ["Whether callers pass an empty list."],
  }
  const result = incompleteResult(baseReview({ assessment }), "The host never answered.", null)
  expect(result.preliminary).toStrictEqual({
    note: "Preliminary and unreconciled: the reviewer did not finish, so this is not a verdict.",
    summary: "Adds half.",
    findings: [first, second],
    uncertainties: ["Whether callers pass an empty list."],
  })
  expect(result.reviewed?.skipped).toStrictEqual([
    { path: "src/other.js", reason: "Generated file." },
    { path: "assets/data.bin", reason: filterReason },
  ])
  expect(result.reviewed?.changedSince).toBeNull()
  expect(JSON.stringify(result)).not.toContain('"verdict"')
})

test("incomplete keeps interview answers, cut at 4000 characters", () => {
  const review = baseReview({
    rounds: [
      {
        questions: [
          { id: "host-1", audience: "host", prompt: "Is the list checked?", affects: ["F1"] },
          { id: "operator-2", audience: "operator", prompt: "Accept the risk?", affects: ["F1"] },
        ],
        asked: true,
        answers: { "host-1": "Callers check for empty lists.", "operator-2": "x".repeat(5000) },
      },
    ],
  })
  const result = incompleteResult(review, "Stopped.", [])
  expect(result.interview).toStrictEqual([
    { id: "host-1", audience: "host", question: "Is the list checked?", answer: "Callers check for empty lists." },
    { id: "operator-2", audience: "operator", question: "Accept the risk?", answer: "x".repeat(4000) },
  ])
  expect(interviewOf(review)).toStrictEqual(result.interview)
  expect(reviewedOf(review).target).toStrictEqual({ kind: "uncommitted" })
})

test("fit leaves a small value untouched", () => {
  const value = incompleteResult(undefined, "Stopped.", null)
  const text = fit(value, 1024)
  expect(text).toBe(JSON.stringify(value))
  expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(1024)
})

test("fit bounds a huge result and reports what it cut", () => {
  const findings = Array.from({ length: 2000 }, (_, index) =>
    finding({ id: `F${index + 1}`, claim: "c".repeat(5000), evidence: "e".repeat(5000) }),
  )
  const value = incompleteResult(
    baseReview({ assessment: { summary: "Big.", findings, skipped: [], unverified: [] } }),
    "Stopped.",
    null,
  )
  const text = fit(value, 512 * 1024)
  const parsed = JSON.parse(text) as { truncated: unknown; preliminary: { findings: unknown[] } }
  expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(512 * 1024)
  expect(parsed.truncated).toStrictEqual({ texts: 100, items: 1950 })
  expect(parsed.preliminary.findings).toHaveLength(50)
  expect(text).toContain("[cut]")
})

test("fit cuts a string without splitting a surrogate pair", () => {
  const value: IncompleteResult = {
    status: "incomplete",
    reason: "Stopped.",
    preliminary: {
      note: `${"a".repeat(119)}😀${"b".repeat(5000)}`,
      summary: "",
      findings: [],
      uncertainties: [],
    },
    interview: [],
  }
  const text = fit(value, 350)
  const parsed = JSON.parse(text) as { preliminary: { note: string }; truncated: unknown }
  expect(parsed.preliminary.note).toBe(`${"a".repeat(119)} [cut]`)
  expect(parsed.truncated).toStrictEqual({ texts: 1, items: 0 })
})

test("fit falls back to a minimal result when no level fits", () => {
  const findings = Array.from({ length: 100 }, (_, index) =>
    finding({
      id: `F${index + 1}`,
      title: "t".repeat(5000),
      claim: "c".repeat(5000),
      evidence: "e".repeat(5000),
      location: { path: "p".repeat(5000), start: 1, end: 1 },
    }),
  )
  const value: IncompleteResult = {
    status: "incomplete",
    reason: "r".repeat(5000),
    preliminary: { note: "Preliminary.", summary: "Big.", findings, uncertainties: [] },
    interview: [],
  }
  const text = fit(value, 4096)
  expect(JSON.parse(text)).toStrictEqual({
    status: "incomplete",
    reason: "r".repeat(1000),
    truncated: { result: true },
  })
  expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(4096)
})

test("fit fallback honors the byte budget with a multibyte reason", () => {
  const findings = Array.from({ length: 50 }, (_, index) => finding({ id: `F${index + 1}` }))
  const value = incompleteResult(
    baseReview({ assessment: { summary: "Big.", findings, skipped: [], unverified: [] } }),
    "😀".repeat(5000),
    null,
  )
  const text = fit(value, 350)
  const parsed = JSON.parse(text) as { reason: string; truncated: unknown }
  expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(350)
  expect(parsed.truncated).toStrictEqual({ result: true })
  expect(parsed.reason).toBe("😀".repeat(30))
})

test("fit throws when maxBytes cannot hold even an empty reason", () => {
  const value = incompleteResult(undefined, "Stopped.", null)
  expect(() => fit(value, 16)).toThrow(RangeError)
  expect(() => fit(value, 16)).toThrow("maxBytes is too small for an incomplete result.")
})
