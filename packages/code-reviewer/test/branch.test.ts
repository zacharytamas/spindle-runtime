import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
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
import { repository, reviewer } from "#code-reviewer/test/fixture.ts"
import type { Call } from "#code-reviewer/test/fixture.ts"

const record = (extra: Record<string, unknown> = {}): Call => ({
  name: "record_assessment",
  args: { summary: "Reviewed.", findings: [], ...extra },
})

const finish = (verdict: string, resolutions: unknown[] = []): Call => ({
  name: "finish_review",
  args: { verdict, summary: "Reviewed.", resolutions },
})

const finding = {
  severity: "high",
  category: "defect",
  title: "average of an empty list is NaN",
  location: { path: "src/average.js", start: 1, end: 1 },
  claim: "average([]) divides 0 by 0 and returns NaN",
  evidence: "reduce starts at 0 and xs.length is 0",
}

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
      const entry = lstatSync(full)
      if (entry.isDirectory()) {
        walk(full)
      } else if (entry.isFile()) {
        const hash = createHash("sha256").update(readFileSync(full)).digest("hex")
        files.push(`${path.relative(root, full)} ${hash} ${statSync(full).mtimeMs}`)
      }
    }
  }
  walk(root)
  return files.toSorted()
}

// The tree real Git would record for a copy of the repository, so the copy's own index and objects absorb the writes.
const realTree = (root: string, add?: readonly string[]) => {
  const copy = path.join(mkdtempSync(path.join(tmpdir(), "reviewer-copy-")), "repo")
  cpSync(root, copy, { recursive: true, verbatimSymlinks: true })
  const run = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: copy,
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: copy, GIT_CONFIG_NOSYSTEM: "1" },
    }).trim()
  if (add !== undefined) {
    run("add", "-A", "--", ...add)
  }
  return run("write-tree")
}

// Ages every file under a directory, so a later write or refreshed time shows up in filesUnder.
const age = (root: string) => {
  const old = new Date("2020-01-01T00:00:00Z")
  for (const file of filesUnder(root)) {
    utimesSync(path.join(root, file.split(" ")[0] ?? ""), old, old)
  }
}

