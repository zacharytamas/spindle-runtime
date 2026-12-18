import { execFileSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

const MAX_OUTPUT = 64 * 1024 * 1024
const DIFF_FLAGS = ["--no-ext-diff", "--no-textconv", "--no-color", "--find-renames"]

// Settings that would let Git write into the repository or run project-configured programs while the reviewer reads.
// Hooks run on index changes; a split or untracked cache writes shared files into the Git directory; maintenance and
// fsmonitor start other processes.
const READ_ONLY = [
  "core.hooksPath=/dev/null",
  "core.fsmonitor=false",
  "core.untrackedCache=false",
  "core.splitIndex=false",
  "gc.auto=0",
  "maintenance.auto=false",
  "index.threads=1",
].flatMap((setting) => ["-c", setting])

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
  readonly emptyTree: string
  // Disables every clean filter the repository configures, so `git add` runs no project program.
  readonly noFilters: readonly string[]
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
    return execFileSync("git", [...READ_ONLY, ...args], {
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

// Git reads alternates as a colon-separated list unless an entry is quoted.
const quoted = (dir: string) => `"${dir.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`

const storeEnv = (repo: Repo) => ({
  GIT_OBJECT_DIRECTORY: repo.snapshots,
  GIT_ALTERNATE_OBJECT_DIRECTORIES: quoted(repo.objects),
})

// Every command uses the private store so it sees snapshot objects as well as the repository's own. Any command that
// looks at the work tree may re-hash a racily clean file, so each one runs with the project's filters off.
const git = (repo: Repo, args: readonly string[], allowed: readonly number[] = [], env: Record<string, string> = {}) =>
  exec(repo.root, [...repo.noFilters, ...args], { ...storeEnv(repo), ...env }, allowed)

// Paths the model names are literal: ":(top)x" or "*.ts" means that exact file.
const literal = ["--literal-pathspecs"]

const FILTER = /^filter\.(?<name>.+)\.(?:clean|process)$/u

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
  const drivers = new Set(
    exec(root, ["config", "--name-only", "--get-regexp", String.raw`^filter\..*\.(clean|process)$`], {}, [1])
      .split("\n")
      .flatMap((key) => FILTER.exec(key)?.groups?.name ?? []),
  )
  const noFilters = [...drivers].flatMap((name) =>
    ["clean", "process", "required"].flatMap((key) => [
      "-c",
      `filter.${name}.${key}=${key === "required" ? "false" : ""}`,
    ]),
  )
  // shortcut: snapshot objects live in the OS temporary directory, so clearing it mid-interview loses the snapshot.
  // Move them into an operator-owned state directory if that happens in practice.
  const key = createHash("sha256").update(objects).digest("hex").slice(0, 16)
  const snapshots = path.join(tmpdir(), "spindle-code-reviewer", key, "objects")
  mkdirSync(snapshots, { recursive: true, mode: 0o700 })
  // Hashed in the repository, so it matches its object format (SHA-1 or SHA-256).
  const emptyTree = exec(root, ["hash-object", "-t", "tree", "--stdin"], {}).trim()
  return { root, objects, snapshots, index, emptyTree, noFilters }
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
// changes and untracked files that are not ignored. It works on a standalone copy of the real index, which keeps the
// stat cache. The real index, its shared files, refs and the object store stay untouched, and no hook or filter runs.
export const snapshot = (repo: Repo, worktree: boolean) => {
  const index = path.join(path.dirname(repo.snapshots), `index-${randomUUID()}`)
  const env = { GIT_INDEX_FILE: index }
  try {
    try {
      copyFileSync(repo.index, index)
    } catch {
      // No index yet: start from HEAD, or from nothing before the first commit.
      git(repo, revision(repo, "HEAD^{commit}") ? ["read-tree", "HEAD"] : ["read-tree", "--empty"], [], env)
    }
    if (worktree) {
      git(repo, ["add", "--all"], [], env)
    }
    return git(repo, ["write-tree"], [], env).trim()
  } finally {
    rmSync(index, { force: true })
  }
}

// Checked-out submodules whose own working tree has edits. A tree records only a submodule's commit, so a snapshot
// misses them. `git status` in the superproject would re-hash racily clean files through the project's clean filters,
// so this lists gitlinks from the index and asks each submodule about its own files only.
export const dirtySubmodules = (repo: Repo) =>
  git(repo, ["ls-files", "--stage", "-z"])
    .split("\0")
    .flatMap((entry) => (entry.startsWith("160000 ") ? [entry.slice(entry.indexOf("\t") + 1)] : []))
    .filter((file) => {
      const dir = path.join(repo.root, file)
      if (!existsSync(path.join(dir, ".git"))) {
        return false
      }
      const submodule = openRepo(dir)
      return (
        exec(dir, [...submodule.noFilters, "status", "--porcelain", "--untracked-files=no"], {}, [128]).trim() !== ""
      )
    })

const count = (value: string) => (value === "-" ? null : Number(value))

export const changedFiles = (repo: Repo, base: string, head: string): ChangedFile[] => {
  const counts = new Map<string, { added: number | null; removed: number | null }>()
  const numstat = git(repo, ["diff", ...DIFF_FLAGS, "--numstat", "-z", base, head]).split("\0")
  for (let at = 0; at < numstat.length; at++) {
    const record = numstat[at] ?? ""
    const first = record.indexOf("\t")
    const second = record.indexOf("\t", first + 1)
    if (first === -1 || second === -1) {
      continue
    }
    // A file name may hold tabs. A rename prints an empty name followed by the old and new paths.
    const file = record.slice(second + 1)
    const target = file === "" ? (numstat[at + 2] ?? "") : file
    at += file === "" ? 2 : 0
    counts.set(target, { added: count(record.slice(0, first)), removed: count(record.slice(first + 1, second)) })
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

export const diff = (repo: Repo, base: string, head: string, files: readonly string[] = []) =>
  git(repo, [...literal, "diff", ...DIFF_FLAGS, base, head, "--", ...files])

// Undefined when the path is not a file in the tree.
export const blob = (repo: Repo, tree: string, file: string) => {
  const spec = `${tree}:${file}`
  if (git(repo, ["cat-file", "-t", spec], [128]).trim() !== "blob") {
    return undefined
  }
  return git(repo, ["cat-file", "blob", spec])
}

// Search paths are globs relative to the repository root, so `src/` and `*.ts` work as the model expects.
export const grep = (repo: Repo, tree: string, pattern: string, paths: readonly string[]) =>
  git(
    repo,
    [
      "--glob-pathspecs",
      "grep",
      "-n",
      "-I",
      "--no-color",
      "-E",
      "-e",
      pattern,
      tree,
      "--",
      ...paths.map((item) => (item.endsWith("/") ? `${item}**` : item)),
    ],
    [1],
  )
    .split("\n")
    .filter(Boolean)
    .map((line) => line.slice(tree.length + 1))

export const log = (repo: Repo, from: string, file: string, limit: number) =>
  git(repo, [
    ...literal,
    "log",
    "--no-color",
    "--date=short",
    "--format=%h %ad %an%n  %s",
    `-n${limit}`,
    from,
    "--",
    file,
  ])

export const changedPaths = (repo: Repo, from: string, to: string) =>
  git(repo, ["diff", "--no-ext-diff", "--name-only", "-z", from, to]).split("\0").filter(Boolean)
