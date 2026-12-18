import { renameSync, rmSync } from "node:fs"
import path from "node:path"
import { afterEach, expect, test } from "vitest"
import { committed, repository, reviewer } from "#code-reviewer/test/fixture.ts"

const SECRET = "SPINDLE_FAKE_SECRET_7c1e"
const halved =
  "export const average = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length\nexport const half = (n) => n / 2\n"
const reason = expect.any(String)
const servers: { close: () => Promise<void> }[] = []
afterEach(async () => await Promise.all(servers.splice(0).map((server) => server.close())))
const open = async (workspace: string, script: Parameters<typeof reviewer>[1]) => {
  const server = await reviewer(workspace, script)
  servers.push(server)
  return server
}
const record = { name: "record_assessment", args: { summary: "Reviewed the change.", findings: [] } }
const approve = { name: "finish_review", args: { verdict: "approve", summary: "Done.", resolutions: [] } }
const result = (server: Awaited<ReturnType<typeof reviewer>>, index: number) => server.toolResults(index).at(-1) ?? ""
const expectNoSecret = (server: Awaited<ReturnType<typeof reviewer>>, final: unknown) => {
  expect(server.toolResults(server.requests.length - 1).filter((text) => text.includes(SECRET))).toStrictEqual([])
  expect(JSON.stringify(final)).not.toContain(SECRET)
}
const rowPaths = (inspect: string) =>
  inspect
    .split("\n")
    .filter((line) => /^(?:added|modified|deleted|renamed|copied|type_changed)\t/u.test(line))
    .map((line) => line.split("\t").at(-1) ?? "")

test("withholds credential files in a commit from every read", async () => {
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
    record,
    approve,
  ])
  const final = await server.review({ commit: "HEAD" })
  const inspect = result(server, 1)
  expect(inspect).toMatch(/^Withheld:/mu)
  expect(inspect).toContain("\n.env\t")
  expect(inspect).toContain("\ndeploy/server.pem\t")
  expect(rowPaths(inspect)).toStrictEqual([".env.example", "src/average.js"])
  expect(result(server, 2)).toMatch(/\+export const half[\s\S]*\n\[withheld: 2 files\b[^\n]*\n?$/u)
  for (const index of [3, 4, 5]) {
    expect(result(server, index)).toContain("[withheld: .env")
  }
  expect(result(server, 6)).not.toMatch(/^(?:\.env|deploy\/server\.pem):/mu)
  expect(result(server, 7)).toContain("API_KEY=")
  expect(result(server, 8)).toContain("Recorded 0 findings")
  expect(final).toMatchObject({
    status: "completed",
    result: {
      status: "complete",
      verdict: "approve",
      reviewed: { files: 2, withheld: [".env", "deploy/server.pem"].map((path) => ({ path, reason })) },
    },
  })
  expectNoSecret(server, final)
}, 60_000)

