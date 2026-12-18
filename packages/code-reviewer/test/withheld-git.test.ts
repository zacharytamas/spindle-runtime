import { execFileSync } from "node:child_process"
import { renameSync, rmSync, unlinkSync } from "node:fs"
import path from "node:path"
import { afterEach, expect, test } from "vitest"
import {
  blob,
  changedFiles,
  closeAll,
  grep,
  keep,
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
  expect(blob(reopened, shot.tree, ".env")).toBe("TOKEN=committed-secret\n")
  const objects = storeObjects(shot.store)
  expect(objects).not.toContain("staged-secret")
  expect(objects).not.toContain("working-secret")
  expect(objects).not.toContain("committed-secret")
})

test("keeps a staged .env secret equal to its working copy out of the snapshot store", () => {
  const repo = repository({}, { ".env": "TOKEN=committed-secret\n" })
  repo.write(".env", "TOKEN=staged-secret\n")
  repo.git("add", ".env")
  const opened = openRepo(repo.root)
  const shot = snapshot(opened, "uncommitted")
  expect(shot.withheld).toStrictEqual([".env"])
  const reopened = reopenRepo(opened.root, opened.repoDir, shot.store)
  expect(blob(reopened, shot.tree, ".env")).toBe("TOKEN=committed-secret\n")
  const objects = storeObjects(shot.store)
  expect(objects).not.toContain("staged-secret")
  expect(objects).not.toContain("committed-secret")
})

test("keeps a staged .env secret out of a staged snapshot store", () => {
  const repo = repository({}, { ".env": "TOKEN=committed-secret\n" })
  repo.write(".env", "TOKEN=staged-secret\n")
  repo.git("add", ".env")
  const opened = openRepo(repo.root)
  const shot = snapshot(opened, "staged")
  expect(shot.withheld).toStrictEqual([".env"])
  const reopened = reopenRepo(opened.root, opened.repoDir, shot.store)
  expect(blob(reopened, shot.tree, ".env")).toBe("TOKEN=committed-secret\n")
  const objects = storeObjects(shot.store)
  expect(objects).not.toContain("staged-secret")
  expect(objects).not.toContain("committed-secret")
})

test("leaves a newly added staged credential file out of a staged snapshot", () => {
  const repo = repository({})
  repo.write(".env", "TOKEN=new-secret\n")
  repo.git("add", ".env")
  const opened = openRepo(repo.root)
  const shot = snapshot(opened, "staged")
  expect(shot.withheld).toStrictEqual([".env"])
  const reopened = reopenRepo(opened.root, opened.repoDir, shot.store)
  expect(blob(reopened, shot.tree, ".env")).toBeUndefined()
  expect(storeObjects(shot.store)).not.toContain("new-secret")
})

test("stays readable after a staged credential file is replaced and pruned", () => {
  const repo = repository({}, { ".env": "TOKEN=committed-secret\n", "src/x.js": "export const x = 1\n" })
  repo.write(".env", "TOKEN=staged-secret\n")
  repo.git("add", ".env")
  repo.write(".env", "TOKEN=working-secret\n")
  repo.write("src/x.js", "export const x = 2\n")
  const opened = openRepo(repo.root)
  const shot = snapshot(opened, "uncommitted")
  keep(shot.store)
  const staged = repo.git("rev-parse", ":.env")
  repo.write(".env", "TOKEN=replaced-secret\n")
  repo.git("add", ".env")
  repo.git("prune", "--expire=now")
  expect(() => repo.git("cat-file", "-t", staged)).toThrow(/Command failed: git cat-file/u)
  closeAll()
  const later = reopenRepo(opened.root, opened.repoDir, shot.store)
  const base = treeOf(later, resolveCommit(later, "HEAD"))
  expect(changedFiles(later, base, shot.tree)).toStrictEqual([
    expect.objectContaining({ path: "src/x.js", status: "modified" }),
  ])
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

test.each(["--skip-worktree", "--assume-unchanged"])(
  "records a staged credential file marked %s and missing on disk as deleted",
  (flag) => {
    const repo = repository({ "src/x.js": "changed\n" }, { ".env": "TOKEN=committed\n" })
    repo.write(".env", "TOKEN=staged-secret\n")
    repo.git("add", ".env")
    repo.git("update-index", flag, ".env")
    unlinkSync(path.join(repo.root, ".env"))
    const opened = openRepo(repo.root)
    const shot = snapshot(opened, "uncommitted")
    const reopened = reopenRepo(opened.root, opened.repoDir, shot.store)
    expect(blob(reopened, shot.tree, ".env")).toBeUndefined()
    expect(storeObjects(shot.store)).not.toContain("staged-secret")
  },
)

test("records deletions beneath a directory that a credential file replaced", () => {
  const repo = repository({}, { "credentials.json/important.js": "export const keep = 1\n" })
  rmSync(path.join(repo.root, "credentials.json"), { recursive: true })
  repo.write("credentials.json", `{"token":"s3cret"}\n`)
  const opened = openRepo(repo.root)
  const shot = snapshot(opened, "uncommitted")
  expect(shot.withheld).toStrictEqual(["credentials.json"])
  const reopened = reopenRepo(opened.root, opened.repoDir, shot.store)
  const base = treeOf(opened, resolveCommit(opened, "HEAD"))
  expect(changedFiles(reopened, base, shot.tree)).toContainEqual(
    expect.objectContaining({ path: "credentials.json/important.js", status: "deleted" }),
  )
  expect(storeObjects(shot.store)).not.toContain("s3cret")
})

test("refuses a snapshot whose replaced directory held a name that is not valid UTF-8", () => {
  const repo = repository({})
  repo.write("odd.txt", "odd\n")
  const oid = repo.git("hash-object", "-w", "odd.txt")
  rmSync(path.join(repo.root, "odd.txt"))
  const entry = Buffer.concat([Buffer.from(`100644 blob ${oid}\tcredentials.json/b`), Buffer.from([0xff, 0x00])])
  execFileSync("git", ["update-index", "-z", "--index-info"], {
    cwd: repo.root,
    input: entry,
    env: { PATH: process.env.PATH, HOME: repo.root, GIT_CONFIG_NOSYSTEM: "1" },
  })
  repo.git("commit", "-qm", "odd name")
  repo.write("credentials.json", `{"token":"s3cret"}\n`)
  const opened = openRepo(repo.root)
  const shot = snapshot(opened, "uncommitted")
  const reopened = reopenRepo(opened.root, opened.repoDir, shot.store)
  const base = treeOf(opened, resolveCommit(opened, "HEAD"))
  expect(() => changedFiles(reopened, base, shot.tree)).toThrow(/not valid UTF-8/u)
})

test("snapshots a credential-named submodule replaced by a file", () => {
  const repo = repository({})
  repo.git("update-index", "--add", "--cacheinfo", `160000,${repo.git("rev-parse", "HEAD")},deploy.key`)
  repo.git("commit", "-qm", "submodule")
  repo.write("deploy.key", "s3cret\n")
  const opened = openRepo(repo.root)
  const shot = snapshot(opened, "uncommitted")
  expect(shot.withheld).toStrictEqual(["deploy.key"])
  expect(storeObjects(shot.store)).not.toContain("s3cret")
})

test("reports a staged credential file as withheld in a staged snapshot", () => {
  const repo = repository({ ".env": "TOKEN=s3cret\n" })
  repo.git("add", ".env")
  const shot = snapshot(openRepo(repo.root), "staged")
  expect(shot.withheld).toStrictEqual([".env"])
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
