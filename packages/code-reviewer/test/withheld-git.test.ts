import { execFileSync } from "node:child_process"
import { renameSync, unlinkSync } from "node:fs"
import path from "node:path"
import { afterEach, expect, test } from "vitest"
import {
  blob,
  changedFiles,
  closeAll,
  grep,
  openRepo,
  reopenRepo,
  resolveCommit,
  snapshot,
  treeOf,
} from "#code-reviewer/git.ts"
import { repository } from "#code-reviewer/test/fixture.ts"

afterEach(closeAll)

const storeObjects = (store: string) =>
  execFileSync("git", ["cat-file", "--batch-all-objects", "--batch"], {
    cwd: store,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    env: { PATH: process.env.PATH, HOME: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_DIR: store },
  })

test("leaves an untracked .env out of the snapshot store", () => {
  const repo = repository({ "src/average.js": "new\n", ".env": "TOKEN=s3cret\n" })
  const opened = openRepo(repo.root)
  const shot = snapshot(opened, "uncommitted")
  expect(shot.withheld).toStrictEqual([".env"])
  const reopened = reopenRepo(opened.root, opened.repoDir, shot.store)
  expect(blob(reopened, shot.tree, ".env")).toBeUndefined()
  expect(blob(reopened, shot.tree, "src/average.js")).toBe("new\n")
  expect(storeObjects(shot.store)).not.toContain("s3cret")
})

test("keeps a staged .env secret and its working copy out of the snapshot store", () => {
  const repo = repository({}, { ".env": "TOKEN=committed-secret\n" })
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
  const repo = repository({ ".env.example": "TOKEN=\n" })
  const opened = openRepo(repo.root)
  const shot = snapshot(opened, "uncommitted")
  expect(shot.withheld).toStrictEqual([])
  expect(blob(reopenRepo(opened.root, opened.repoDir, shot.store), shot.tree, ".env.example")).toBe("TOKEN=\n")
})

test("withholds a nested key file", () => {
  const repo = repository({ "config/server.pem": "-----BEGIN PRIVATE KEY-----\n" })
  const opened = openRepo(repo.root)
  const shot = snapshot(opened, "uncommitted")
  expect(shot.withheld).toStrictEqual(["config/server.pem"])
  expect(blob(reopenRepo(opened.root, opened.repoDir, shot.store), shot.tree, "config/server.pem")).toBeUndefined()
})

test("snapshots a readable directory that replaced a credential file, withholding its own credential files", () => {
  const repo = repository({}, { "keys.pem": "TOKEN=s3cret\n" })
  unlinkSync(path.join(repo.root, "keys.pem"))
  repo.write("keys.pem/notes.md", "readable notes\n")
  repo.write("keys.pem/.env", "TOKEN=inner-secret\n")
  const opened = openRepo(repo.root)
  const shot = snapshot(opened, "uncommitted")
  expect(shot.withheld).toStrictEqual(["keys.pem/.env"])
  const reopened = reopenRepo(opened.root, opened.repoDir, shot.store)
  expect(blob(reopened, shot.tree, "keys.pem/notes.md")).toBe("readable notes\n")
  expect(blob(reopened, shot.tree, "keys.pem/.env")).toBeUndefined()
  expect(storeObjects(shot.store)).not.toContain("inner-secret")
})

test("records a working-copy rename of a credential file and leaves the snapshot to rename detection", () => {
  const repo = repository({}, { ".env": "TOKEN=s3cret\n" })
  renameSync(path.join(repo.root, ".env"), path.join(repo.root, ".env.example"))
  const opened = openRepo(repo.root)
  const shot = snapshot(opened, "uncommitted")
  expect(shot.withheld).toStrictEqual([])
  const reopened = reopenRepo(opened.root, opened.repoDir, shot.store)
  const base = treeOf(opened, resolveCommit(opened, "HEAD"))
  expect(changedFiles(reopened, base, shot.tree)).toContainEqual(
    expect.objectContaining({ path: ".env.example", status: "renamed", from: ".env" }),
  )
})

