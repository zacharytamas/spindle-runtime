import { execFileSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { copyFileSync, mkdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

// Git's empty tree, the base of a root commit.
export const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"
const MAX_OUTPUT = 64 * 1024 * 1024
const DIFF_FLAGS = ["--no-ext-diff", "--no-textconv", "--no-color", "--find-renames"]

export class GitError extends Error {
  override name = "GitError"
}

export interface Repo {
  readonly root: string
  // The repository's object store, read through alternates.
  readonly objects: string
  // A private object store outside the repository. Snapshot objects land here, so the project is never written.
  readonly snapshots: string
  readonly index: string
}

export type ChangeStatus = "added" | "modified" | "deleted" | "renamed" | "copied" | "type_changed"

export interface ChangedFile {
  readonly path: string
  readonly status: ChangeStatus
  readonly from?: string
  // Null for binary files.
  readonly added: number | null
  readonly removed: number | null
}

const STATUS: Readonly<Record<string, ChangeStatus>> = {
  A: "added",
  M: "modified",
  D: "deleted",
  R: "renamed",
  C: "copied",
  T: "type_changed",
}

interface ExecFailure {
  readonly status?: number | null
  readonly stdout?: string
  readonly stderr?: string
}

// Inherited GIT_* variables would point these commands at another index, work tree or repository.
const baseEnv = () => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
  GIT_OPTIONAL_LOCKS: "0",
  GIT_TERMINAL_PROMPT: "0",
})

const exec = (cwd: string, args: readonly string[], env: Record<string, string>, allowed: readonly number[] = []) => {
  try {
    return execFileSync("git", ["-c", "core.fsmonitor=false", ...args], {
      cwd,
      encoding: "utf8",
      maxBuffer: MAX_OUTPUT,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...baseEnv(), ...env },
    })
  } catch (error) {
    const failure = error as ExecFailure
    if (typeof failure.status === "number" && allowed.includes(failure.status)) {
      return failure.stdout ?? ""
    }
    throw new GitError(failure.stderr?.trim() || (error instanceof Error ? error.message : "git failed"))
  }
}

const storeEnv = (repo: Repo) => ({
  GIT_OBJECT_DIRECTORY: repo.snapshots,
  GIT_ALTERNATE_OBJECT_DIRECTORIES: repo.objects,
})

// Every read uses the private store so it sees snapshot objects as well as the repository's own.
const git = (repo: Repo, args: readonly string[], allowed: readonly number[] = []) =>
  exec(repo.root, args, storeEnv(repo), allowed)

export const openRepo = (workspace: string): Repo => {
  const [root, objects, index] = exec(
    workspace,
    ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-path", "objects", "--git-path", "index"],
    {},
  )
    .trim()
    .split("\n")
  if (!root || !objects || !index) {
    throw new GitError("The workspace is not inside a Git work tree")
  }
  // shortcut: snapshot objects live in the OS temp directory, so clearing it mid-interview loses the snapshot. Move them
  // into an operator-owned state directory if that happens in practice.
  const key = createHash("sha256").update(objects).digest("hex").slice(0, 16)
  const snapshots = path.join(tmpdir(), "spindle-code-reviewer", key, "objects")
  mkdirSync(snapshots, { recursive: true, mode: 0o700 })
  return { root, objects, snapshots, index }
}

// Undefined when the revision does not exist.
export const revision = (repo: Repo, rev: string) =>
  git(repo, ["rev-parse", "--verify", "--quiet", "--end-of-options", rev], [1]).trim() || undefined

export const commit = (repo: Repo, ref: string) => {
  const oid = revision(repo, `${ref}^{commit}`)
  if (!oid) {
    throw new GitError(`Cannot resolve ${JSON.stringify(ref)} to a commit`)
  }
  return oid
}

export const mergeBase = (repo: Repo, a: string, b: string) => {
  const oid = git(repo, ["merge-base", a, b], [1]).trim()
  if (!oid) {
    throw new GitError(`${a} and ${b} share no history`)
  }
  return oid
}

