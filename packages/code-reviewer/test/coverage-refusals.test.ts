import { afterEach, expect, test } from "vitest"
import { repository, reviewer } from "#code-reviewer/test/fixture.ts"
import type { Call } from "#code-reviewer/test/fixture.ts"

const reason = expect.any(String)
const servers: { close: () => Promise<void> }[] = []
afterEach(async () => await Promise.all(servers.splice(0).map((server) => server.close())))
const open = async (workspace: string, script: readonly Call[]) => {
  const server = await reviewer(workspace, script)
  servers.push(server)
  return server
}
const result = (server: Awaited<ReturnType<typeof reviewer>>, index: number) => server.toolResults(index).at(-1) ?? ""
const record = (extra: Record<string, unknown> = {}): Call => ({
  name: "record_assessment",
  args: { summary: "Reviewed the change.", findings: [], ...extra },
})
const finish = (verdict: string): Call => ({
  name: "finish_review",
  args: { verdict, summary: "Reviewed.", resolutions: [] },
})
const approve = finish("approve")
const inconclusive = finish("inconclusive")
const halved =
  "export const average = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length\nexport const half = (n) => n / 2\n"

// 3000 lines of 42 characters: the diff is about 132,000 characters, so it takes three pages of at most 50,000.
const largeText = (count = 3000) => {
  const lines = Array.from(
    { length: count },
    (_, index) => `export const line${String(index + 1).padStart(4, "0")} = "${"x".repeat(16)}"`,
  )
  return `${lines.join("\n")}\n`
}

test("refuses skipped entries for a withheld file, an unknown path, a duplicate, and a blank reason; accepts a valid assessment", async () => {
  const repo = repository({ "src/average.js": halved, ".env": "TOKEN=secret\n" })
  const server = await open(repo.root, [
    { name: "inspect_changes" },
    record({ skipped: [{ path: ".env", reason: "A secret." }] }),
    record({ skipped: [{ path: "src/nowhere.js", reason: "Not changed." }] }),
    record({
      skipped: [
        { path: "src/average.js", reason: "First reason." },
        { path: "src/average.js", reason: "Second reason." },
      ],
    }),
    record({ skipped: [{ path: "src/average.js", reason: "   " }] }),
    { name: "read_diff", args: { path: "src/average.js" } },
    record(),
    approve,
  ])
  const final = await server.review()
  expect(result(server, 2)).toContain(".env is already withheld, nothing to skip.")
  expect(result(server, 3)).toContain("src/nowhere.js is not a changed file or a filtered file")
  expect(result(server, 4)).toContain("src/average.js is skipped more than once.")
  const blank = result(server, 5)
  expect(blank).toMatch(/do not match its schema/u)
  expect(blank).toContain("reason")
  expect(blank).not.toContain("Recorded")
  expect(result(server, 6)).toContain("+export const half")
  expect(result(server, 7)).toContain("Recorded 0 findings")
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

test("refuses out-of-range and pathless pages without counting coverage", async () => {
  const repo = repository({ "small.txt": "hello\n", "big.txt": largeText() })
  const server = await open(repo.root, [
    { name: "inspect_changes" },
    { name: "read_diff", args: { page: 1 } },
    { name: "read_diff", args: { path: "small.txt", page: 2 } },
    { name: "read_diff", args: { path: "big.txt", page: 9 } },
    record(),
    record({
      skipped: [
        { path: "big.txt", reason: "Large." },
        { path: "small.txt", reason: "Small." },
      ],
    }),
    inconclusive,
  ])
  const final = await server.review()
  expect(result(server, 2)).toMatch(/page requires path/u)
  expect(result(server, 3)).toMatch(/small\.txt has 1 page\. Omit page\./u)
  expect(result(server, 4)).toMatch(/big\.txt has 3 pages\. Ask for a page from 1 to 3\./u)
  const refusal = result(server, 5)
  expect(refusal).toContain("small.txt")
  expect(refusal).toContain("big.txt")
  expect(refusal).toContain("read_diff")
  expect(refusal).not.toMatch(/\(pages /u)
  expect(result(server, 6)).toContain("Recorded 0 findings")
  expect(final).toMatchObject({
    status: "completed",
    result: {
      status: "complete",
      verdict: "inconclusive",
      reviewed: {
        coverage: { readable: 2, inspected: 0, partial: [], unsupported: [] },
      },
    },
  })
}, 60_000)

test("lists a binary-only change apart, accepts an assessment without reads, and refuses approval", async () => {
  const repo = repository({ "bin.dat": "abc\0def\n" })
  const server = await open(repo.root, [{ name: "inspect_changes" }, record(), approve, inconclusive])
  const final = await server.review()
  const listing = result(server, 1)
  expect(listing).toContain("No text diff")
  expect(listing).toContain("bin.dat")
  expect(result(server, 2)).toContain("Recorded 0 findings")
  expect(result(server, 3)).toContain("No readable files")
  expect(final).toMatchObject({
    status: "completed",
    result: {
      status: "complete",
      verdict: "inconclusive",
      reviewed: {
        files: 1,
        coverage: { readable: 0, inspected: 0, partial: [], unsupported: ["bin.dat"] },
      },
    },
  })
}, 60_000)

test("withholds both names of a rename to a credential while counting the ordinary change", async () => {
  const repo = repository({ "src/average.js": halved }, { "config.txt": "secret=1\n" })
  repo.git("mv", "config.txt", ".env")
  repo.git("add", "-A")
  repo.git("commit", "-qm", "rename to a credential")
  const server = await open(repo.root, [{ name: "inspect_changes" }, { name: "read_diff" }, record(), approve])
  const final = await server.review({ commit: "HEAD" })
  const whole = result(server, 2)
  expect(whole).toContain("+export const half")
  expect(whole).not.toContain("secret=1")
  expect(result(server, 3)).toContain("Recorded 0 findings")
  expect(final).toMatchObject({
    status: "completed",
    result: {
      status: "complete",
      verdict: "approve",
      reviewed: {
        withheld: [
          { path: ".env", reason },
          { path: "config.txt", reason },
        ],
        coverage: { readable: 1, inspected: 1, partial: [], unsupported: [] },
      },
    },
  })
}, 60_000)

test("counts a one-page file read without page and treats a later page 1 read as idempotent", async () => {
  const repo = repository({ "src/other.js": "export const x = 1\n" })
  const server = await open(repo.root, [
    { name: "inspect_changes" },
    { name: "read_diff", args: { path: "src/other.js" } },
    { name: "read_diff", args: { path: "src/other.js", page: 1 } },
    record(),
    approve,
  ])
  const final = await server.review()
  expect(result(server, 2)).toContain("+export const x = 1")
  expect(result(server, 3)).toContain("+export const x = 1")
  expect(result(server, 4)).toContain("Recorded 0 findings")
  expect(final).toMatchObject({
    status: "completed",
    result: {
      status: "complete",
      verdict: "approve",
      reviewed: {
        coverage: { readable: 1, inspected: 1, partial: [], unsupported: [] },
      },
    },
  })
}, 60_000)
