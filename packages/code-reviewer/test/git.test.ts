import { execFileSync } from "node:child_process"
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, expect, test } from "vitest"
import { blob, closeAll, openRepo, reopenRepo, resolveCommit } from "#code-reviewer/git.ts"
import { methodologies, parse } from "#code-reviewer/methodologies.ts"

afterEach(closeAll)

const sh = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: "1" },
  }).trim()

// A later turn runs in a fresh worker and reopens from the Git directory, after the author may have removed the tree.
test("reads a review's files after the linked work tree it started in is removed", () => {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), "reviewer-gone-")))
  const main = path.join(base, "main")
  sh(base, "init", "-q", "-b", "main", main)
  writeFileSync(path.join(main, "a"), "a\n")
  sh(main, "add", "-A")
  sh(main, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init")
  const linked = path.join(base, "linked")
  sh(main, "worktree", "add", "-q", linked)
  const repo = openRepo(linked)
  const head = resolveCommit(repo, "HEAD")
  closeAll()
  rmSync(linked, { recursive: true, force: true })
  expect(blob(reopenRepo(repo.root, repo.repoDir), head, "a")).toBe("a\n")
})

// A Windows checkout with core.autocrlf rewrites the bundled methodology files with CRLF.
test("reads a bundled methodology checked out with CRLF line endings", () => {
  const bundled = methodologies.get("correctness")
  const text = `---\nname: ${bundled?.name}\ndescription: ${bundled?.description}\n---\n${bundled?.body}\n`
  expect(parse(text.replaceAll("\n", "\r\n"))).toStrictEqual(bundled)
})
