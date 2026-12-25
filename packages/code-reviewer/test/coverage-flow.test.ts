import { chmodSync } from "node:fs"
import path from "node:path"
import { expect, test } from "vitest"
import { halved, largeText, lastResult, repository, reviewers } from "#code-reviewer/test/fixture.ts"
import type { Call } from "#code-reviewer/test/fixture.ts"

const reason = expect.any(String)
const open = reviewers()
const record = (extra: Record<string, unknown> = {}): Call => ({
  name: "record_assessment",
  args: { summary: "Reviewed the change.", findings: [], ...extra },
})
const finish = (verdict: string, resolutions: unknown[] = []): Call => ({
  name: "finish_review",
  args: { verdict, summary: "Reviewed.", resolutions },
})
const approve = finish("approve")
const approveWithComments = finish("approve_with_comments")
const inconclusive = finish("inconclusive")

const pageLines = (text: string) => text.split("\n").filter((line) => line.startsWith("+") && !line.startsWith("+++ "))

const lineNumbers = (text: string) =>
  pageLines(text).map((line) => Number(/line(?<number>\d{4})/u.exec(line)?.groups?.number))

test("read_file of base and head does not count as review coverage", async () => {
  const repo = repository({ "src/average.js": halved })
  const server = await open(repo.root, [
    { name: "inspect_changes" },
    { name: "read_file", args: { path: "src/average.js", version: "base" } },
    { name: "read_file", args: { path: "src/average.js", version: "head" } },
    record(),
    { name: "read_diff", args: { path: "src/average.js" } },
    record(),
    approve,
  ])
  const final = await server.review()
  expect(lastResult(server, 4)).toContain("src/average.js")
  expect(lastResult(server, 6)).toContain("Recorded 0 findings")
  expect(final).toMatchObject({
    status: "completed",
    result: {
      status: "complete",
      verdict: "approve",
      reviewed: { coverage: { readable: 1, inspected: 1, partial: [], unsupported: [] } },
    },
  })
}, 60_000)

