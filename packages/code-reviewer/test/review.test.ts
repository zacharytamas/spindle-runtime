import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { committed, repository, reviewer, settings } from "#code-reviewer/test/fixture.ts"
import type { Call } from "#code-reviewer/test/fixture.ts"

const halved =
  "export const average = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length\nexport const half = (n) => n / 2\n"

const emptyList = {
  severity: "high",
  category: "defect",
  title: "average of an empty list is NaN",
  location: { path: "src/average.js", start: 1, end: 1 },
  claim: "average([]) divides 0 by 0 and returns NaN",
  evidence: "reduce starts at 0 and xs.length is 0",
}

const record = (extra: Record<string, unknown> = {}): Call => ({
  name: "record_assessment",
  args: { summary: "Adds half.", findings: [emptyList], ...extra },
})

const finish = (verdict: string, resolutions: unknown[], extra: Record<string, unknown> = {}): Call => ({
  name: "finish_review",
  args: { verdict, summary: "Reviewed.", resolutions, ...extra },
})

const kept = { id: "F1", disposition: "kept", basis: "evidence", reason: "Unchanged by the answers." }

const servers: { close: () => Promise<void> }[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()))
})

const open = async (workspace: string, script: readonly Call[], env: Record<string, string> = {}) => {
  const server = await reviewer(workspace, script, env)
  servers.push(server)
  return server
}

// Every file under a directory with its content hash and modification time, to show that a review wrote nothing.
const filesUnder = (root: string) => {
  const files: string[] = []
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = path.join(dir, name)
      if (statSync(full).isDirectory()) {
        walk(full)
      } else {
        const hash = createHash("sha256").update(readFileSync(full)).digest("hex")
        files.push(`${path.relative(root, full)} ${hash} ${statSync(full).mtimeMs}`)
      }
    }
  }
  walk(root)
  return files.toSorted()
}

