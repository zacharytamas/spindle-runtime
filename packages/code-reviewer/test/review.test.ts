import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { repository, reviewer, settings } from "#code-reviewer/test/fixture.ts"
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

const open = async (workspace: string, script: readonly Call[]) => {
  const server = await reviewer(workspace, script)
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
  it("publishes only the review target as its input", async () => {
    const repo = repository({})
    const server = await open(repo.root, [])
    const { result } = (await server.list()) as unknown as {
      result: { tools: { name: string; inputSchema: { properties: object } }[] }
    }
    const tool = result.tools.find((item) => item.name === "review_code")
    expect(Object.keys(tool?.inputSchema.properties ?? {}).toSorted()).toStrictEqual(["base", "commit", "target"])
    expect(result.tools.map((item) => item.name)).toContain("spindle_answer")
  }, 30_000)

  it("reviews the snapshot fixed at inspection even when the files change during the interview", async () => {
    const repo = repository({ "src/average.js": halved })
    const question = { audience: "host", prompt: "Must average accept an empty list?", affects: ["F1"] }
    const objects = repo.git("count-objects")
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
    // The author edits the file before answering.
    repo.write("src/average.js", "export const average = () => 0\n")
    const final = await server.answer(first.continuation, [{ id: "host-1", answer: "Yes." }])
    expect(server.toolResults(5).at(-1)).toContain("export const half")
    expect(final).toMatchObject({
      status: "completed",
      result: {
        status: "complete",
        verdict: "request_changes",
        findings: [{ id: "F1", origin: "independent", severity: "high" }],
        interview: [{ id: "host-1", audience: "host", answer: "Yes." }],
        reviewed: { target: { target: "worktree" }, files: 1, changedSinceReview: ["src/average.js"] },
      },
    })
    // The review wrote nothing to the project: no index change, no new objects, no stray files.
    expect(repo.git("status", "--porcelain")).toBe("M src/average.js")
    expect(repo.git("count-objects")).toBe(objects)
  }, 60_000)

  it("runs no project hook or filter and writes nothing to a repository with a split index", async () => {
    // A driver name with "=" in it cannot be switched off through `git -c`, which splits at the first "=".
    const repo = repository(
      { "src/average.js": halved, "notes.dat": "new\n" },
      { ".gitattributes": "*.dat filter=probe=x\n" },
    )
    const ran = path.join(repo.root, "..", `${path.basename(repo.root)}-ran`)
    repo.git("config", "core.splitIndex", "true")
    repo.git("add", "src/average.js", "notes.dat")
    repo.git("update-index", "--split-index")
    // A staged file whose stat no longer matches the index makes plain `git status` re-hash it through the filter.
    repo.write("notes.dat", "new\n")
    repo.git("config", "filter.probe=x.clean", `sh -c 'echo filter >> ${ran}; cat'`)
    // A signed commit in history makes `git log` run gpg.program when log.showSignature is on. As a root commit it adds
    // every file, so the file's history lists it.
    const gpg = path.join(repo.root, "..", `${path.basename(repo.root)}-gpg`)
    writeFileSync(gpg, `#!/bin/sh\necho gpg >> ${ran}\nexit 1\n`)
    chmodSync(gpg, 0o755)
    repo.git("config", "gpg.program", gpg)
    repo.git("config", "log.showSignature", "true")
    const signed = [
      `tree ${repo.git("rev-parse", "HEAD^{tree}")}`,
      "author T <t@example.com> 1700000000 +0000",
      "committer T <t@example.com> 1700000000 +0000",
      "gpgsig -----BEGIN PGP SIGNATURE-----",
      " ",
      " iQEz",
      " -----END PGP SIGNATURE-----",
      "",
      "signed",
      "",
    ].join("\n")
    const object = path.join(repo.root, "..", `${path.basename(repo.root)}-commit`)
    writeFileSync(object, signed)
    repo.git("update-ref", "refs/heads/main", repo.git("hash-object", "-t", "commit", "-w", object))
    mkdirSync(path.join(repo.root, ".git", "hooks"), { recursive: true })
    const hook = path.join(repo.root, ".git", "hooks", "post-index-change")
    writeFileSync(hook, `#!/bin/sh\necho hook >> ${ran}\n`)
    chmodSync(hook, 0o755)
    // Age every file, so a read that only refreshes a modification time shows up.
    const old = new Date("2020-01-01T00:00:00Z")
    for (const file of filesUnder(path.join(repo.root, ".git"))) {
      utimesSync(path.join(repo.root, ".git", file.split(" ")[0] ?? ""), old, old)
    }
    const before = filesUnder(path.join(repo.root, ".git"))
    const server = await open(repo.root, [
      { name: "inspect_changes" },
      { name: "read_diff" },
      { name: "file_history", args: { path: "src/average.js" } },
      { name: "record_assessment", args: { summary: "Adds half.", findings: [] } },
      finish("approve", []),
    ])
    // The filtered file is reported as not reviewable instead of being compared byte for byte.
    await expect(server.review({ target: "branch", base: "main" })).resolves.toMatchObject({
      status: "completed",
      result: { verdict: "approve", reviewed: { files: 1, notReviewed: ["notes.dat"] } },
    })
    expect(server.toolResults(1).at(-1)).toContain("Not reviewable here: notes.dat")
    expect(server.toolResults(3).at(-1)).toContain("signed")
    expect(filesUnder(path.join(repo.root, ".git"))).toStrictEqual(before)
    expect(existsSync(ran) ? readFileSync(ran, "utf8") : "").toBe("")
  }, 60_000)

  it("keeps not-reviewable files out of reads, searches, diffs and findings, but reviews a filtered file's deletion", async () => {
    // entry.dat was a filtered file and is now a directory holding another, so its deletion diff must not show the new one.
    const repo = repository(
      { "café.dat": "secret new\n", "notes.dat:public": "secret but reviewable\n" },
      { ".gitattributes": "*.dat filter=probe\n", "entry.dat": "secret old\n", "café.dat": "old\n" },
    )
    repo.git("config", "filter.probe.clean", "cat")
    rmSync(path.join(repo.root, "entry.dat"))
    repo.write("entry.dat/new.dat", "secret inside\n")
    const onCafe = { ...emptyList, location: { path: "./café.dat", start: 1, end: 1 } }
    const server = await open(repo.root, [
      { name: "inspect_changes" },
      { name: "read_diff", args: { path: "entry.dat" } },
      { name: "read_file", args: { path: "./café.dat" } },
      { name: "search_code", args: { pattern: "secret" } },
      { name: "read_diff", args: { path: "notes.dat:public" } },
      { name: "record_assessment", args: { summary: "Moves entry.", findings: [onCafe] } },
      { name: "record_assessment", args: { summary: "Moves entry.", findings: [] } },
      finish("approve", []),
    ])
    await expect(server.review()).resolves.toMatchObject({
      result: { reviewed: { files: 2, notReviewed: ["café.dat", "entry.dat/new.dat"] } },
    })
    expect(server.toolResults(2).at(-1)).toContain("-secret old")
    expect(server.toolResults(2).at(-1)).not.toContain("secret inside")
    expect(server.toolResults(3).at(-1)).toContain("is not reviewable here")
    expect(server.toolResults(4).at(-1)).toBe("notes.dat:public:1:secret but reviewable")
    expect(server.toolResults(6).at(-1)).toContain("is not reviewable here")
  }, 60_000)

  it("snapshots a SHA-256 repository with a split index", async () => {
    // Read as SHA-1, whether a split index misparses depends on its bytes. Forty staged edits always fail.
    const files = Array.from({ length: 40 }, (_, index) => `src/f${index}.js`)
    const repo = repository({}, Object.fromEntries(files.map((file) => [file, "old\n"])), "sha256")
    repo.git("config", "core.splitIndex", "true")
    repo.git("config", "splitIndex.maxPercentChange", "100")
    repo.git("update-index", "--split-index")
    for (const file of files) {
      repo.write(file, "new\n")
    }
    repo.git("add", "src")
    const server = await open(repo.root, [
      { name: "inspect_changes" },
      { name: "read_diff" },
      { name: "record_assessment", args: { summary: "Adds half.", findings: [] } },
      finish("approve", []),
    ])
    await expect(server.review({ target: "staged" })).resolves.toMatchObject({
      status: "completed",
      result: { reviewed: { files: 40 } },
    })
  }, 60_000)

  it("refuses to approve over a blocking finding or to change one without revising it", async () => {
    const repo = repository({ "src/average.js": halved })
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
    const repo = repository({ "src/average.js": halved, "src/other.js": "export const x = 1\n" })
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
    const repo = repository({ "src/average.js": halved })
    const server = await open(repo.root, [{ name: "inspect_changes" }, { name: "ask_host" }])
    await expect(server.review()).resolves.toMatchObject({ status: "completed", result: { status: "incomplete" } })
  }, 30_000)

  it("rejects invented locations, and questions when the repository turns the interview off", async () => {
    const repo = repository({ "src/average.js": halved })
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

  it("withdraws a finding on an operator answer and keeps its basis for a commit target", async () => {
    const repo = repository({ "src/average.js": halved })
    repo.git("commit", "-qam", "add half")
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
    const first = await server.review({ target: "commit", commit: ":/add half" })
    expect(first).toMatchObject({
      questions: [{ id: "operator-1", prompt: expect.stringContaining("For the human operator") }],
    })
    const final = await server.answer(first.continuation, [{ id: "operator-1", answer: "Operator: never." }])
    expect(final).toMatchObject({
      result: {
        verdict: "approve",
        findings: [],
        resolved: [{ id: "F1", disposition: "withdrawn", basis: "operator_claim" }],
        reviewed: { target: { target: "commit", commit: ":/add half" }, head: sha },
      },
    })
    expect(final.result).not.toHaveProperty("reviewed.changedSinceReview")
  }, 60_000)

  it("reviews a file that became a directory and a directory that became a file", async () => {
    const repo = repository({}, { "lib/util.js": "export const u = 1\n", config: "x\n" })
    rmSync(path.join(repo.root, "lib"), { recursive: true })
    repo.write("lib", "export const u = 2\n")
    rmSync(path.join(repo.root, "config"))
    repo.write("config/index.js", "export default {}\n")
    const server = await open(repo.root, [
      { name: "inspect_changes" },
      { name: "read_diff" },
      { name: "record_assessment", args: { summary: "Moves files.", findings: [] } },
      finish("approve", []),
    ])
    await expect(server.review()).resolves.toMatchObject({ status: "completed", result: { reviewed: { files: 4 } } })
    expect(server.toolResults(1).at(-1)).toMatch(
      /added\t\+1 -0\tconfig\/index\.js[\s\S]*deleted\t\+0 -1\tlib\/util\.js/u,
    )
  }, 60_000)

  it("does not report files outside a sparse checkout as deleted", async () => {
    const repo = repository({}, { "docs/guide.md": "hi\n" })
    repo.git("sparse-checkout", "set", "--no-cone", "/src/")
    repo.write("src/average.js", halved)
    const server = await open(repo.root, [
      { name: "inspect_changes" },
      { name: "read_diff", args: { path: "src" } },
      { name: "read_diff" },
      { name: "record_assessment", args: { summary: "Adds half.", findings: [] } },
      finish("approve", []),
    ])
    await expect(server.review()).resolves.toMatchObject({ result: { reviewed: { files: 1 } } })
    expect(server.toolResults(1).at(-1)).toMatch(/1 changed files:\nmodified\t\+1 -0\tsrc\/average\.js\n/u)
    expect(server.toolResults(2).at(-1)).toContain("src is not a changed file")
  }, 60_000)

  it("leaves nested split-index submodules untouched while reporting their edits as not reviewable", async () => {
    const inner = repository({}, { "f.txt": "one\n" })
    const sub = repository({})
    sub.git("-c", "protocol.file.allow=always", "submodule", "add", "-q", inner.root, "inner")
    sub.git("commit", "-qm", "add inner")
    const repo = repository({})
    repo.git("-c", "protocol.file.allow=always", "submodule", "add", "-q", sub.root, "sub")
    repo.git("commit", "-qm", "add sub")
    repo.git("-c", "protocol.file.allow=always", "submodule", "update", "-q", "--init", "--recursive")
    // The edit sits two levels down, so only a recursive check sees it, and a plain status would read its index.
    const nested = path.join(repo.root, "sub", "inner")
    const git = (...args: string[]) => execFileSync("git", ["-C", nested, ...args], { encoding: "utf8" })
    git("config", "core.splitIndex", "true")
    git("update-index", "--split-index")
    writeFileSync(path.join(nested, "f.txt"), "two\n")
    const old = new Date("2020-01-01T00:00:00Z")
    const modules = path.join(repo.root, ".git", "modules")
    for (const file of filesUnder(modules)) {
      utimesSync(path.join(modules, file.split(" ")[0] ?? ""), old, old)
    }
    const before = filesUnder(modules)
    const server = await open(repo.root, [
      { name: "inspect_changes" },
      { name: "record_assessment", args: { summary: "Nothing in the superproject.", findings: [] } },
      finish("inconclusive", []),
    ])
    await expect(server.review()).resolves.toMatchObject({ result: { reviewed: { notReviewed: ["sub"] } } })
    expect(filesUnder(modules)).toStrictEqual(before)
  }, 60_000)

  it("reports a submodule whose nested submodule moved to a staged commit", async () => {
    const leaf = repository({}, { "f.txt": "one\n" })
    const mid = repository({})
    mid.git("-c", "protocol.file.allow=always", "submodule", "add", "-q", leaf.root, "leaf")
    mid.git("commit", "-qm", "add leaf")
    const repo = repository({})
    repo.git("-c", "protocol.file.allow=always", "submodule", "add", "-q", mid.root, "mid")
    repo.git("commit", "-qm", "add mid")
    repo.git("-c", "protocol.file.allow=always", "submodule", "update", "-q", "--init", "--recursive")
    // The leaf moves and mid stages it without committing, so only mid's index and HEAD disagree.
    const nested = path.join(repo.root, "mid")
    const git = (dir: string, ...args: string[]) =>
      execFileSync("git", ["-C", dir, "-c", "user.email=t@example.com", "-c", "user.name=T", ...args])
    git(path.join(nested, "leaf"), "commit", "-q", "--allow-empty", "-m", "advance")
    git(nested, "add", "leaf")
    const server = await open(repo.root, [
      { name: "inspect_changes" },
      { name: "record_assessment", args: { summary: "Nothing in the superproject.", findings: [] } },
      finish("inconclusive", []),
    ])
    await expect(server.review()).resolves.toMatchObject({ result: { reviewed: { notReviewed: ["mid"] } } })
  }, 60_000)

  it("reviews a submodule's committed move without running its diff settings, and reports an unstaged move", async () => {
    const sub = repository({}, { "f.txt": "one\n" })
    const repo = repository({})
    repo.git("-c", "protocol.file.allow=always", "submodule", "add", "-q", sub.root, "sub")
    repo.git("commit", "-qm", "add sub")
    const nested = path.join(repo.root, "sub")
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", nested, "-c", "user.email=t@example.com", "-c", "user.name=T", ...args])
    git("commit", "-q", "--allow-empty", "-m", "advance")
    repo.git("add", "sub")
    repo.git("commit", "-qm", "move sub")
    // diff.submodule=diff would run a diff inside the submodule under its own external diff setting.
    const ran = path.join(repo.root, "..", `${path.basename(repo.root)}-ran`)
    const program = path.join(repo.root, "..", `${path.basename(repo.root)}-diff`)
    writeFileSync(program, `#!/bin/sh\necho diff >> ${ran}\n`)
    chmodSync(program, 0o755)
    repo.git("config", "diff.submodule", "diff")
    git("config", "diff.external", program)
    // An ignore setting would hide the commit change, and looking it up reads the real index.
    repo.git("config", "diff.ignoreSubmodules", "all")
    git("commit", "-q", "--allow-empty", "-m", "unstaged move")
    const server = await open(repo.root, [
      { name: "inspect_changes" },
      { name: "read_diff", args: { path: "sub" } },
      { name: "record_assessment", args: { summary: "Moves sub.", findings: [] } },
      finish("approve", []),
    ])
    const sha = repo.git("rev-parse", "HEAD")
    await expect(server.review({ target: "commit", commit: sha })).resolves.toMatchObject({
      result: { reviewed: { files: 1 } },
    })
    expect(server.toolResults(2).at(-1)).toContain("Subproject commit")
    expect(existsSync(ran) ? readFileSync(ran, "utf8") : "").toBe("")
    // The checkout moved past the recorded commit without staging it: the snapshot records the move, and the
    // submodule's own state is still not reviewable.
    const worktree = await open(repo.root, [
      { name: "inspect_changes" },
      { name: "read_diff" },
      { name: "record_assessment", args: { summary: "Moves sub.", findings: [] } },
      finish("inconclusive", []),
    ])
    await expect(worktree.review()).resolves.toMatchObject({ result: { reviewed: { notReviewed: ["sub"] } } })
    // A staged review is the index, so the clean checkout's other commit hides nothing from it.
    const staged = await open(repo.root, [
      { name: "inspect_changes" },
      { name: "record_assessment", args: { summary: "Nothing staged.", findings: [] } },
      finish("approve", []),
    ])
    const result = await staged.review({ target: "staged" })
    expect(result).toMatchObject({ status: "completed", result: { reviewed: { files: 0 } } })
    expect(result).not.toHaveProperty("result.reviewed.notReviewed")
  }, 60_000)

  it("reports a submodule whose nested checkout has a broken .git instead of looping", async () => {
    const leaf = repository({}, { "f.txt": "one\n" })
    const mid = repository({})
    mid.git("-c", "protocol.file.allow=always", "submodule", "add", "-q", leaf.root, "n")
    mid.git("commit", "-qm", "add n")
    const repo = repository({})
    repo.git("-c", "protocol.file.allow=always", "submodule", "add", "-q", mid.root, "S")
    repo.git("commit", "-qm", "add S")
    repo.git("-c", "protocol.file.allow=always", "submodule", "update", "-q", "--init", "--recursive")
    // Git then finds S as the repository for S/n, whose walk would reach S/n again.
    rmSync(path.join(repo.root, "S", "n"), { recursive: true })
    mkdirSync(path.join(repo.root, "S", "n", ".git"), { recursive: true })
    const server = await open(repo.root, [
      { name: "inspect_changes" },
      { name: "record_assessment", args: { summary: "Nothing in the superproject.", findings: [] } },
      finish("inconclusive", []),
    ])
    await expect(server.review()).resolves.toMatchObject({ result: { reviewed: { notReviewed: ["S"] } } })
  }, 60_000)

  it("reviews the working bytes despite replace refs, hidden edits and a directory swapped for a link", async () => {
    const repo = repository({}, { "src/b.js": "b\n", "src/c.js": "c\n", "vendor/a.js": "a\n", "other/a.js": "o\n" })
    // Edits Git is told to ignore, and a replace ref that would show other bytes than the ones on disk.
    repo.git("update-index", "--assume-unchanged", "src/b.js")
    repo.write("src/b.js", "edited\n")
    repo.git("update-index", "--skip-worktree", "src/c.js")
    repo.write("src/c.js", "edited\n")
    repo.write("src/average.js", halved)
    const shown = repo.git("hash-object", "-w", "--stdin")
    repo.git("replace", repo.git("hash-object", "-w", path.join(repo.root, "src/average.js")), shown)
    rmSync(path.join(repo.root, "vendor"), { recursive: true })
    execFileSync("ln", ["-s", "other", path.join(repo.root, "vendor")])
    // Age the object store, so refreshing an object that already exists shows up.
    const objects = path.join(repo.root, ".git", "objects")
    const old = new Date("2020-01-01T00:00:00Z")
    for (const file of filesUnder(objects)) {
      utimesSync(path.join(objects, file.split(" ")[0] ?? ""), old, old)
    }
    repo.write("copy.js", "a\n")
    const before = filesUnder(objects)
    const server = await open(repo.root, [
      { name: "inspect_changes" },
      { name: "read_diff" },
      { name: "read_file", args: { path: "src/average.js" } },
      { name: "record_assessment", args: { summary: "Several edits.", findings: [] } },
      finish("approve", []),
    ])
    await expect(server.review()).resolves.toMatchObject({ result: { reviewed: { files: 5 } } })
    // copy.js holds the bytes vendor/a.js had, so Git reports a rename.
    expect(server.toolResults(1).at(-1)).toMatch(
      /renamed\t\+0 -0\tvendor\/a\.js -> copy\.js\nmodified\t\+1 -0\tsrc\/average\.js\nmodified\t\+1 -1\tsrc\/b\.js\nmodified\t\+1 -1\tsrc\/c\.js\nadded\t\+1 -0\tvendor\n/u,
    )
    expect(server.toolResults(3).at(-1)).toContain("export const half")
    expect(filesUnder(objects)).toStrictEqual(before)
  }, 60_000)

  it("keeps CRLF as Git would, records an untracked repository, and shows both sides of a file that became a directory", async () => {
    // Committed with CRLF before the attribute existed, so Git keeps CRLF on the next add.
    const repo = repository({}, { "crlf.txt": "a\r\nb\r\n", "hidden.txt": "a\r\n", shape: "old\n" })
    repo.write(".gitattributes", "*.txt text=auto\n")
    repo.git("add", ".gitattributes")
    repo.git("commit", "-qm", "attributes")
    // git add -A records an untracked directory holding its own repository as a gitlink.
    repository({}).git("clone", "-q", repository({}).root, path.join(repo.root, "nested"))
    repo.write("crlf.txt", "a\r\nb\r\nc\r\n")
    // A hidden edit needs its indexed blob for the same line-ending decision.
    repo.git("update-index", "--assume-unchanged", "hidden.txt")
    repo.write("hidden.txt", "a\r\nb\r\n")
    rmSync(path.join(repo.root, "shape"))
    repo.write("shape/child", "new\n")
    // What `git add -A` would store, computed on a copy of the index so the repository stays as it is.
    const index = path.join(repo.root, "..", `${path.basename(repo.root)}-index`)
    copyFileSync(path.join(repo.root, ".git", "index"), index)
    const real = execFileSync(
      "sh",
      ["-c", "git update-index --no-assume-unchanged hidden.txt && git add -A && git write-tree"],
      {
        cwd: repo.root,
        encoding: "utf8",
        env: { ...process.env, GIT_INDEX_FILE: index },
      },
    ).trim()
    const server = await open(repo.root, [
      { name: "inspect_changes" },
      { name: "read_diff" },
      { name: "record_assessment", args: { summary: "Reshapes files.", findings: [] } },
      finish("approve", []),
    ])
    await expect(server.review()).resolves.toMatchObject({ result: { reviewed: { head: real } } })
    expect(server.toolResults(2).at(-1)).toMatch(
      /\+\+\+ \/dev\/null\n@@ -1 \+0,0 @@\n-old[\s\S]*\+\+\+ b\/shape\/child/u,
    )
  }, 60_000)

  it("diffs a deleted file whose directory became a filtered file, and refuses a directory as a file", async () => {
    const repo = repository(
      { "a\tb.js": "tabbed\n" },
      { ".gitattributes": "config filter=probe\n", "config/value": "v\n" },
    )
    repo.git("config", "filter.probe.clean", "cat")
    rmSync(path.join(repo.root, "config"), { recursive: true })
    repo.write("config", "replaced\n")
    const onTabbed = { ...emptyList, location: { path: "a\tb.js", start: 1, end: 1 } }
    const server = await open(repo.root, [
      { name: "inspect_changes" },
      { name: "read_diff", args: { path: "config/value" } },
      { name: "read_file", args: { path: "src/" } },
      { name: "read_file", args: { path: "." } },
      { name: "read_file", args: { path: "a\tb.js" } },
      { name: "record_assessment", args: { summary: "Moves config.", findings: [onTabbed] } },
      finish("request_changes", [kept]),
    ])
    await expect(server.review()).resolves.toMatchObject({
      result: { reviewed: { files: 2, notReviewed: ["config"] }, findings: [{ location: { path: "a\tb.js" } }] },
    })
    expect(server.toolResults(2).at(-1)).toContain("-v")
    expect(server.toolResults(3).at(-1)).toContain("src/ is not a file")
    expect(server.toolResults(4).at(-1)).toContain(". is not a file")
    // A tab is part of the name, not a separator.
    expect(server.toolResults(5).at(-1)).toContain("1\ttabbed")
  }, 60_000)
})
