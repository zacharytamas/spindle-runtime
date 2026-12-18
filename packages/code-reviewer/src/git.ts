import { execFileSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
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
  // A signed commit in history would otherwise run the repository's gpg.program.
  "log.showSignature=false",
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
  // sha1 or sha256. A private Git directory must declare it to read the repository's index.
  readonly format: string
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
  // A partial clone would otherwise fetch a missing object from its configured remote.
  GIT_NO_LAZY_FETCH: "1",
  GIT_TERMINAL_PROMPT: "0",
})

const exec = (
  cwd: string,
  args: readonly string[],
  env: Record<string, string>,
  allowed: readonly number[] = [],
  input?: string,
) => {
  try {
    return execFileSync("git", [...READ_ONLY, ...args], {
      cwd,
      encoding: "utf8",
      maxBuffer: MAX_OUTPUT,
      ...(input === undefined ? { stdio: ["ignore", "pipe", "pipe"] } : { input, stdio: ["pipe", "pipe", "pipe"] }),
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
const FILTER_SETTING = /^filter\.(?<name>.+)\.clean=$/u

export const openRepo = (workspace: string): Repo => {
  const [format, root, objects, index] = exec(
    workspace,
    [
      "rev-parse",
      "--show-object-format",
      "--path-format=absolute",
      "--show-toplevel",
      "--git-path",
      "objects",
      "--git-path",
      "index",
    ],
    {},
  )
    .trim()
    .split("\n")
  if (!format || !root || !objects || !index) {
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
  return { root, objects, snapshots, index, format, emptyTree, noFilters }
}

// Files whose attributes name a filter the repository configures. With filters off, their working bytes are not what
// Git would store, so the reviewer reports them as not reviewable rather than as changed.
export const filtered = (repo: Repo, files: readonly string[]) => {
  if (repo.noFilters.length === 0 || files.length === 0) {
    return []
  }
  const fields = withIndex(repo, (env) =>
    git(repo, [...literal, "check-attr", "-z", "filter", "--", ...files], [], env),
  ).split("\0")
  const names = new Set(repo.noFilters.flatMap((setting) => FILTER_SETTING.exec(setting)?.groups?.name ?? []))
  const hits: string[] = []
  for (let at = 0; at + 2 < fields.length; at += 3) {
    if (names.has(fields[at + 2] ?? "")) {
      hits.push(fields[at] ?? "")
    }
  }
  return hits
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

// A standalone copy of the repository's index in a private directory. Git refreshes a split index's shared file
// whenever it reads it, so the copy is unsplit inside a throwaway Git directory before anything else reads it. Every
// index read the reviewer makes goes through this copy, and the caller removes it.
const privateIndex = (repo: Repo) => {
  const scratch = path.join(path.dirname(repo.snapshots), `index-${randomUUID()}`)
  const index = path.join(scratch, "index")
  mkdirSync(path.join(scratch, "objects", "info"), { recursive: true, mode: 0o700 })
  const env = { GIT_INDEX_FILE: index }
  if (!existsSync(repo.index)) {
    // No index yet: start from HEAD, or from nothing before the first commit.
    git(repo, revision(repo, "HEAD^{commit}") ? ["read-tree", "HEAD"] : ["read-tree", "--empty"], [], env)
    return { scratch, env }
  }
  // Keep the index's modification time. Git treats an entry written in the same second as its index as possibly stale
  // and re-reads the file; a copy with a fresh time would hide a same-size edit made in that second.
  copyFileSync(repo.index, index)
  const { atime, mtime } = statSync(repo.index)
  utimesSync(index, atime, mtime)
  const gitDir = path.dirname(repo.index)
  const shared = readdirSync(gitDir).filter((entry) => entry.startsWith("sharedindex."))
  if (shared.length > 0) {
    for (const name of shared) {
      copyFileSync(path.join(gitDir, name), path.join(scratch, name))
    }
    writeFileSync(path.join(scratch, "HEAD"), "ref: refs/heads/main\n")
    writeFileSync(
      path.join(scratch, "config"),
      `[core]\n\trepositoryformatversion = 1\n[extensions]\n\tobjectFormat = ${repo.format}\n`,
    )
    mkdirSync(path.join(scratch, "refs"))
    writeFileSync(path.join(scratch, "objects", "info", "alternates"), `${repo.objects}\n`)
    exec(repo.root, ["update-index", "--no-split-index"], { GIT_DIR: scratch, GIT_WORK_TREE: repo.root, ...env })
    utimesSync(index, atime, mtime)
    for (const name of readdirSync(scratch).filter((entry) => entry.startsWith("sharedindex."))) {
      rmSync(path.join(scratch, name))
    }
  }
  return { scratch, env }
}

const isFileOrLink = (file: string) => {
  try {
    const stat = lstatSync(file)
    return stat.isFile() || stat.isSymbolicLink()
  } catch {
    return false
  }
}

const withIndex = <A>(repo: Repo, use: (env: Record<string, string>) => A) => {
  const { scratch, env } = privateIndex(repo)
  try {
    return use(env)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

// One content-addressed tree of the index, or of the whole working tree when `worktree` is set: tracked edits, staged
// changes and untracked files that are not ignored. The real index, its shared files, refs and the object store stay
// untouched, and no hook or filter runs.
export const snapshot = (repo: Repo, worktree: boolean) =>
  withIndex(repo, (env) => {
    if (worktree) {
      // The same tree as `git add --all`, but `add` refreshes the modification time of objects the repository already
      // holds. update-index writes new objects to the private store and leaves existing ones alone. Paths whose file
      // became a directory, or the reverse, are removed first so their replacements do not collide.
      const update = (args: readonly string[], paths: string) =>
        exec(
          repo.root,
          [...repo.noFilters, "update-index", "-z", ...args, "--stdin"],
          { ...storeEnv(repo), ...env },
          [],
          paths,
        )
      // Each entry is "<tag> <mode> <oid> <stage>\t<path>". Gitlinks are directories by nature, and entries tagged S sit
      // outside a sparse checkout on purpose. Both stay as recorded.
      const gone = git(repo, ["ls-files", "-v", "--stage", "-z"], [], env)
        .split("\0")
        .flatMap((entry) => {
          const [tag = "", mode = ""] = entry.split(" ")
          return entry === "" || mode === "160000" || tag.toUpperCase() === "S"
            ? []
            : [entry.slice(entry.indexOf("\t") + 1)]
        })
        .filter((file) => !isFileOrLink(path.join(repo.root, file)))
      update(["--force-remove"], gone.map((file) => `${file}\0`).join(""))
      update(
        ["--add", "--replace", "--remove"],
        git(repo, ["ls-files", "-z", "--modified", "--others", "--exclude-standard"], [], env),
      )
    }
    return git(repo, ["write-tree"], [], env).trim()
  })

// Checked-out gitlinks in an index, with the commit each records. Entries are "<mode> <oid> <stage>\t<path>".
const gitlinks = (repo: Repo, env: Record<string, string>) =>
  git(repo, ["ls-files", "--stage", "-z"], [], env)
    .split("\0")
    .flatMap((entry) => {
      const [mode, oid = ""] = entry.split(" ")
      const dir = path.join(repo.root, entry.slice(entry.indexOf("\t") + 1))
      return mode === "160000" && existsSync(path.join(dir, ".git")) ? [{ dir, oid }] : []
    })

// A submodule has edits when its own files changed, or when a submodule inside it has edits or sits on another commit
// than the one it records. Each level reads its own private index and leaves its submodules alone, because `git status`
// would otherwise read, and refresh, every nested index.
const submoduleDirty = (dir: string): boolean => {
  try {
    const submodule = openRepo(dir)
    return withIndex(submodule, (env) => {
      const status = exec(
        dir,
        [...submodule.noFilters, "status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=all"],
        env,
      )
      return (
        status.trim() !== "" ||
        gitlinks(submodule, env).some(
          (link) =>
            exec(link.dir, ["rev-parse", "--verify", "HEAD"], {}).trim() !== link.oid || submoduleDirty(link.dir),
        )
      )
    })
  } catch (error) {
    // A submodule Git cannot read is not known to be clean.
    if (error instanceof GitError) {
      return true
    }
    throw error
  }
}

// Checked-out submodules whose working trees have edits, or whose state Git cannot read. A tree records only a
// submodule's commit, so a snapshot misses them. `git status` in the superproject would re-hash racily clean files
// through the project's clean filters, so this lists gitlinks from the index and asks each submodule about its files.
export const dirtySubmodules = (repo: Repo) =>
  withIndex(repo, (env) => gitlinks(repo, env))
    .filter((link) => submoduleDirty(link.dir))
    .map((link) => path.relative(repo.root, link.dir))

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

// Exact repository-relative paths, and everything below them, left out of a diff or search.
const excluding = (paths: readonly string[]) => paths.map((file) => `:(top,literal,exclude)${file}`)

export const diff = (
  repo: Repo,
  base: string,
  head: string,
  files: readonly string[] = [],
  outside: readonly string[] = [],
) =>
  git(repo, [
    "diff",
    ...DIFF_FLAGS,
    base,
    head,
    "--",
    ...files.map((file) => `:(top,literal)${file}`),
    ...excluding(outside),
  ])

// The repository-relative spelling Git uses for a path in a tree, so "./a" and "a//b" match the names the review
// lists. Undefined when the tree has no such path.
export const canonical = (repo: Repo, tree: string, file: string) =>
  git(repo, [...literal, "ls-tree", "-z", "--full-tree", "--name-only", tree, "--", file])
    .split("\0")
    .find(Boolean)

// Undefined when the path is not a file in the tree.
export const blob = (repo: Repo, tree: string, file: string) => {
  const spec = `${tree}:${file}`
  if (git(repo, ["cat-file", "-t", spec], [128]).trim() !== "blob") {
    return undefined
  }
  return git(repo, ["cat-file", "blob", spec])
}

// Search paths are globs relative to the repository root, so `src/` and `*.ts` work as the model expects.
// Matches print with unquoted paths, and `outside` paths stay out of the search itself.
export const grep = (repo: Repo, tree: string, pattern: string, paths: readonly string[], outside: readonly string[]) =>
  git(
    repo,
    [
      "-c",
      "core.quotePath=false",
      "grep",
      "--no-recurse-submodules",
      "-n",
      "-I",
      "--no-color",
      "-E",
      "-e",
      pattern,
      tree,
      "--",
      ...paths,
      ...excluding(outside),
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