test("withholds both names of a committed rename", async () => {
  const repo = repository({}, { ".env": `TOKEN=${SECRET}\n` })
  repo.git("mv", ".env", ".env.example")
  repo.git("commit", "-qm", "rename env")
  const server = await open(repo.root, [
    { name: "inspect_changes" },
    { name: "read_diff" },
    { name: "read_file", args: { path: ".env.example" } },
    { name: "read_file", args: { path: ".env", version: "base" } },
    record,
    approve,
  ])
  const final = await server.review({ commit: "HEAD" })
  const inspect = result(server, 1)
  expect(inspect).toMatch(/^Withheld:/mu)
  expect(inspect).toContain("\n.env\t")
  expect(inspect).toContain("\n.env.example\t")
  expect(rowPaths(inspect)).toStrictEqual([])
  expect(result(server, 2)).not.toContain(SECRET)
  expect(result(server, 2).trimEnd().split("\n").at(-1)).toMatch(/^\[withheld: \d+ files?\b/u)
  expect(result(server, 3)).toContain("[withheld: .env.example")
  expect(result(server, 4)).toContain("[withheld: .env")
  expect(result(server, 5)).toContain("Recorded 0 findings")
  expect(final).toMatchObject({
    status: "completed",
    result: {
      status: "complete",
      verdict: "approve",
      reviewed: { files: 0, withheld: [".env", ".env.example"].map((path) => ({ path, reason })) },
    },
  })
  expectNoSecret(server, final)
}, 60_000)

test("withholds an ordinary file renamed on disk to a credential name", async () => {
  const repo = repository({}, { "config.txt": `TOKEN=${SECRET}\nmore\nlines\n` })
  renameSync(path.join(repo.root, "config.txt"), path.join(repo.root, "credentials.json"))
  const server = await open(repo.root, [
    { name: "inspect_changes" },
    { name: "read_diff" },
    { name: "read_diff", args: { path: "config.txt" } },
    { name: "read_file", args: { path: "config.txt", version: "base" } },
    { name: "search_code", args: { pattern: SECRET } },
    record,
    approve,
  ])
  const final = await server.review()
  const inspect = result(server, 1)
  expect(inspect).toMatch(/^Withheld:/mu)
  expect(inspect).toContain("\nconfig.txt\t")
  expect(inspect).toContain("\ncredentials.json\t")
  expect(rowPaths(inspect)).toStrictEqual([])
  expect(result(server, 2)).not.toContain(SECRET)
  expect(result(server, 3)).toContain("[withheld: config.txt")
  expect(result(server, 4)).toContain("[withheld: config.txt")
  expect(result(server, 5)).not.toContain(SECRET)
  expect(result(server, 6)).toContain("Recorded 0 findings")
  expect(final).toMatchObject({
    status: "completed",
    result: {
      status: "complete",
      verdict: "approve",
      reviewed: { files: 0, withheld: ["config.txt", "credentials.json"].map((path) => ({ path, reason })) },
    },
  })
  expectNoSecret(server, final)
}, 60_000)

test("withholds an ordinary file renamed on disk to an ignored credential name", async () => {
  const repo = repository({}, { ".gitignore": ".env\n", "config.txt": `TOKEN=${SECRET}\nmore\nlines\n` })
  renameSync(path.join(repo.root, "config.txt"), path.join(repo.root, ".env"))
  const server = await open(repo.root, [
    { name: "inspect_changes" },
    { name: "read_diff" },
    { name: "read_file", args: { path: "config.txt", version: "base" } },
    record,
    approve,
  ])
  const final = await server.review()
  const inspect = result(server, 1)
  expect(inspect).toMatch(/^Withheld:/mu)
  expect(inspect).toContain("\nconfig.txt\t")
  expect(rowPaths(inspect)).toStrictEqual([])
  expect(result(server, 2)).not.toContain(SECRET)
  expect(result(server, 3)).toContain("[withheld: config.txt")
  expect(result(server, 4)).toContain("Recorded 0 findings")
  expect(final).toMatchObject({
    status: "completed",
    result: {
      status: "complete",
      verdict: "approve",
      reviewed: { files: 0, withheld: [{ path: "config.txt", reason }] },
    },
  })
  expectNoSecret(server, final)
}, 60_000)

test("withholds both names of an uncommitted working-copy rename", async () => {
  const repo = repository({}, { ".env": `TOKEN=${SECRET}\n` })
  renameSync(path.join(repo.root, ".env"), path.join(repo.root, ".env.example"))
  const server = await open(repo.root, [
    { name: "inspect_changes" },
    { name: "read_diff" },
    { name: "read_file", args: { path: ".env.example" } },
    { name: "search_code", args: { pattern: SECRET } },
    record,
    approve,
  ])
  const final = await server.review()
  const inspect = result(server, 1)
  expect(inspect).toMatch(/^Withheld:/mu)
  expect(inspect).toContain("\n.env\t")
  expect(inspect).toContain("\n.env.example\t")
  expect(rowPaths(inspect)).toStrictEqual([])
  expect(result(server, 2)).not.toContain(SECRET)
  expect(result(server, 3)).toContain("[withheld: .env.example")
  expect(result(server, 4)).not.toMatch(/^\.env(?:\.example)?:/mu)
  expect(result(server, 5)).toContain("Recorded 0 findings")
  expect(final).toMatchObject({
    status: "completed",
    result: {
      status: "complete",
      verdict: "approve",
      reviewed: { files: 0, withheld: [".env", ".env.example"].map((path) => ({ path, reason })) },
    },
  })
  expectNoSecret(server, final)
}, 60_000)

test("keeps the default review on uncommitted changes when the only change is withheld", async () => {
  const repo = repository({ ".env": `TOKEN=${SECRET}\n` })
  const server = await open(repo.root, [{ name: "inspect_changes" }, record, approve])
  const final = await server.review()
  expect(final).toMatchObject({
    status: "completed",
    result: {
      status: "complete",
      verdict: "approve",
      reviewed: {
        target: { kind: "uncommitted" },
        files: 0,
        withheld: [{ path: ".env", reason }],
      },
    },
  })
  expectNoSecret(server, final)
}, 60_000)

test("withholds uncommitted working-copy credential files", async () => {
  const repo = repository(
    { "src/average.js": halved, ".env": `TOKEN=${SECRET}\n`, "secrets/id_rsa": `KEY=${SECRET}\n` },
    { "secrets/id_rsa": "KEY=old\n" },
  )
  const server = await open(repo.root, [
    { name: "inspect_changes" },
    { name: "read_diff" },
    { name: "read_file", args: { path: ".env" } },
    { name: "read_file", args: { path: "secrets/id_rsa" } },
    { name: "search_code", args: { pattern: SECRET } },
    record,
    approve,
  ])
  const final = await server.review()
  const inspect = result(server, 1)
  expect(inspect).toMatch(/^Withheld:/mu)
  expect(inspect).toContain("\n.env\t")
  expect(inspect).toContain("\nsecrets/id_rsa\t")
  expect(rowPaths(inspect)).toStrictEqual(["src/average.js"])
  expect(result(server, 2)).toMatch(/\+export const half[\s\S]*\n\[withheld: 2 files\b[^\n]*\n?$/u)
  expect(result(server, 3)).toContain("[withheld: .env")
  expect(result(server, 4)).toContain("[withheld: secrets/id_rsa")
  expect(result(server, 5)).not.toMatch(/^(?:\.env|secrets\/id_rsa):/mu)
  expect(result(server, 6)).toContain("Recorded 0 findings")
  expect(final).toMatchObject({
    status: "completed",
    result: {
      status: "complete",
      verdict: "approve",
      reviewed: { files: 1, withheld: [".env", "secrets/id_rsa"].map((path) => ({ path, reason })) },
    },
  })
  expectNoSecret(server, final)
}, 60_000)

test("withholds a credential file under a path that changed from file to directory", async () => {
  const repo = repository({}, { conf: "plain\n" })
  rmSync(path.join(repo.root, "conf"))
  repo.write("conf/.env", `TOKEN=${SECRET}\n`)
  repo.write("conf/app.js", "export const conf = true\n")
  repo.git("add", "-A")
  repo.git("commit", "-qm", "replace file with directory")
  const server = await open(repo.root, [
    { name: "inspect_changes" },
    { name: "read_diff" },
    { name: "read_diff", args: { path: "conf" } },
    record,
    approve,
  ])
  const final = await server.review({ commit: "HEAD" })
  expect(result(server, 2)).toContain("+export const conf = true")
  expect(result(server, 3)).toContain("-plain")
  expect(result(server, 4)).toContain("Recorded 0 findings")
  expect(final).toMatchObject({
    status: "completed",
    result: {
      status: "complete",
      verdict: "approve",
      reviewed: { withheld: [{ path: "conf/.env", reason }] },
    },
  })
  expectNoSecret(server, final)
}, 60_000)

test("shows readable files under a withheld name that became a directory", async () => {
  const repo = repository({}, { "keys.pem": `${SECRET}\n` })
  rmSync(path.join(repo.root, "keys.pem"))
  repo.write("keys.pem/notes.md", "readable notes\n")
  repo.git("add", "-A")
  repo.git("commit", "-qm", "replace key with notes")
  const server = await open(repo.root, [{ name: "inspect_changes" }, { name: "read_diff" }, record, approve])
  const final = await server.review({ commit: "HEAD" })
  expect(result(server, 2)).toContain("+readable notes")
  expect(final).toMatchObject({
    status: "completed",
    result: { reviewed: { files: 1, withheld: [{ path: "keys.pem", reason }] } },
  })
  expectNoSecret(server, final)
}, 60_000)

test("withholds committed and uncommitted credential files in a branch review", async () => {
  const repo = repository({})
  repo.git("switch", "-qc", "feature")
  repo.write("src/average.js", halved)
  repo.write("deploy/server.pem", `${SECRET}\n`)
  repo.git("add", "-A")
  repo.git("commit", "-qm", "feature")
  repo.write(".env", `TOKEN=${SECRET}\n`)
  const server = await open(repo.root, [
    { name: "inspect_changes" },
    { name: "read_diff" },
    { name: "search_code", args: { pattern: SECRET } },
    record,
    approve,
  ])
  const final = await server.review({ base: "main" })
  expect(result(server, 2)).toContain("+export const half")
  expect(final).toMatchObject({
    status: "completed",
    result: {
      reviewed: {
        target: { kind: "branch", base: "main" },
        files: 1,
        withheld: [".env", "deploy/server.pem"].map((path) => ({ path, reason })),
      },
    },
  })
  expectNoSecret(server, final)
}, 60_000)

test("withholds a staged credential file", async () => {
  const repo = repository({ "src/average.js": halved, ".env": `TOKEN=${SECRET}\n` })
  repo.git("add", "src/average.js", ".env")
  const server = await open(repo.root, [
    { name: "inspect_changes" },
    { name: "read_diff" },
    { name: "read_file", args: { path: ".env" } },
    { name: "search_code", args: { pattern: SECRET } },
    record,
    approve,
  ])
  const final = await server.review({ changes: "staged" })
  const inspect = result(server, 1)
  expect(inspect).toMatch(/^Withheld:/mu)
  expect(inspect).toContain("\n.env\t")
  expect(rowPaths(inspect)).toStrictEqual(["src/average.js"])
  expect(result(server, 2)).toMatch(/\+export const half[\s\S]*\n\[withheld: 1 files?\b[^\n]*\n?$/u)
  expect(result(server, 3)).toContain("[withheld: .env")
  expect(result(server, 4)).not.toMatch(/^\.env:/mu)
  expect(result(server, 5)).toContain("Recorded 0 findings")
  expect(final).toMatchObject({
    status: "completed",
    result: {
      status: "complete",
      verdict: "approve",
      reviewed: { files: 1, withheld: [{ path: ".env", reason }] },
    },
  })
  expectNoSecret(server, final)
}, 60_000)
