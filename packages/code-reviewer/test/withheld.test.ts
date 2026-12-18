import { afterEach, describe, expect, it } from "vitest"
import { committed, repository, reviewer } from "#code-reviewer/test/fixture.ts"
import type { Call } from "#code-reviewer/test/fixture.ts"

const SECRET = "SPINDLE_FAKE_SECRET_7c1e"
const halved =
  "export const average = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length\nexport const half = (n) => n / 2\n"

const servers: { close: () => Promise<void> }[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()))
})

const open = async (workspace: string, script: readonly Call[]) => {
  const server = await reviewer(workspace, script)
  servers.push(server)
  return server
}

type Server = Awaited<ReturnType<typeof reviewer>>

const record = (extra: Record<string, unknown> = {}): Call => ({
  name: "record_assessment",
  args: { summary: "Reviewed the change.", findings: [], ...extra },
})

const finish = (verdict: string): Call => ({
  name: "finish_review",
  args: { verdict, summary: "Reviewed.", resolutions: [] },
})

const result = (server: Server, index: number) => server.toolResults(index).at(-1) ?? ""

// The changed-file rows of inspect_changes, before its Withheld section.
const rowNames = (inspect: string) =>
  (inspect.split(/^Withheld:/mu)[0] ?? "")
    .split("\n")
    .filter((line) => /^(?:added|modified|deleted|renamed|copied|type_changed)\t/u.test(line))
    .map((line) => line.split("\t").at(-1) ?? "")

// The reason listed for a withheld path in inspect_changes.
const inspectReason = (inspect: string, file: string) => {
  const lines = inspect.split("\n")
  const header = lines.findIndex((line) => line.startsWith("Withheld:"))
  expect(header).toBeGreaterThanOrEqual(0)
  const line = lines.slice(header).find((candidate) => candidate.startsWith(`${file}\t`))
  expect(line).toBeDefined()
  return line?.slice(file.length + 1) ?? ""
}

interface WithheldEntry {
  readonly path: string
  readonly reason: unknown
}

const withheldEntries = (final: unknown): WithheldEntry[] => {
  const reviewed = (final as { result?: { reviewed?: { withheld?: unknown } } }).result?.reviewed
  const entries = reviewed?.withheld
  if (!Array.isArray(entries)) {
    throw new TypeError("The result has no reviewed.withheld list")
  }
  return entries as WithheldEntry[]
}

const expectReason = (reason: unknown) => {
  if (typeof reason !== "string") {
    throw new TypeError("A withheld entry needs a reason string")
  }
  expect(reason.trim()).not.toBe("")
  expect(reason).not.toContain(SECRET)
}

const expectNoSecret = (server: Server, final: unknown) => {
  const lastIndex = server.requests.length - 1
  for (const text of server.toolResults(lastIndex)) {
    expect(text).not.toContain(SECRET)
  }
  expect(JSON.stringify(final)).not.toContain(SECRET)
}

const expectInspect = (inspect: string, rows: readonly string[], withheld: readonly string[]) => {
  expect(inspect).toMatch(/^Withheld:/mu)
  for (const file of withheld) {
    expect(inspectReason(inspect, file).trim()).not.toBe("")
  }
  expect(rowNames(inspect)).toStrictEqual(rows)
}

const expectWithheldReads = (server: Server, reads: readonly { index: number; file: string }[]) => {
  for (const { index, file } of reads) {
    expect(result(server, index)).toContain(`[withheld: ${file}`)
  }
}

const expectWithheldResult = (final: unknown, paths: readonly string[], files: number) => {
  expect(final).toMatchObject({
    status: "completed",
    result: { status: "complete", verdict: "approve", reviewed: { files } },
  })
  const entries = withheldEntries(final)
  expect(entries.map((entry) => entry.path)).toStrictEqual(paths)
  for (const entry of entries) {
    expectReason(entry.reason)
  }
}