test("leaves a large file to its own reads and counts it once every page is delivered", async () => {
  const repo = repository({ "big.txt": largeText() })
  const server = await open(repo.root, [
    { name: "inspect_changes" },
    { name: "read_diff" },
    record(),
    { name: "read_diff", args: { path: "big.txt" } },
    { name: "read_diff", args: { path: "big.txt", page: 2 } },
    { name: "read_diff", args: { path: "big.txt", page: 1 } },
    { name: "read_diff", args: { path: "big.txt", page: 2 } },
    { name: "read_diff", args: { path: "big.txt", page: 3 } },
    record(),
    approve,
  ])
  const final = await server.review()
  const whole = lastResult(server, 2)
  expect(whole).toBe(
    "[0 files read by this call. Only files too large to batch are left. Read each with path and page: big.txt]",
  )
  expect(lastResult(server, 3)).toContain("big.txt")
  const page1 = lastResult(server, 4)
  const page2 = lastResult(server, 5)
  const page1Again = lastResult(server, 6)
  const page2Again = lastResult(server, 7)
  const page3 = lastResult(server, 8)
  expect(
    [page1, page2, page1Again, page2Again, page3].map(
      (page) => /\[page (?<page>\d+) of (?<pages>\d+) of big\.txt/u.exec(page)?.groups,
    ),
  ).toEqual([
    { page: "1", pages: "3" },
    { page: "2", pages: "3" },
    { page: "1", pages: "3" },
    { page: "2", pages: "3" },
    { page: "3", pages: "3" },
  ])
  expect([page1, page2, page3].map((page) => page.length <= 60_000)).toStrictEqual([true, true, true])
  const first = lineNumbers(page1)
  const second = lineNumbers(page2)
  const third = lineNumbers(page3)
  expect(first.at(-1)).toBe((second[0] ?? 0) - 1)
  expect(second.at(-1)).toBe((third[0] ?? 0) - 1)
  expect([...first, ...second, ...third]).toStrictEqual(Array.from({ length: 3000 }, (_, index) => index + 1))
  expect(lastResult(server, 9)).toContain("Recorded 0 findings")
  expect(final).toMatchObject({
    status: "completed",
    result: {
      status: "complete",
      verdict: "approve",
      reviewed: { coverage: { readable: 1, inspected: 1, partial: [], unsupported: [] } },
    },
  })
}, 60_000)

test("reads a change too large for one result in batches of whole files and leaves large files to their own reads", async () => {
  const lines = (name: string) =>
    Array.from({ length: 700 }, (_, index) => `${name} ${index} ${"x".repeat(24)}\n`).join("")
  const small = ["b.txt", "c.txt", "d.txt"]
  const repo = repository({ "a-big.txt": largeText(), ...Object.fromEntries(small.map((name) => [name, lines(name)])) })
  const page = (number: number): Call => ({ name: "read_diff", args: { path: "a-big.txt", page: number } })
  const server = await open(repo.root, [
    { name: "inspect_changes" },
    { name: "read_diff" },
    record(),
    { name: "read_diff" },
    page(1),
    page(2),
    page(3),
    { name: "read_diff" },
    record({ questions: [{ audience: "host", prompt: "What reads these files?", affects: [] }] }),
    { name: "ask_host" },
    { name: "read_diff" },
    approve,
  ])
  const first = await server.review()
  const batches = [lastResult(server, 2), lastResult(server, 4)]
  const shown = batches.map((batch) => small.filter((name) => batch.includes(`+${name} 0 `)))
  expect(shown).toStrictEqual([["b.txt", "c.txt"], ["d.txt"]])
  // Every file a batch counts is there to its last line.
  expect(shown.map((names, at) => names.filter((name) => !batches[at]?.includes(`+${name} 699 `)))).toStrictEqual([
    [],
    [],
  ])
  expect(batches[0]).toContain("[2 files read by this call. 2 are still unread. Call read_diff again without path.]")
  expect(batches[1]).toContain(
    "[1 file read by this call. Only files too large to batch are left. Read each with path and page: a-big.txt]",
  )
  const refusal = lastResult(server, 3)
  expect(refusal).toContain("a-big.txt\nd.txt")
  expect(refusal).not.toContain("b.txt")
  expect(lastResult(server, 8)).toBe("Every readable file has been read. Pass path to read one again.")
  const final = await server.answer(first.continuation, [{ id: "host-1", answer: "Nothing." }])
  expect(lastResult(server, 11)).toContain("Pass path to read one file.")
  expect(final).toMatchObject({
    status: "completed",
    result: { verdict: "approve", reviewed: { coverage: { readable: 4, inspected: 4, partial: [] } } },
  })
}, 60_000)

test("refuses approval over a partial read listed in skipped and reports the pages delivered", async () => {
  const repo = repository({ "big.txt": largeText() })
  const server = await open(repo.root, [
    { name: "inspect_changes" },
    { name: "read_diff", args: { path: "big.txt" } },
    record({ skipped: [{ path: "big.txt", reason: "Only read the first page." }] }),
    approve,
    approveWithComments,
    inconclusive,
  ])
  const final = await server.review()
  expect(lastResult(server, 2)).toMatch(/\[page 1 of 3/u)
  expect(lastResult(server, 3)).toContain("Recorded 0 findings")
  for (const refusal of [lastResult(server, 4), lastResult(server, 5)]) {
    expect(refusal).toContain("big.txt")
    expect(refusal).toMatch(/pages? 1 of 3/u)
    expect(refusal).toMatch(/read_diff/u)
  }
  expect(final).toMatchObject({
    status: "completed",
    result: {
      status: "complete",
      verdict: "inconclusive",
      reviewed: {
        skipped: [{ path: "big.txt", reason: "Only read the first page." }],
        coverage: {
          readable: 1,
          inspected: 0,
          partial: [{ path: "big.txt", read: 1, pages: 3 }],
          unsupported: [],
        },
      },
    },
  })
}, 60_000)

test("allows an assessment that skips an unread small file, refuses approval, and accepts inconclusive", async () => {
  const repo = repository({ "src/other.js": "export const x = 1\n" })
  const server = await open(repo.root, [
    { name: "inspect_changes" },
    record({ skipped: [{ path: "src/other.js", reason: "A constant." }] }),
    approve,
    inconclusive,
  ])
  const final = await server.review()
  expect(lastResult(server, 2)).toContain("Recorded 0 findings")
  expect(lastResult(server, 3)).toContain("src/other.js")
  expect(lastResult(server, 3)).toMatch(/read_diff/u)
  expect(final).toMatchObject({
    status: "completed",
    result: {
      status: "complete",
      verdict: "inconclusive",
      reviewed: {
        skipped: [{ path: "src/other.js", reason: "A constant." }],
        coverage: { readable: 1, inspected: 0, partial: [], unsupported: [] },
      },
    },
  })
}, 60_000)

test("reports withheld and binary files apart from readable coverage", async () => {
  const repo = repository({
    "src/average.js": halved,
    ".env": "TOKEN=secret\n",
    "bin.dat": "abc\0def\n",
  })
  const server = await open(repo.root, [{ name: "inspect_changes" }, { name: "read_diff" }, record(), approve])
  const final = await server.review()
  expect(lastResult(server, 2)).toContain("+export const half")
  expect(lastResult(server, 3)).toContain("Recorded 0 findings")
  expect(final).toMatchObject({
    status: "completed",
    result: {
      status: "complete",
      verdict: "approve",
      reviewed: {
        withheld: [{ path: ".env", reason }],
        coverage: {
          readable: 1,
          inspected: 1,
          partial: [],
          unsupported: ["bin.dat"],
        },
      },
    },
  })
}, 60_000)

test("still approves a truly empty branch target", async () => {
  const repo = repository({})
  const server = await open(repo.root, [{ name: "inspect_changes" }, record(), approve])
  const final = await server.review({ base: "main" })
  expect(lastResult(server, 1)).toContain("No changes.")
  expect(final).toMatchObject({
    status: "completed",
    result: {
      status: "complete",
      verdict: "approve",
      reviewed: {
        target: { kind: "branch", base: "main" },
        coverage: { readable: 0, inspected: 0, partial: [], unsupported: [] },
      },
    },
  })
}, 60_000)

test("freezes coverage at the assessment, so reads during the interview do not permit approval", async () => {
  const repo = repository({ "src/other.js": "export const x = 1\n" })
  const question = { audience: "host", prompt: "Is this constant intentional?", affects: [] }
  const server = await open(repo.root, [
    { name: "inspect_changes" },
    record({
      skipped: [{ path: "src/other.js", reason: "A constant." }],
      questions: [question],
    }),
    { name: "ask_host" },
    { name: "read_diff", args: { path: "src/other.js" } },
    approve,
    inconclusive,
  ])
  const first = await server.review()
  expect(first).toMatchObject({ status: "needs_input", questions: [{ id: "host-1" }] })
  expect(lastResult(server, 2)).toContain("Recorded 0 findings")
  const final = await server.answer(first.continuation, [{ id: "host-1", answer: "Yes." }])
  expect(lastResult(server, 4)).toContain("+export const x = 1")
  expect(lastResult(server, 5)).toContain("src/other.js")
  expect(final).toMatchObject({
    status: "completed",
    result: {
      status: "complete",
      verdict: "inconclusive",
      reviewed: {
        skipped: [{ path: "src/other.js", reason: "A constant." }],
        coverage: { readable: 1, inspected: 0, partial: [], unsupported: [] },
      },
    },
  })
}, 60_000)

test("counts committed renames, deletions, and mode-only changes when their whole diffs are read", async () => {
  const repo = repository(
    {},
    {
      "old.js": "export const old = 1\n",
      "gone.js": "export const gone = 1\n",
      "run.sh": "#!/bin/sh\necho hi\n",
    },
  )
  repo.git("mv", "old.js", "new.js")
  repo.git("rm", "-q", "gone.js")
  chmodSync(path.join(repo.root, "run.sh"), 0o755)
  repo.git("add", "-A")
  repo.git("commit", "-qm", "rename, delete and chmod")
  const server = await open(repo.root, [{ name: "inspect_changes" }, { name: "read_diff" }, record(), approve])
  const final = await server.review({ commit: "HEAD" })
  expect(lastResult(server, 2)).toContain("rename")
  expect(lastResult(server, 3)).toContain("Recorded 0 findings")
  expect(final).toMatchObject({
    status: "completed",
    result: {
      status: "complete",
      verdict: "approve",
      reviewed: { coverage: { readable: 3, inspected: 3, partial: [], unsupported: [] } },
    },
  })
}, 60_000)

test("a withheld file read_diff returns the withheld note and never counts toward coverage", async () => {
  const repo = repository({ "src/average.js": halved, ".env": "TOKEN=secret\n" })
  const server = await open(repo.root, [
    { name: "inspect_changes" },
    { name: "read_diff", args: { path: ".env" } },
    record(),
    { name: "read_diff" },
    record(),
    approve,
  ])
  const final = await server.review()
  expect(lastResult(server, 2)).toContain("[withheld: .env")
  expect(lastResult(server, 3)).toContain("src/average.js")
  expect(lastResult(server, 3)).not.toContain(".env")
  expect(lastResult(server, 4)).toContain("+export const half")
  expect(lastResult(server, 5)).toContain("Recorded 0 findings")
  expect(final).toMatchObject({
    status: "completed",
    result: {
      status: "complete",
      verdict: "approve",
      reviewed: {
        withheld: [{ path: ".env", reason }],
        coverage: { readable: 1, inspected: 1, partial: [], unsupported: [] },
      },
    },
  })
}, 60_000)