// One content-addressed tree of the index, or of the whole working tree when `worktree` is set: tracked edits, staged
// changes and untracked files that are not ignored. It works on a copy of the real index, which keeps the stat cache.
// The real index, refs and object store stay untouched.
export const snapshot = (repo: Repo, worktree: boolean) => {
  const index = path.join(path.dirname(repo.snapshots), `index-${randomUUID()}`)
  const env = { ...storeEnv(repo), GIT_INDEX_FILE: index }
  const write = () => {
    if (worktree) {
      exec(repo.root, ["add", "--all"], env)
    }
    return exec(repo.root, ["write-tree"], env).trim()
  }
  try {
    copyFileSync(repo.index, index)
    return write()
  } catch (error) {
    // A missing index or one split across shared files: rebuild from HEAD. Staged-only snapshots need the real index.
    if (!worktree) {
      throw error instanceof GitError ? error : new GitError("Cannot read the index")
    }
    rmSync(index, { force: true })
    exec(repo.root, revision(repo, "HEAD^{commit}") ? ["read-tree", "HEAD"] : ["read-tree", "--empty"], env)
    return write()
  } finally {
    rmSync(index, { force: true })
  }
}

const count = (value: string) => (value === "-" ? null : Number(value))

export const changedFiles = (repo: Repo, base: string, head: string): ChangedFile[] => {
  const counts = new Map<string, { added: number | null; removed: number | null }>()
  const numstat = git(repo, ["diff", ...DIFF_FLAGS, "--numstat", "-z", base, head]).split("\0")
  for (let at = 0; at < numstat.length; at++) {
    const [added = "", removed = "", file] = (numstat[at] ?? "").split("\t")
    if (file === undefined) {
      continue
    }
    // A rename prints an empty name followed by the old and new paths.
    const target = file === "" ? (numstat[at + 2] ?? "") : file
    at += file === "" ? 2 : 0
    counts.set(target, { added: count(added), removed: count(removed) })
  }
  const files: ChangedFile[] = []
  const names = git(repo, ["diff", ...DIFF_FLAGS, "--name-status", "-z", base, head]).split("\0")
  for (let at = 0; at < names.length - 1;) {
    const status = STATUS[names[at]?.[0] ?? ""] ?? "modified"
    const paired = status === "renamed" || status === "copied"
    const from = paired ? names[at + 1] : undefined
    const file = names[at + (paired ? 2 : 1)] ?? ""
    at += paired ? 3 : 2
    files.push({
      path: file,
      status,
      ...(from === undefined ? {} : { from }),
      ...(counts.get(file) ?? { added: null, removed: null }),
    })
  }
  return files
}

export const diff = (repo: Repo, base: string, head: string, file?: string) =>
  git(repo, ["diff", ...DIFF_FLAGS, base, head, "--", ...(file === undefined ? [] : [file])])

// Undefined when the path is not a file in the tree.
export const blob = (repo: Repo, tree: string, file: string) => {
  const spec = `${tree}:${file}`
  if (git(repo, ["cat-file", "-t", spec], [128]).trim() !== "blob") {
    return undefined
  }
  return git(repo, ["cat-file", "blob", spec])
}

export const grep = (repo: Repo, tree: string, pattern: string, paths: readonly string[]) =>
  git(repo, ["grep", "-n", "-I", "--no-color", "-E", "-e", pattern, tree, "--", ...paths], [1])
    .split("\n")
    .filter(Boolean)
    .map((line) => line.slice(tree.length + 1))

export const log = (repo: Repo, from: string, file: string, limit: number) =>
  git(repo, ["log", "--no-color", "--date=short", "--format=%h %ad %an%n  %s", `-n${limit}`, from, "--", file])

export const changedPaths = (repo: Repo, from: string, to: string) =>
  git(repo, ["diff", "--no-ext-diff", "--name-only", "-z", from, to]).split("\0").filter(Boolean)
