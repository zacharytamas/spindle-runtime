import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, expect, test } from "vitest"
import { blob, closeAll, grep, openRepo, reopenRepo, resolveCommit, snapshot, treeOf } from "#code-reviewer/git.ts"

afterEach(closeAll)

const sh = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: "1" },
  }).trim()

const repository = () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "reviewer-withheld-")))
  const git = (...args: string[]) => sh(root, ...args)
  const write = (file: string, text: string) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
    writeFileSync(path.join(root, file), text)
  }
  git("init", "-q", "-b", "main")
  git("config", "user.email", "test@example.com")
  git("config", "user.name", "Test")
  write("src/average.js", "old\n")
  git("add", "-A")
  git("commit", "-qm", "init")
  return { root, git, write }
}

const storeObjects = (store: string) =>
  execFileSync("git", ["cat-file", "--batch-all-objects", "--batch"], {
    cwd: store,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    env: { PATH: process.env.PATH, HOME: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_DIR: store },
  })

test("leaves an untracked .env out of the snapshot store", () => {
  const repo = repository()
  repo.write("src/average.js", "new\n")
  repo.write(".env", "TOKEN=s3cret\n")
  const opened = openRepo(repo.root)
  const shot = snapshot(opened, "uncommitted")
  expect(shot.withheld).toStrictEqual([".env"])
  const reopened = reopenRepo(opened.root, opened.repoDir, shot.store)
  expect(blob(reopened, shot.tree, ".env")).toBeUndefined()
  expect(blob(reopened, shot.tree, "src/average.js")).toBe("new\n")
  expect(storeObjects(shot.store)).not.toContain("s3cret")
})

test("keeps a staged .env secret and its working copy out of the snapshot store", () => {
  const repo = repository()
  repo.write(".env", "TOKEN=committed-secret\n")
  repo.git("add", "-A")
  repo.git("commit", "-qm", "init")
  repo.write(".env", "TOKEN=staged-secret\n")
  repo.git("add", ".env")
  repo.write(".env", "TOKEN=working-secret\n")
  const opened = openRepo(repo.root)
  const shot = snapshot(opened, "uncommitted")
  expect(shot.withheld).toStrictEqual([".env"])
  const reopened = reopenRepo(opened.root, opened.repoDir, shot.store)
  expect(blob(reopened, shot.tree, ".env")).toBe("TOKEN=staged-secret\n")
  const objects = storeObjects(shot.store)
  expect(objects).not.toContain("staged-secret")
  expect(objects).not.toContain("working-secret")
  expect(objects).not.toContain("committed-secret")
})

test("keeps .env.example in the snapshot", () => {
  const repo = repository()
  repo.write(".env.example", "TOKEN=\n")
  const opened = openRepo(repo.root)
  const shot = snapshot(opened, "uncommitted")
  expect(shot.withheld).toStrictEqual([])
  expect(blob(reopenRepo(opened.root, opened.repoDir, shot.store), shot.tree, ".env.example")).toBe("TOKEN=\n")
})

test("withholds a nested key file", () => {
  const repo = repository()
  repo.write("config/server.pem", "-----BEGIN PRIVATE KEY-----\n")
  const opened = openRepo(repo.root)
  const shot = snapshot(opened, "uncommitted")
  expect(shot.withheld).toStrictEqual(["config/server.pem"])
  expect(blob(reopenRepo(opened.root, opened.repoDir, shot.store), shot.tree, "config/server.pem")).toBeUndefined()
})

test("reports no withheld working files for a staged snapshot", () => {
  const repo = repository()
  repo.write(".env", "TOKEN=s3cret\n")
  repo.git("add", ".env")
  const shot = snapshot(openRepo(repo.root), "staged")
  expect(shot.withheld).toStrictEqual([])
})

test("reports grep matches for a path containing a colon", () => {
  const repo = repository()
  repo.write("a:b.txt", "hello X world\n")
  repo.git("add", "-A")
  repo.git("commit", "-qm", "files")
  const opened = openRepo(repo.root)
  const tree = treeOf(opened, resolveCommit(opened, "HEAD"))
  expect(grep(opened, tree, "X", [])).toStrictEqual([{ file: "a:b.txt", line: "a:b.txt:1:hello X world" }])
})