describe("code reviewer branch reviews over Spindle MCP", () => {
  it("reviews a diverged branch against its merge base, including staged, unstaged and untracked work", async () => {
    const repo = repository({}, { ".gitignore": "ignored.log\n" })
    const branchPoint = repo.git("rev-parse", "HEAD")
    repo.write("main-only.js", "export const mainOnly = 1\n")
    repo.git("add", "-A")
    repo.git("commit", "-qm", "main only")
    repo.git("checkout", "-q", "-b", "feature", branchPoint)
    repo.write("feature.js", "export const feature = 1\n")
    repo.git("add", "-A")
    repo.git("commit", "-qm", "feature work")
    repo.write("staged.js", "export const staged = 1\n")
    repo.git("add", "staged.js")
    const original = "export const average = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length\n"
    repo.write("src/average.js", `${original}export const half = (n) => n / 2\n`)
    repo.write("untracked.txt", "untracked\n")
    repo.write("ignored.log", "ignored\n")
    const mergeBase = repo.git("merge-base", "main", "HEAD")
    expect(mergeBase).toBe(branchPoint)
    const head = realTree(repo.root, [":/"])
    const server = await open(repo.root, [
      { name: "inspect_changes" },
      { name: "read_diff" },
      record(),
      finish("approve"),
    ])
    const final = await server.review({ base: "main" })
    const listing = server.toolResults(1).at(-1) ?? ""
    expect(listing.split("\n")[0]).toBe(
      `Reviewing the uncommitted work and the commits since main, against merge base ${mergeBase.slice(0, 12)}, snapshot as tree ${head.slice(0, 12)}.`,
    )
    expect(listing).toContain(
      "4 changed files:\nadded\t+1 -0\tfeature.js\nmodified\t+1 -0\tsrc/average.js\nadded\t+1 -0\tstaged.js\nadded\t+1 -0\tuntracked.txt\n",
    )
    expect(listing).not.toMatch(/main-only\.js|ignored\.log/u)
    expect(final).toMatchObject({
      status: "completed",
      result: {
        verdict: "approve",
        reviewed: {
          target: { kind: "branch", base: "main", mergeBase },
          base: mergeBase,
          head,
          files: 4,
          changedSince: [],
        },
      },
    })
  }, 60_000)

  it("always reviews a clean branch snapshot and keeps the commit fallback for an omitted target", async () => {
    const repo = repository({})
    const branchPoint = repo.git("rev-parse", "HEAD")
    repo.git("checkout", "-q", "-b", "feature")
    repo.write("feature.js", "export const feature = 1\n")
    repo.git("add", "-A")
    repo.git("commit", "-qm", "feature work")
    const feature = repo.git("rev-parse", "HEAD")
    const head = realTree(repo.root, [":/"])
    const branch = await open(repo.root, [
      { name: "inspect_changes" },
      { name: "read_diff" },
      record(),
      finish("approve"),
    ])
    const reviewedBranch = await branch.review({ base: "main" })
    expect(branch.toolResults(1).at(-1)).toContain("1 changed files:\nadded\t+1 -0\tfeature.js")
    expect(reviewedBranch).toMatchObject({
      status: "completed",
      result: {
        reviewed: {
          target: { kind: "branch", base: "main", mergeBase: branchPoint },
          base: branchPoint,
          head,
          files: 1,
          changedSince: [],
        },
      },
    })
    const empty = await open(repo.root, [{ name: "inspect_changes" }, record(), finish("approve")])
    const noChanges = await empty.review({ base: "HEAD" })
    expect(empty.toolResults(1).at(-1)).toContain("No changes.")
    expect(noChanges).toMatchObject({
      status: "completed",
      result: {
        reviewed: {
          target: { kind: "branch", base: "HEAD", mergeBase: feature },
          base: feature,
          head,
          files: 0,
          changedSince: [],
        },
      },
    })
    const fallback = await open(repo.root, [
      { name: "inspect_changes" },
      { name: "read_diff" },
      record(),
      finish("approve"),
    ])
    const committed = await fallback.review({})
    expect(fallback.toolResults(1).at(-1)).toContain("Reviewing commit")
    expect(committed).toMatchObject({
      status: "completed",
      result: { reviewed: { target: { kind: "commit", commit: "HEAD" }, base: branchPoint, head: feature, files: 1 } },
    })
  }, 60_000)

  it("keeps its merge base, snapshot and history fixed while main, HEAD and the work tree move", async () => {
    const repo = repository({})
    repo.git("checkout", "-q", "-b", "feature")
    repo.write("src/average.js", 'export const average = () => "snapshot"\n')
    repo.git("commit", "-qam", "feature work")
    const mergeBase = repo.git("merge-base", "main", "HEAD")
    const snapshotTree = repo.git("rev-parse", "HEAD^{tree}")
    const question = { audience: "host", prompt: "Must average accept an empty list?", affects: ["F1"] }
    const server = await open(repo.root, [
      { name: "inspect_changes" },
      { name: "read_diff" },
      record({ findings: [finding], questions: [question] }),
      { name: "ask_host" },
      { name: "read_file", args: { path: "src/average.js" } },
      { name: "file_history", args: { path: "src/average.js" } },
      finish("request_changes", [kept]),
    ])
    const first = await server.review({ base: "main" })
    expect(first).toMatchObject({ status: "needs_input" })
    // Main advances past the feature commit, HEAD moves, and the reviewed file and work tree change.
    repo.git("checkout", "-q", "main")
    repo.git("merge", "-q", "--ff-only", "feature")
    repo.write("main-later.js", "export const mainLater = 1\n")
    repo.git("add", "-A")
    repo.git("commit", "-qm", "main moved")
    repo.git("checkout", "-q", "feature")
    repo.write("src/average.js", 'export const average = () => "committed later"\n')
    repo.git("commit", "-qam", "after the interview")
    repo.write("src/average.js", 'export const average = () => "edited in work tree"\n')
    repo.write("later.js", "later\n")
    const final = await server.answer(first.continuation, [{ id: "host-1", answer: "Yes." }])
    expect(server.toolResults(5).at(-1)).toContain('export const average = () => "snapshot"')
    expect(server.toolResults(6).at(-1)).toContain("feature work")
    expect(server.toolResults(6).at(-1)).not.toContain("after the interview")
    expect(final).toMatchObject({
      status: "completed",
      result: {
        verdict: "request_changes",
        reviewed: {
          target: { kind: "branch", base: "main", mergeBase },
          base: mergeBase,
          head: snapshotTree,
          files: 1,
          changedSince: ["later.js", "src/average.js"],
        },
      },
    })
  }, 60_000)

  it("refuses an unknown base, an index spec, unrelated history, an unborn HEAD, and two targets at once", async () => {
    const repo = repository({})
    const unknown = await open(repo.root, [{ name: "inspect_changes" }])
    await unknown.review({ base: "no-such-branch" }).catch(() => undefined)
    expect(unknown.toolResults(1).at(-1)).toContain('Cannot resolve "no-such-branch" to a commit')
    const indexed = await open(repo.root, [{ name: "inspect_changes" }])
    await indexed.review({ base: ":src/average.js" }).catch(() => undefined)
    expect(indexed.toolResults(1).at(-1)).toContain("Cannot resolve")
    repo.git("checkout", "-q", "--orphan", "other")
    repo.git("rm", "-q", "-f", "src/average.js")
    repo.write("orphan.js", "export const orphan = 1\n")
    repo.git("add", "-A")
    repo.git("commit", "-qm", "orphan work")
    const orphan = repo.git("rev-parse", "HEAD")
    repo.git("checkout", "-q", "-f", "main")
    const unrelated = await open(repo.root, [{ name: "inspect_changes" }])
    await unrelated.review({ base: orphan }).catch(() => undefined)
    expect(unrelated.toolResults(1).at(-1)).toContain("shares no history with HEAD")
    // A shallow clone holds neither side's history back to the fork, so no merge base can be trusted.
    repo.git("commit", "-q", "--allow-empty", "-m", "main later")
    repo.git("branch", "-q", "side", "HEAD~1")
    repo.git("checkout", "-q", "side")
    repo.git("commit", "-q", "--allow-empty", "-m", "side")
    repo.git("checkout", "-q", "main")
    const shallow = path.join(mkdtempSync(path.join(tmpdir(), "reviewer-shallow-")), "clone")
    repo.git("clone", "-q", "--depth=1", "--no-single-branch", `file://${repo.root}`, shallow)
    const clipped = await open(shallow, [{ name: "inspect_changes" }])
    await clipped.review({ base: "origin/side" }).catch(() => undefined)
    expect(clipped.toolResults(1).at(-1)).toContain("A shallow clone may lack the history")
    const unborn = mkdtempSync(path.join(tmpdir(), "reviewer-unborn-branch-"))
    execFileSync("git", ["init", "-q", "-b", "main"], {
      cwd: unborn,
      env: { PATH: process.env.PATH, HOME: unborn },
    })
    writeFileSync(path.join(unborn, "first.js"), "export const first = 1\n")
    const fresh = await open(unborn, [{ name: "inspect_changes" }])
    await fresh.review({ base: "main" }).catch(() => undefined)
    expect(fresh.toolResults(1).at(-1)).toContain("HEAD has no commit yet")
    for (const input of [
      { base: "main", changes: "staged" },
      { base: "main", commit: "HEAD" },
    ]) {
      const both = await open(repo.root, [{ name: "inspect_changes" }])
      await both.review(input).catch(() => undefined)
      expect(both.toolResults(1).at(-1)).toContain("Pass only one of changes, commit or base.")
    }
  }, 60_000)

  it("reviews a dirty diverged branch without changing .git or running configured programs", async () => {
    const repo = repository({}, { ".gitignore": "ignored.log\n" })
    const branchPoint = repo.git("rev-parse", "HEAD")
    repo.write("main-only.js", "export const mainOnly = 1\n")
    repo.git("add", "-A")
    repo.git("commit", "-qm", "main only")
    repo.git("checkout", "-q", "-b", "feature", branchPoint)
    repo.write("feature.js", "export const feature = 1\n")
    repo.git("add", "-A")
    repo.git("commit", "-qm", "feature work")
    repo.write("src/average.js", "export const average = () => 1\n")
    repo.write("staged.js", "export const staged = 1\n")
    repo.git("add", "staged.js")
    repo.write("untracked.txt", "untracked\n")
    repo.write("ignored.log", "ignored\n")
    const name = path.basename(repo.root)
    const ran = path.join(repo.root, "..", `${name}-ran`)
    const program = path.join(repo.root, "..", `${name}-program`)
    writeFileSync(program, `#!/bin/sh\necho "$0 $*" >> ${ran}\ncat\n`)
    chmodSync(program, 0o755)
    for (const key of ["core.hooksPath", "core.fsmonitor", "diff.external", "core.pager"]) {
      repo.git("config", key, program)
    }
    const gitDir = path.join(repo.root, ".git")
    age(gitDir)
    const before = filesUnder(gitDir)
    const server = await open(repo.root, [
      { name: "inspect_changes" },
      { name: "read_diff" },
      { name: "read_file", args: { path: "src/average.js" } },
      { name: "file_history", args: { path: "src/average.js" } },
      record(),
      finish("approve"),
    ])
    await expect(server.review({ base: "main" })).resolves.toMatchObject({
      status: "completed",
      result: { verdict: "approve", reviewed: { target: { kind: "branch", base: "main" }, files: 4 } },
    })
    expect(filesUnder(gitDir)).toStrictEqual(before)
    expect(existsSync(ran) ? readFileSync(ran, "utf8") : "").toBe("")
  }, 60_000)
})