test("withholds an ordinary file renamed on disk to a credential name and pairs the rename", () => {
  const repo = repository({}, { "config.txt": "TOKEN=s3cret\nmore\nlines\n" })
  renameSync(path.join(repo.root, "config.txt"), path.join(repo.root, "credentials.json"))
  const opened = openRepo(repo.root)
  const shot = snapshot(opened, "uncommitted")
  expect(shot.withheld).toStrictEqual(["credentials.json"])
  expect({ ...shot.renamedInto }).toStrictEqual({ "config.txt": "credentials.json" })
  expect(Object.getPrototypeOf(shot.renamedInto)).toBeNull()
  expect(storeObjects(shot.store)).not.toContain("s3cret")
})

test("withholds an ordinary file renamed on disk to a credential name whose deletion is already staged", () => {
  const repo = repository({}, { "config.txt": "TOKEN=s3cret\nmore\nlines\n" })
  renameSync(path.join(repo.root, "config.txt"), path.join(repo.root, "credentials.json"))
  repo.git("rm", "-q", "--cached", "config.txt")
  const opened = openRepo(repo.root)
  const shot = snapshot(opened, "uncommitted")
  expect(shot.withheld).toStrictEqual(["credentials.json"])
  expect({ ...shot.renamedInto }).toStrictEqual({ "config.txt": "credentials.json" })
  expect(storeObjects(shot.store)).not.toContain("s3cret")
})

test("withholds an ordinary file renamed on disk to an ignored credential name", () => {
  const repo = repository({}, { ".gitignore": ".env\n", "config.txt": "TOKEN=s3cret\nmore\nlines\n" })
  renameSync(path.join(repo.root, "config.txt"), path.join(repo.root, ".env"))
  const opened = openRepo(repo.root)
  const shot = snapshot(opened, "uncommitted")
  expect(shot.withheld).toStrictEqual([])
  expect({ ...shot.renamedInto }).toStrictEqual({ "config.txt": ".env" })
  expect(storeObjects(shot.store)).not.toContain("s3cret")
})

test("records a deleted credential file as a deletion without withholding it", () => {
  const repo = repository({}, { ".env": "TOKEN=s3cret\n" })
  unlinkSync(path.join(repo.root, ".env"))
  const opened = openRepo(repo.root)
  const shot = snapshot(opened, "uncommitted")
  expect(shot.withheld).toStrictEqual([])
  const reopened = reopenRepo(opened.root, opened.repoDir, shot.store)
  const base = treeOf(opened, resolveCommit(opened, "HEAD"))
  expect(changedFiles(reopened, base, shot.tree)).toContainEqual(
    expect.objectContaining({ path: ".env", status: "deleted" }),
  )
  expect(blob(reopened, shot.tree, ".env")).toBeUndefined()
})

test("reports no withheld working files for a staged snapshot", () => {
  const repo = repository({ ".env": "TOKEN=s3cret\n" })
  repo.git("add", ".env")
  const shot = snapshot(openRepo(repo.root), "staged")
  expect(shot.withheld).toStrictEqual([])
})

test("reports grep matches for a path containing a colon", () => {
  const repo = repository({ "a:b.txt": "hello X world\n" })
  repo.git("add", "-A")
  repo.git("commit", "-qm", "files")
  const opened = openRepo(repo.root)
  const tree = treeOf(opened, resolveCommit(opened, "HEAD"))
  expect(grep(opened, tree, "X", [])).toStrictEqual([{ file: "a:b.txt", line: "a:b.txt:1:hello X world" }])
})

test("reports grep matches for a path containing a newline", () => {
  const repo = repository({
    "dir\nname/.env": "TOKEN=s3cret\n",
    "dir\nname/app.txt": "s3cret too\n",
  })
  repo.git("add", "-A")
  repo.git("commit", "-qm", "files")
  const opened = openRepo(repo.root)
  const tree = treeOf(opened, resolveCommit(opened, "HEAD"))
  const files = grep(opened, tree, "s3cret", [])
    .map((entry) => entry.file)
    .toSorted()
  expect(files).toStrictEqual(["dir\nname/.env", "dir\nname/app.txt"])
})
