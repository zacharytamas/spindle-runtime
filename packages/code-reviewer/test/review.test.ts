import { execFileSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { age, committed, filesUnder, realTree, repository, reviewer, agentsToml } from "#code-reviewer/test/fixture.ts"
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

describe("code reviewer over Spindle MCP", () => {
  it("publishes only the review target as its input", async () => {
    const repo = repository({})
    const server = await open(repo.root, [])
    const { result } = (await server.list()) as unknown as {
      result: { tools: { name: string; description: string; inputSchema: { properties: object } }[] }
    }
    const tool = result.tools.find((item) => item.name === "review_code")
    expect(Object.keys(tool?.inputSchema.properties ?? {})).toStrictEqual(["changes", "commit", "base"])
    // The host learns it can review work in place, without committing it first.
    expect(tool?.description).toContain("no need to commit or stage first")
    expect(tool?.description).toContain('{"changes":"staged"}')
    expect(tool?.description).not.toMatch(/Commit the change first/u)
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
    // The host learns the form of a non-answer the reviewer can recognize.
    expect(first).toMatchObject({ questions: [{ prompt: expect.stringContaining("answer 'unknown:' and why") }] })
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

  it("says where it is looking from the command line without revealing what it found", async () => {
    const repo = committed({ "src/average.js": halved }, "add half")
    const question = { audience: "host", prompt: "Must average accept an empty list?", affects: ["F1"] }
    const server = await open(repo.root, [
      { name: "inspect_changes" },
      { name: "read_diff", args: { path: "src/average.js" } },
      { name: "search_code", args: { pattern: "average\\(\\[\\]" } },
      record({ questions: [question] }),
      { name: "ask_host", after: "Recording its independent assessment" },
      { name: "read_file", args: { path: "src/average.js" } },
      { ...finish("request_changes", [kept]), after: "Reading src/average.js" },
    ])
    const asked = await server.invoke("review_code", {})
    expect(asked.slice(0, -1).map((line) => line.message)).toStrictEqual([
      "Using inspect_changes",
      "Listing the changed files",
      "Reading the changes in src/average.js",
      "Searching the repository",
      "Recording its independent assessment",
    ])
    const { response } = asked.at(-1)
    expect(response).toMatchObject({ status: "needs_input", questions: [{ id: "host-1" }] })
    const answers = [{ id: "host-1", answer: "Yes." }]
    const done = await server.invoke("spindle_answer", { continuation: response.continuation, answers })
    expect(done).toMatchObject([
      { type: "progress", message: "Using read_file" },
      { type: "progress", message: "Reading src/average.js" },
      { type: "result", ok: true, response: { status: "completed", result: { verdict: "request_changes" } } },
    ])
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
    expect(server.toolResults(4).at(-1)).toContain("approve_with_comments allows only medium or low findings")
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
    expect(server.toolResults(6).at(-1)).toContain("approve allows only low findings")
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
    writeFileSync(path.join(repo.root, "agents.toml"), agentsToml({ interview: false }))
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

  it("keeps a defect the operator vouches for and settles a design concern on a follow-up answer", async () => {
    const repo = committed({ "src/average.js": halved }, "add half")
    const sha = repo.git("rev-parse", "HEAD")
    const duplicate = {
      severity: "medium",
      category: "design",
      title: "half belongs in a math module",
      location: { path: "src/average.js", start: 2, end: 2 },
      claim: "half is unrelated to averaging",
      evidence: "average.js exports only averaging helpers otherwise",
    }
    const asked = { audience: "operator", prompt: "Do callers ever pass an empty list?", affects: ["F1"] }
    const followed = { audience: "host", prompt: "Is average.js meant to hold all number helpers?", affects: ["F2"] }
    const reassured = {
      id: "F1",
      disposition: "withdrawn",
      basis: "operator_claim",
      answerId: "operator-1",
      reason: "Callers never do.",
    }
    const vouched = {
      ...reassured,
      disposition: "kept",
      reason: "The operator accepts the risk. NaN is still returned.",
    }
    const settled = {
      id: "F2",
      disposition: "withdrawn",
      basis: "host_claim",
      answerId: "host-2",
      reason: "By design.",
    }
    const server = await open(repo.root, [
      { name: "inspect_changes" },
      { name: "read_diff" },
      record({ findings: [{ ...emptyList, severity: "medium" }, duplicate], questions: [asked] }),
      { name: "ask_host" },
      finish("approve", [reassured, { ...kept, id: "F2" }]),
      { name: "follow_up", args: { questions: [followed] } },
      { name: "ask_host" },
      // The first round's question does not list F2, so its answer cannot settle it.
      finish("approve_with_comments", [vouched, { ...settled, basis: "operator_claim", answerId: "operator-1" }]),
      finish("approve", [vouched, settled]),
      finish("approve_with_comments", [vouched, settled]),
    ])
    // A commit message search names the commit without reading the index.
    const first = await server.review({ commit: ":/add half" })
    expect(first).toMatchObject({
      questions: [{ id: "operator-1", prompt: expect.stringContaining("For the human operator") }],
    })
    const second = await server.answer(first.continuation, [{ id: "operator-1", answer: "Operator: never." }])
    expect(server.toolResults(5).at(-1)).toContain("F1 is a defect")
    expect(second).toMatchObject({ questions: [{ id: "host-2" }] })
    const final = await server.answer(second.continuation, [{ id: "host-2", answer: "Yes, it is the number module." }])
    expect(server.toolResults(8).at(-1)).toContain("operator-1 does not list F2 in affects")
    expect(server.toolResults(9).at(-1)).toContain("approve allows only low findings")
    expect(final).toMatchObject({
      result: {
        verdict: "approve_with_comments",
        findings: [{ id: "F1", severity: "medium", category: "defect" }],
        resolved: [
          { id: "F1", disposition: "kept", basis: "operator_claim", answerId: "operator-1" },
          { id: "F2", disposition: "withdrawn", basis: "host_claim", answerId: "host-2" },
        ],
        interview: [
          { id: "operator-1", answer: "Operator: never." },
          { id: "host-2", answer: "Yes, it is the number module." },
        ],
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
      // read_file resolves another spelling, but only read_diff counts as coverage.
      { name: "read_file", args: { path: "./lib" } },
      { name: "read_diff", args: { path: "config" } },
      { name: "read_file", args: { path: "config/" } },
      { name: "read_file", args: { path: "./a\tb.js" } },
      { name: "read_diff", args: { path: "config/index.js" } },
      { name: "read_diff", args: { path: "lib/util.js" } },
      { name: "read_diff", args: { path: "a\tb.js" } },
      { name: "record_assessment", args: { summary: "Reshapes files.", findings: [onTabbed] } },
      { name: "read_diff", args: { path: "lib" } },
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
    expect(server.toolResults(9).at(-1)).toContain("read_diff")
    expect(server.toolResults(9).at(-1)).toMatch(/^lib$/mu)
    expect(server.toolResults(11).at(-1)).toContain("Recorded 1 findings")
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
    const claimed = {
      id: "F1",
      disposition: "withdrawn",
      basis: "host_claim",
      answerId: "host-1",
      reason: "The host said so.",
    }
    // Its own temporary directory, so every private Git directory the review makes is visible here.
    const temporary = mkdtempSync(path.join(tmpdir(), "reviewer-tmp-"))
    const server = await open(
      repo.root,
      [
        { name: "inspect_changes" },
        { name: "read_diff" },
        record(),
        finish("approve", [claimed]),
        finish("request_changes", [{ ...kept, basis: "host_claim" }]),
        finish("request_changes", [kept]),
      ],
      { TMPDIR: temporary },
    )
    await expect(server.review()).resolves.toMatchObject({ result: { verdict: "request_changes" } })
    expect(server.toolResults(4).at(-1)).toContain("F1: no question host-1 was asked")
    // A claim that cites no answer fails the tool's schema.
    expect(server.toolResults(5).at(-1)).toMatch(/do not match its schema[\s\S]*answerId/u)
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
    // The uncommitted work would come from the other checkout, so it is refused.
    const redirected = await open(repo.root, [{ name: "inspect_changes" }])
    await redirected.review().catch(() => undefined)
    expect(redirected.toolResults(1).at(-1)).toContain("outside the workspace")
    const first = await server.review({ commit: "HEAD" })
    expect(server.toolResults(2).at(-1)).toContain("+export const half")
    await expect(server.answer(first.continuation, [{ id: "host-1", answer: "Yes." }])).resolves.toMatchObject({
      result: { verdict: "request_changes" },
    })
    // A fresh worker reopens the review, and still reads this repository.
    expect(server.toolResults(5).at(-1)).toContain("+export const half")
  }, 60_000)

  it("reviews uncommitted work as git add -A would record it, without running or writing anything", async () => {
    const repo = repository(
      { "src/average.js": halved },
      { "old.txt": "gone\n", "keep.dat": "v1\n", "run.sh": "echo\n", "notes.txt": "a\n", "lib/util.js": "u\n" },
    )
    rmSync(path.join(repo.root, "old.txt"))
    // A directory replaced by a file: its old entries now sit under a path that is not a directory.
    rmSync(path.join(repo.root, "lib"), { recursive: true })
    repo.write("lib", "now a file\n")
    // The same bytes as a committed blob, so storing it could refresh that object's time in the real store.
    repo.write("copy.js", "gone\n")
    // Repository settings that change what is recorded: a mode change is ignored, and CRLF is stored as LF.
    repo.git("config", "core.fileMode", "false")
    chmodSync(path.join(repo.root, "run.sh"), 0o755)
    repo.git("config", "core.autocrlf", "input")
    repo.write("notes.txt", "a\r\nb\r\n")
    repo.write(".git/info/exclude", "secret.env\n")
    repo.write("secret.env", "TOKEN=1\n")
    // The user's own ignore file cannot un-ignore what the repository ignores. Set as a relative path, it is relative to
    // the work tree, wherever the reviewer runs.
    repo.git("config", "core.excludesFile", "ignores")
    repo.write("ignores", "!secret.env\nscratch.log\nignores\n")
    repo.write("scratch.log", "noise\n")
    // A filter driver would rewrite these, so the reviewer leaves them at their staged version. A driver with no command
    // rewrites nothing, so its file is reviewed as Git would store it.
    // A file named __proto__ is filtered like any other. A symlink is never filtered: Git stores its target text.
    repo.write(".gitattributes", "*.dat filter=probe\n*.opt filter=optional\n__proto__ filter=probe\n")
    repo.write("keep.dat", "v2\n")
    repo.write("new.dat", "lfs pointer?\n")
    repo.write("plain.opt", "kept as is\n")
    repo.write("__proto__", "odd name\n")
    symlinkSync("missing-target", path.join(repo.root, "link.dat"))
    const env = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "filter.optional.clean", GIT_CONFIG_VALUE_0: "" }
    // Everything git add -A records except the filtered files, which keep their staged version.
    const expected = realTree(repo.root, [":/", ":(exclude)keep.dat", ":(exclude)new.dat", ":(exclude)__proto__"], env)
    const ran = path.join(repo.root, "..", `${path.basename(repo.root)}-ran`)
    const program = path.join(repo.root, "..", `${path.basename(repo.root)}-program`)
    writeFileSync(program, `#!/bin/sh\necho "$0 $*" >> ${ran}\ncat\n`)
    chmodSync(program, 0o755)
    repo.git("config", "filter.optional.clean", program)
    for (const key of ["filter.probe.clean", "core.fsmonitor", "core.hooksPath", "diff.external", "core.pager"]) {
      repo.git("config", key, program)
    }
    age(repo.root)
    const before = filesUnder(repo.root)
    const server = await open(
      repo.root,
      [
        { name: "inspect_changes" },
        { name: "read_diff" },
        { name: "record_assessment", args: { summary: "Adds half and a copy.", findings: [] } },
        finish("approve", []),
      ],
      env,
    )
    const final = await server.review()
    // The final review names the filtered files even though the reviewer did not mention them.
    const unreviewed = (file: string) => ({ path: file, reason: expect.stringContaining("filter driver") })
    expect(final).toMatchObject({
      status: "completed",
      result: {
        verdict: "approve",
        reviewed: {
          target: { kind: "uncommitted" },
          changedSince: [],
          skipped: [unreviewed("__proto__"), unreviewed("keep.dat"), unreviewed("new.dat")],
        },
      },
    })
    const files = server.toolResults(1).at(-1) ?? ""
    // Ignored files stay out, and filtered files are listed apart rather than as changes.
    expect(files).toContain(
      "8 changed files:\nadded\t+3 -0\t.gitattributes\nrenamed\t+0 -0\told.txt -> copy.js\nadded\t+1 -0\tlib\ndeleted\t+0 -1\tlib/util.js\nadded\t+1 -0\tlink.dat\nmodified\t+1 -0\tnotes.txt\nadded\t+1 -0\tplain.opt\nmodified\t+1 -0\tsrc/average.js\n",
    )
    expect(files).not.toMatch(/secret\.env|scratch\.log|ignores/u)
    expect(files).toMatch(/Not reviewed[^\n]*\n__proto__\nkeep\.dat\nnew\.dat/u)
    expect(server.toolResults(2).at(-1)).toContain("+export const half")
    expect(final).toMatchObject({ result: { reviewed: { head: expected } } })
    expect(filesUnder(repo.root)).toStrictEqual(before)
    expect(existsSync(ran) ? readFileSync(ran, "utf8") : "").toBe("")
  }, 60_000)

  it("reviews the snapshot it took, reports later edits, and removes the snapshot when done", async () => {
    const repo = repository({ "src/average.js": halved })
    const temporary = mkdtempSync(path.join(tmpdir(), "reviewer-tmp-"))
    const question = { audience: "host", prompt: "Must average accept an empty list?", affects: ["F1"] }
    const server = await open(
      repo.root,
      [
        { name: "inspect_changes" },
        { name: "read_diff" },
        record({ questions: [question] }),
        { name: "ask_host" },
        { name: "read_file", args: { path: "src/average.js" } },
        finish("request_changes", [kept]),
      ],
      { TMPDIR: temporary },
    )
    const first = await server.review()
    expect(first).toMatchObject({ status: "needs_input" })
    const [root = ""] = readdirSync(temporary)
    const snapshots = () => readdirSync(path.join(temporary, root)).filter((name) => name.startsWith("snapshot-"))
    expect(snapshots()).toHaveLength(1)
    // The author keeps editing while the reviewer waits for answers.
    repo.write("src/average.js", "export const average = () => 0\n")
    repo.write("later.js", "x\n")
    const final = await server.answer(first.continuation, [{ id: "host-1", answer: "Yes." }])
    expect(server.toolResults(5).at(-1)).toContain("export const half")
    expect(final).toMatchObject({
      status: "completed",
      result: { verdict: "request_changes", reviewed: { changedSince: ["later.js", "src/average.js"] } },
    })
    expect(snapshots()).toStrictEqual([])
  }, 60_000)

  it("keeps what it reviewed readable and its history fixed while the author commits, stages and prunes", async () => {
    // The only edit is to a filtered file, which is still uncommitted work, not a reason to review HEAD.
    const repo = repository({}, { ".gitattributes": "doc filter=upper\n", doc: "before\n" })
    repo.git("config", "filter.upper.clean", "tr a-z A-Z")
    repo.write("doc", "edited\n")
    const filteredOnly = await open(repo.root, [{ name: "inspect_changes" }])
    await filteredOnly.review({}).catch(() => undefined)
    expect(filteredOnly.toolResults(1).at(-1)).toMatch(
      /Reviewing the uncommitted changes[\s\S]*Not reviewed[^\n]*\ndoc/u,
    )
    repo.write("doc", "before\n")
    repo.write("src/average.js", halved)
    repo.git("add", "src/average.js")
    const question = { audience: "host", prompt: "Must average accept an empty list?", affects: ["F1"] }
    const server = await open(repo.root, [
      { name: "inspect_changes" },
      { name: "read_diff" },
      record({ questions: [question] }),
      { name: "ask_host" },
      { name: "read_file", args: { path: "src/average.js" } },
      { name: "file_history", args: { path: "src/average.js" } },
      finish("request_changes", [kept]),
    ])
    const first = await server.review({ changes: "staged" })
    // The author replaces the staged version, commits, and prunes the object the review was reading.
    repo.write("src/average.js", "export const average = () => 1\n")
    repo.git("add", "src/average.js")
    repo.git("commit", "-qm", "after the interview")
    repo.git("gc", "--quiet", "--prune=now")
    await expect(server.answer(first.continuation, [{ id: "host-1", answer: "Yes." }])).resolves.toMatchObject({
      result: { reviewed: { changedSince: ["src/average.js"] } },
    })
    expect(server.toolResults(5).at(-1)).toContain("export const half")
    expect(server.toolResults(6).at(-1)).not.toContain("after the interview")
  }, 60_000)

  it("delivers the frozen review when later work cannot be staged", async () => {
    const repo = repository({ "src/average.js": halved })
    const question = { audience: "host", prompt: "Must average accept an empty list?", affects: ["F1"] }
    const server = await open(repo.root, [
      { name: "inspect_changes" },
      { name: "read_diff" },
      record({ questions: [question] }),
      { name: "ask_host" },
      finish("request_changes", [kept]),
    ])
    const first = await server.review()
    repo.git("config", "core.autocrlf", "true")
    repo.git("config", "core.safecrlf", "true")
    repo.write("mixed.txt", "a\nb\r\n")
    await expect(server.answer(first.continuation, [{ id: "host-1", answer: "Yes." }])).resolves.toMatchObject({
      result: { verdict: "request_changes", reviewed: { changedSince: null } },
    })
  }, 60_000)

  it("refuses work that the user's Git would refuse to stage", async () => {
    const repo = repository({})
    repo.git("config", "core.autocrlf", "true")
    // A setting written without "=" means true.
    repo.write(".git/config", `${readFileSync(path.join(repo.root, ".git/config"), "utf8")}[core]\n\tsafecrlf\n`)
    repo.write("mixed.txt", "a\nb\r\n")
    const server = await open(repo.root, [{ name: "inspect_changes" }])
    await server.review().catch(() => undefined)
    expect(server.toolResults(1).at(-1)).toContain("LF would be replaced by CRLF")
  }, 30_000)

  it("does not renormalize an unchanged file from the second before the index write", async () => {
    const repo = repository({}, { a: "a\r\n" })
    // Some Git builds compare only whole seconds. Cross that boundary before changing just ctime.
    repo.git("config", "core.trustctime", "false")
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 1010 - (Date.now() % 1000))
    })
    chmodSync(path.join(repo.root, "a"), 0o600)
    const second = Math.floor(statSync(path.join(repo.root, "a")).mtimeMs / 1000) + 1
    utimesSync(path.join(repo.root, ".git/index"), second, second)
    repo.write(".gitattributes", "a text\n")
    const server = await open(repo.root, [{ name: "inspect_changes" }])
    await server.review().catch(() => undefined)
    expect(server.toolResults(1).at(-1)).toContain("1 changed files:\nadded\t+1 -0\t.gitattributes")
  }, 30_000)

  it("keeps CRLF in an edited file that was committed with it, as text=auto does", async () => {
    const repo = repository({}, { "crlf.txt": "a\r\n" })
    repo.write(".gitattributes", "* text=auto\n")
    repo.write("crlf.txt", "a\r\nz\r\n")
    const server = await open(repo.root, [
      { name: "inspect_changes" },
      { name: "read_diff" },
      { name: "record_assessment", args: { summary: "Edits a CRLF file.", findings: [] } },
      finish("approve", []),
    ])
    await expect(server.review()).resolves.toMatchObject({
      result: { reviewed: { head: realTree(repo.root, [":/"]) } },
    })
  }, 30_000)

  it("reviews only staged changes when asked, and an unborn repository", async () => {
    const repo = repository({}, { "src/other.js": "export const x = 1\n" })
    repo.write("src/average.js", halved)
    repo.git("add", "src/average.js")
    repo.write("src/other.js", "export const x = 2\n")
    repo.write("untracked.js", "u\n")
    const staged = await open(repo.root, [
      { name: "inspect_changes" },
      { name: "read_diff" },
      { name: "record_assessment", args: { summary: "Adds half.", findings: [] } },
      finish("approve", []),
    ])
    await expect(staged.review({ changes: "staged" })).resolves.toMatchObject({
      result: { reviewed: { target: { kind: "staged" }, files: 1, head: realTree(repo.root) } },
    })
    expect(staged.toolResults(1).at(-1)).toMatch(/1 changed files:\nmodified\t\+1 -0\tsrc\/average\.js/u)
    const unborn = mkdtempSync(path.join(tmpdir(), "reviewer-unborn-"))
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: unborn, env: { PATH: process.env.PATH, HOME: unborn } })
    writeFileSync(path.join(unborn, "first.js"), "export const first = 1\n")
    const fresh = await open(unborn, [
      { name: "inspect_changes" },
      { name: "read_diff" },
      { name: "file_history", args: { path: "first.js" } },
      { name: "record_assessment", args: { summary: "First file.", findings: [] } },
      finish("approve", []),
    ])
    await expect(fresh.review()).resolves.toMatchObject({
      result: { reviewed: { target: { kind: "uncommitted" }, files: 1 } },
    })
    expect(fresh.toolResults(3).at(-1)).toContain("No history.")
  }, 60_000)

  it("refuses both targets at once and a sparse index", async () => {
    const repo = repository({ "src/average.js": halved })
    const both = await open(repo.root, [{ name: "inspect_changes" }])
    await both.review({ changes: "staged", commit: "HEAD" }).catch(() => undefined)
    expect(both.toolResults(1).at(-1)).toContain("Pass only one of changes, commit or base.")
    repo.git("sparse-checkout", "set", "--sparse-index", "src")
    const sparse = await open(repo.root, [{ name: "inspect_changes" }])
    await sparse.review().catch(() => undefined)
    expect(sparse.toolResults(1).at(-1)).toContain("sparse index")
    repo.git("sparse-checkout", "set", "--no-sparse-index", "src")
    const full = await open(repo.root, [{ name: "inspect_changes" }])
    await full.review().catch(() => undefined)
    expect(full.toolResults(1).at(-1)).toContain("sparse checkout")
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