describe("withheld credential files over Spindle MCP", () => {
  it("withholds credential files in a commit from every read", async () => {
    const repo = committed({
      "src/average.js": halved,
      ".env": `TOKEN=${SECRET}\n`,
      "deploy/server.pem": `-----BEGIN PRIVATE KEY-----\n${SECRET}\n-----END PRIVATE KEY-----\n`,
      ".env.example": "API_KEY=\n",
    })
    const server = await open(repo.root, [
      { name: "inspect_changes" },
      { name: "read_diff" },
      { name: "read_diff", args: { path: ".env" } },
      { name: "read_file", args: { path: ".env" } },
      { name: "read_file", args: { path: ".env", version: "base" } },
      { name: "search_code", args: { pattern: SECRET } },
      { name: "read_file", args: { path: ".env.example" } },
      record(),
      finish("approve"),
    ])
    const final = await server.review({ commit: "HEAD" })
    const inspect = result(server, 1)
    expectInspect(inspect, [".env.example", "src/average.js"], [".env", "deploy/server.pem"])
    expect(result(server, 2)).toContain("+export const half")
    const wholeDiff = result(server, 2).trimEnd()
    expect(wholeDiff.split("\n").at(-1)).toMatch(/^\[withheld: 2 files\b/u)
    expectWithheldReads(server, [
      { index: 3, file: ".env" },
      { index: 4, file: ".env" },
      { index: 5, file: ".env" },
    ])
    const search = result(server, 6)
    expect(search).not.toMatch(/^(?:\.env|deploy\/server\.pem):/mu)
    expect(result(server, 7)).toContain("API_KEY=")
    expect(result(server, 8)).toContain("Recorded 0 findings")
    expectWithheldResult(final, [".env", "deploy/server.pem"], 2)
    expectNoSecret(server, final)
  }, 60_000)

  it("withholds both names of a committed rename", async () => {
    const repo = repository({}, { ".env": `TOKEN=${SECRET}\n` })
    repo.git("mv", ".env", ".env.example")
    repo.git("commit", "-qm", "rename env")
    const server = await open(repo.root, [
      { name: "inspect_changes" },
      { name: "read_diff" },
      { name: "read_file", args: { path: ".env.example" } },
      { name: "read_file", args: { path: ".env", version: "base" } },
      record(),
      finish("approve"),
    ])
    const final = await server.review({ commit: "HEAD" })
    const inspect = result(server, 1)
    expect(inspect).toMatch(/^Withheld:/mu)
    expect(inspectReason(inspect, ".env").trim()).not.toBe("")
    expect(inspectReason(inspect, ".env.example").trim()).not.toBe("")
    expect(rowNames(inspect)).toStrictEqual([])
    const wholeDiff = result(server, 2).trimEnd()
    expect(wholeDiff).not.toContain(SECRET)
    expect(wholeDiff.split("\n").at(-1)).toMatch(/^\[withheld: \d+ files?\b/u)
    expect(result(server, 3)).toContain("[withheld: .env.example")
    expect(result(server, 4)).toContain("[withheld: .env")
    expect(result(server, 5)).toContain("Recorded 0 findings")
    expectWithheldResult(final, [".env", ".env.example"], 0)
    expectNoSecret(server, final)
  }, 60_000)

  it("withholds uncommitted working-copy credential files", async () => {
    const repo = repository(
      {
        "src/average.js": halved,
        ".env": `TOKEN=${SECRET}\n`,
        "secrets/id_rsa": `KEY=${SECRET}\n`,
      },
      { "secrets/id_rsa": "KEY=old\n" },
    )
    const server = await open(repo.root, [
      { name: "inspect_changes" },
      { name: "read_diff" },
      { name: "read_file", args: { path: ".env" } },
      { name: "read_file", args: { path: "secrets/id_rsa" } },
      { name: "search_code", args: { pattern: SECRET } },
      record(),
      finish("approve"),
    ])
    const final = await server.review()
    const inspect = result(server, 1)
    expect(inspect).toMatch(/^Withheld:/mu)
    expect(inspectReason(inspect, ".env").trim()).not.toBe("")
    expect(inspectReason(inspect, "secrets/id_rsa").trim()).not.toBe("")
    expect(rowNames(inspect)).toStrictEqual(["src/average.js"])
    const wholeDiff = result(server, 2).trimEnd()
    expect(wholeDiff).toContain("+export const half")
    expect(wholeDiff.split("\n").at(-1)).toMatch(/^\[withheld: 2 files\b/u)
    expect(result(server, 3)).toContain("[withheld: .env")
    expect(result(server, 4)).toContain("[withheld: secrets/id_rsa")
    const search = result(server, 5)
    expect(search).not.toMatch(/^(?:\.env|secrets\/id_rsa):/mu)
    expect(result(server, 6)).toContain("Recorded 0 findings")
    expectWithheldResult(final, [".env", "secrets/id_rsa"], 1)
    expectNoSecret(server, final)
  }, 60_000)

  it("withholds a staged credential file", async () => {
    const repo = repository({})
    repo.write("src/average.js", halved)
    repo.write(".env", `TOKEN=${SECRET}\n`)
    repo.git("add", "src/average.js", ".env")
    const server = await open(repo.root, [
      { name: "inspect_changes" },
      { name: "read_diff" },
      { name: "read_file", args: { path: ".env" } },
      { name: "search_code", args: { pattern: SECRET } },
      record(),
      finish("approve"),
    ])
    const final = await server.review({ changes: "staged" })
    const inspect = result(server, 1)
    expect(inspect).toMatch(/^Withheld:/mu)
    expect(inspectReason(inspect, ".env").trim()).not.toBe("")
    expect(rowNames(inspect)).toStrictEqual(["src/average.js"])
    const wholeDiff = result(server, 2).trimEnd()
    expect(wholeDiff).toContain("+export const half")
    expect(wholeDiff.split("\n").at(-1)).toMatch(/^\[withheld: 1 files?\b/u)
    expect(result(server, 3)).toContain("[withheld: .env")
    const search = result(server, 4)
    expect(search).not.toMatch(/^\.env:/mu)
    expect(result(server, 5)).toContain("Recorded 0 findings")
    expectWithheldResult(final, [".env"], 1)
    expectNoSecret(server, final)
  }, 60_000)
})