describe("code reviewer over Spindle MCP", () => {
  it("publishes only the commit as its input", async () => {
    const repo = repository({})
    const server = await open(repo.root, [])
    const { result } = (await server.list()) as unknown as {
      result: { tools: { name: string; inputSchema: { properties: object } }[] }
    }
    const tool = result.tools.find((item) => item.name === "review_code")
    expect(Object.keys(tool?.inputSchema.properties ?? {})).toStrictEqual(["commit"])
    expect(result.tools.map((item) => item.name)).toContain("spindle_answer")
  }, 30_000)

  it("reviews the commit resolved at inspection even when the branch moves during the interview", async () => {
    const repo = committed({ "src/average.js": halved }, "add half")
    const reviewed = repo.git("rev-parse", "HEAD")
    const question = { audience: "host", prompt: "Must average accept an empty list?", affects: ["F1"] }
    const server = await open(repo.root, [
      { name: "inspect_changes" },
      { name: "read_diff", args: { path: "src/average.js" } },
      record({ questions: [question] }),
      { name: "ask_host" },
      { name: "read_file", args: { path: "src/average.js" } },
      finish("request_changes", [kept]),
    ])
    const first = await server.review()
    expect(first).toMatchObject({
      status: "needs_input",
      questions: [{ id: "host-1", prompt: expect.stringContaining("Must average accept an empty list?") }],
    })
    // The author commits again before answering.
    repo.write("src/average.js", "export const average = () => 0\n")
    repo.git("commit", "-qam", "rewrite")
    const final = await server.answer(first.continuation, [{ id: "host-1", answer: "Yes." }])
    expect(server.toolResults(5).at(-1)).toContain("export const half")
    expect(final).toMatchObject({
      status: "completed",
      result: {
        status: "complete",
        verdict: "request_changes",
        findings: [{ id: "F1", origin: "independent", severity: "high" }],
        interview: [{ id: "host-1", audience: "host", answer: "Yes." }],
        reviewed: { target: { commit: "HEAD" }, head: reviewed, files: 1 },
      },
    })
  }, 60_000)

  it("runs no program the repository configures and leaves its Git directory untouched", async () => {
    const repo = committed({
      "src/average.js": halved,
      "notes.dat": "new\n",
      ".gitattributes": "* diff=probe filter=probe\n",
    })
    const ran = path.join(repo.root, "..", `${path.basename(repo.root)}-ran`)
    const program = path.join(repo.root, "..", `${path.basename(repo.root)}-program`)
    writeFileSync(program, `#!/bin/sh\necho "$0 $*" >> ${ran}\ncat "$@" 2>/dev/null\n`)
    chmodSync(program, 0o755)
    // Every setting here would run the program, or change what the reviewer sees, if Git read the repository's config.
    for (const key of [
      "diff.probe.textconv",
      "diff.external",
      "filter.probe.clean",
      "filter.probe.smudge",
      "core.fsmonitor",
      "core.pager",
      "gpg.program",
      "core.hooksPath",
    ]) {
      repo.git("config", key, program)
    }
    repo.git("config", "log.showSignature", "true")
    repo.git("config", "alias.log", `!${program}`)
    // The reviewed commit is signed, so `git log` would run gpg.program with log.showSignature on.
    const signed = [
      `tree ${repo.git("rev-parse", "HEAD^{tree}")}`,
      `parent ${repo.git("rev-parse", "HEAD~1")}`,
      "author T <t@example.com> 1700000000 +0000",
      "committer T <t@example.com> 1700000000 +0000",
      "gpgsig -----BEGIN PGP SIGNATURE-----",
      " ",
      " iQEz",
      " -----END PGP SIGNATURE-----",
      "",
      "signed change",
      "",
    ].join("\n")
    const object = path.join(repo.root, "..", `${path.basename(repo.root)}-commit`)
    writeFileSync(object, signed)
    repo.git("update-ref", "refs/heads/main", repo.git("hash-object", "-t", "commit", "-w", object))
    // A replace ref would show the parent as another commit with another tree.
    const decoy = repo.git("commit-tree", "-m", "decoy", repo.git("hash-object", "-t", "tree", "--stdin"))
    repo.git("replace", repo.git("rev-parse", "HEAD~1"), decoy)
    // Age every file in the repository, its Git directory included, so a write or a refreshed time shows up.
    const old = new Date("2020-01-01T00:00:00Z")
    for (const file of filesUnder(repo.root)) {
      utimesSync(path.join(repo.root, file.split(" ")[0] ?? ""), old, old)
    }
    const before = filesUnder(repo.root)
    const server = await open(repo.root, [
      { name: "inspect_changes" },
      { name: "read_diff" },
      { name: "read_file", args: { path: "notes.dat" } },
      { name: "search_code", args: { pattern: "half" } },
      { name: "file_history", args: { path: "src/average.js" } },
      { name: "record_assessment", args: { summary: "Adds half.", findings: [] } },
      finish("approve", []),
    ])
    await expect(server.review()).resolves.toMatchObject({
      status: "completed",
      result: { verdict: "approve", reviewed: { files: 3 } },
    })
    expect(server.toolResults(2).at(-1)).toContain("+export const half")
    expect(server.toolResults(3).at(-1)).toContain("1\tnew")
    expect(server.toolResults(4).at(-1)).toContain("src/average.js:2:")
    expect(server.toolResults(5).at(-1)).toMatch(/signed change[\s\S]*init/u)
    expect(server.toolResults(5).at(-1)).not.toContain("decoy")
    expect(filesUnder(repo.root)).toStrictEqual(before)
    expect(existsSync(ran) ? readFileSync(ran, "utf8") : "").toBe("")
  }, 60_000)

  it("refuses to approve over a blocking finding or to change one without revising it", async () => {
    const repo = committed({ "src/average.js": halved })
    const softened = { ...kept, revised: { ...emptyList, severity: "low" } }
    const server = await open(repo.root, [
      { name: "inspect_changes" },
      { name: "read_diff" },
      record(),
      finish("approve_with_comments", [kept]),
      finish("approve", [softened]),
      finish("request_changes", [kept, kept]),
      finish("request_changes", [kept]),
    ])
    await expect(server.review()).resolves.toMatchObject({
      status: "completed",
      result: { verdict: "request_changes" },
    })
    expect(server.toolResults(4).at(-1)).toContain("A critical or high finding stands")
    expect(server.toolResults(5).at(-1)).toContain("Only a revised resolution may carry a revised finding: F1")
    expect(server.toolResults(6).at(-1)).toContain("Resolve each finding exactly once")
  }, 60_000)

  it("refuses an assessment that skips a changed file, then a forgotten or contradictory finish", async () => {
    const repo = committed({ "src/average.js": halved, "src/other.js": "export const x = 1\n" })
    const server = await open(repo.root, [
      { name: "inspect_changes" },
      record(),
      { name: "read_diff" },
      record({ skipped: [{ path: "src/other.js", reason: "A constant." }] }),
      finish("request_changes", []),
      finish("approve", [kept]),
      finish("request_changes", [kept]),
    ])
    const final = await server.review()
    expect(server.toolResults(2).at(-1)).toContain("src/other.js")
    expect(server.toolResults(5).at(-1)).toContain("Resolve these findings: F1")
    expect(server.toolResults(6).at(-1)).toContain("A critical or high finding stands")
    expect(final).toMatchObject({
      status: "completed",
      result: { verdict: "request_changes", reviewed: { skipped: [{ path: "src/other.js" }] } },
    })
  }, 60_000)

  it("ends with an incomplete result, not a lost conversation, when it asks before assessing", async () => {
    const repo = committed({ "src/average.js": halved })
    const server = await open(repo.root, [{ name: "inspect_changes" }, { name: "ask_host" }])
    await expect(server.review()).resolves.toMatchObject({ status: "completed", result: { status: "incomplete" } })
  }, 30_000)

  it("rejects invented locations, and questions when the repository turns the interview off", async () => {
    const repo = committed({ "src/average.js": halved })
    writeFileSync(path.join(repo.root, "agents.toml"), settings({ interview: false }))
    const invented = { ...emptyList, location: { path: "src/average.js", start: 40, end: 41 } }
    const question = { audience: "operator", prompt: "Is NaN acceptable?", affects: ["F1"] }
    const server = await open(repo.root, [
      { name: "inspect_changes" },
      { name: "read_diff" },
      { name: "record_assessment", args: { summary: "Adds half.", findings: [invented] } },
      record({ questions: [question] }),
      record(),
      finish("request_changes", [kept]),
    ])
    const final = await server.review()
    expect(server.toolResults(3).at(-1)).toContain("src/average.js:40-41 does not exist")
    expect(server.toolResults(4).at(-1)).toContain("disabled the interview")
    expect(final).toMatchObject({ status: "completed", result: { verdict: "request_changes", interview: [] } })
  }, 60_000)

  it("withdraws a finding on an operator answer and keeps its basis", async () => {
    const repo = committed({ "src/average.js": halved }, "add half")
    const sha = repo.git("rev-parse", "HEAD")
    const question = { audience: "operator", prompt: "Do callers ever pass an empty list?", affects: ["F1"] }
    const withdrawn = { id: "F1", disposition: "withdrawn", basis: "operator_claim", reason: "Callers never do." }
    const server = await open(repo.root, [
      { name: "inspect_changes" },
      { name: "read_diff" },
      record({ findings: [{ ...emptyList, severity: "medium" }], questions: [question] }),
      { name: "ask_host" },
      finish("approve", [withdrawn]),
    ])
    // A commit message search names the commit without reading the index.
    const first = await server.review({ commit: ":/add half" })
    expect(first).toMatchObject({
      questions: [{ id: "operator-1", prompt: expect.stringContaining("For the human operator") }],
    })
    const final = await server.answer(first.continuation, [{ id: "operator-1", answer: "Operator: never." }])
    expect(final).toMatchObject({
      result: {
        verdict: "approve",
        findings: [],
        resolved: [{ id: "F1", disposition: "withdrawn", basis: "operator_claim" }],
        reviewed: { target: { commit: ":/add half" }, head: sha },
      },
    })
  }, 60_000)

  it("shows both sides of a file that became a directory, keeps tabs in names, and refuses a directory as a file", async () => {
    const repo = repository({}, { "lib/util.js": "export const u = 1\n", config: "x\n" })
    repo.git("rm", "-q", "-r", "lib", "config")
    repo.write("lib", "export const u = 2\n")
    repo.write("config/index.js", "export default {}\n")
    repo.write("a\tb.js", "tabbed\n")
    repo.git("add", "-A")
    repo.git("commit", "-qm", "reshape")
    const onTabbed = { ...emptyList, location: { path: "a\tb.js", start: 1, end: 1 } }
    const server = await open(repo.root, [
      { name: "inspect_changes" },
      // A read under another spelling still counts as viewing that file.
      { name: "read_file", args: { path: "./lib" } },
      { name: "read_diff", args: { path: "config" } },
      { name: "read_file", args: { path: "config/" } },
      { name: "read_file", args: { path: "./a\tb.js" } },
      { name: "read_diff", args: { path: "config/index.js" } },
      { name: "read_diff", args: { path: "lib/util.js" } },
      { name: "read_diff", args: { path: "a\tb.js" } },
      { name: "record_assessment", args: { summary: "Reshapes files.", findings: [onTabbed] } },
      finish("request_changes", [kept]),
    ])
    await expect(server.review()).resolves.toMatchObject({
      result: { reviewed: { files: 5 }, findings: [{ location: { path: "a\tb.js" } }] },
    })
    expect(server.toolResults(1).at(-1)).toMatch(
      /added\t\+1 -0\tconfig\/index\.js[\s\S]*deleted\t\+0 -1\tlib\/util\.js/u,
    )
    // A path that was a file names only itself, not the directory that replaced it.
    expect(server.toolResults(3).at(-1)).toMatch(/\+\+\+ \/dev\/null\n@@ -1 \+0,0 @@\n-x/u)
    expect(server.toolResults(3).at(-1)).not.toContain("config/index.js")
    expect(server.toolResults(4).at(-1)).toContain("config/ is not a file")
    // A tab is part of the name, not a separator.
    expect(server.toolResults(5).at(-1)).toContain("1\ttabbed")
  }, 60_000)

  it("reviews a root commit in a SHA-256 repository, and refuses index paths and missing commits", async () => {
    const repo = repository({}, {}, "sha256")
    const server = await open(repo.root, [
      { name: "inspect_changes" },
      { name: "read_diff" },
      { name: "record_assessment", args: { summary: "First commit.", findings: [] } },
      finish("approve", []),
    ])
    await expect(server.review()).resolves.toMatchObject({
      result: { reviewed: { files: 1, head: repo.git("rev-parse", "HEAD") } },
    })
    expect(server.toolResults(2).at(-1)).toContain("+export const average")
    for (const commit of [":src/average.js", "no-such-branch"]) {
      const refused = await open(repo.root, [{ name: "inspect_changes" }])
      await refused.review({ commit }).catch(() => undefined)
      expect(refused.toolResults(1).at(-1)).toContain(`Cannot resolve ${JSON.stringify(commit)} to a commit`)
    }
  }, 60_000)

  it("refuses a temporary directory inside the repository and claims that no answer supports", async () => {
    const repo = committed({ "src/average.js": halved })
    const inner = path.join(repo.root, "tmp")
    mkdirSync(inner)
    const refused = await open(repo.root, [{ name: "inspect_changes" }], { TMPDIR: inner })
    await refused.review().catch(() => undefined)
    expect(refused.toolResults(1).at(-1)).toContain("is inside the reviewed repository")
    expect(readdirSync(inner)).toStrictEqual([])
    // A missing TMPDIR inside the repository is refused without creating it.
    const missing = path.join(repo.root, "missing", "sub")
    const absent = await open(repo.root, [{ name: "inspect_changes" }], { TMPDIR: missing })
    await absent.review().catch(() => undefined)
    expect(absent.toolResults(1).at(-1)).toContain("does not exist")
    expect(existsSync(path.join(repo.root, "missing"))).toBe(false)
    const claimed = { id: "F1", disposition: "withdrawn", basis: "host_claim", reason: "The host said so." }
    // Its own temporary directory, so every private Git directory the review makes is visible here.
    const temporary = mkdtempSync(path.join(tmpdir(), "reviewer-tmp-"))
    const server = await open(
      repo.root,
      [
        { name: "inspect_changes" },
        { name: "read_diff" },
        record(),
        finish("approve", [claimed]),
        finish("request_changes", [kept]),
      ],
      { TMPDIR: temporary },
    )
    await expect(server.review()).resolves.toMatchObject({ result: { verdict: "request_changes" } })
    expect(server.toolResults(4).at(-1)).toContain("No answer from that audience supports the claimed basis of: F1")
    // Each tool call removes the private Git directories it made, including the calls that failed.
    const [root] = readdirSync(temporary)
    expect(root === undefined ? [] : readdirSync(path.join(temporary, root))).toStrictEqual([])
  }, 60_000)

  it("keeps reviewing its own repository when core.worktree points at another checkout", async () => {
    const repo = committed({ "src/average.js": halved }, "add half")
    const other = repository({})
    repo.git("config", "core.worktree", other.root)
    const question = { audience: "host", prompt: "Must average accept an empty list?", affects: ["F1"] }
    const server = await open(repo.root, [
      { name: "inspect_changes" },
      { name: "read_diff", args: { path: "src/average.js" } },
      record({ questions: [question] }),
      { name: "ask_host" },
      { name: "read_diff", args: { path: "src/average.js" } },
      finish("request_changes", [kept]),
    ])
    const first = await server.review()
    expect(server.toolResults(2).at(-1)).toContain("+export const half")
    await expect(server.answer(first.continuation, [{ id: "host-1", answer: "Yes." }])).resolves.toMatchObject({
      result: { verdict: "request_changes" },
    })
    // A fresh worker reopens the review, and still reads this repository.
    expect(server.toolResults(5).at(-1)).toContain("+export const half")
  }, 60_000)

  it("refuses a commit that renames a file whose name is not valid UTF-8", async () => {
    const repo = repository({})
    const blob = repo.git("rev-parse", "HEAD:src/average.js")
    const tree = (name: Buffer) =>
      execFileSync("git", ["mktree", "-z"], {
        cwd: repo.root,
        input: Buffer.concat([Buffer.from(`100644 blob ${blob}\t`), name, Buffer.from("\0")]),
        encoding: "utf8",
      }).trim()
    const before = repo.git("commit-tree", tree(Buffer.from([0x6f, 0xff])), "-p", "HEAD", "-m", "odd")
    const after = repo.git("commit-tree", tree(Buffer.from("new")), "-p", before, "-m", "rename")
    const server = await open(repo.root, [{ name: "inspect_changes" }])
    await server.review({ commit: after }).catch(() => undefined)
    expect(server.toolResults(1).at(-1)).toContain("not valid UTF-8")
  }, 60_000)
})
