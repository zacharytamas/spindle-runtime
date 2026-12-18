import { execFileSync } from "node:child_process"
import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

const MAX_OUTPUT = 64 * 1024 * 1024
// --ignore-submodules=none: a submodule's commit change is part of the reviewed commit.
const DIFF_FLAGS = ["--no-ext-diff", "--no-textconv", "--no-color", "--find-renames", "--ignore-submodules=none"]

export class GitError extends Error {
  override name = "GitError"
}

export interface Repo {
  readonly root: string
  // The repository's own Git directory, where the commit is resolved.
  readonly repoDir: string
  // A private, empty Git directory that reads the repository's objects through alternates. Every read after the
  // commit is resolved runs here, where no repository, user or system setting exists: no hook, filter, textconv,
  // external diff, pager or signature program can run, and no replace ref can change what the reviewer sees.
  readonly gitDir: string
  readonly emptyTree: string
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

// Only PATH passes through. Inherited GIT_* variables would point Git at another repository, and the user's and
// system configuration are never read.
const cleanEnv = (extra: Record<string, string>) => ({
  PATH: process.env.PATH ?? "",
  ...(process.env.SYSTEMROOT === undefined ? {} : { SYSTEMROOT: process.env.SYSTEMROOT }),
  // No home or XDG directory, so no user config, attributes or excludes file is found.
  HOME: process.platform === "win32" ? "NUL" : "/dev/null",
  XDG_CONFIG_HOME: process.platform === "win32" ? "NUL" : "/dev/null",
  LC_ALL: "C",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
  GIT_ATTR_NOSYSTEM: "1",
  GIT_NO_REPLACE_OBJECTS: "1",
  // A partial clone would otherwise fetch a missing object from its remote.
  GIT_NO_LAZY_FETCH: "1",
  // Git before 2.45 ignores the variable above; refusing every transport stops the fetch there too.
  GIT_ALLOW_PROTOCOL: "none",
  GIT_TERMINAL_PROMPT: "0",
  GIT_OPTIONAL_LOCKS: "0",
  ...extra,
})

const exec = (
  cwd: string,
  args: readonly string[],
  env: Record<string, string> = {},
  allowed: readonly number[] = [],
  input?: string,
) => {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      maxBuffer: MAX_OUTPUT,
      ...(input === undefined ? { stdio: ["ignore", "pipe", "pipe"] } : { input, stdio: ["pipe", "pipe", "pipe"] }),
      env: cleanEnv(env),
    })
  } catch (error) {
    const failure = error as ExecFailure
    if (typeof failure.status === "number" && allowed.includes(failure.status)) {
      return failure.stdout ?? ""
    }
    throw new GitError(failure.stderr?.trim() || (error instanceof Error ? error.message : "git failed"))
  }
}

const git = (repo: Repo, args: readonly string[], allowed: readonly number[] = []) =>
  exec(repo.gitDir, args, { GIT_DIR: repo.gitDir }, allowed)

const strictUtf8 = new TextDecoder("utf-8", { fatal: true })

// Output is read as UTF-8, which would turn an invalid byte in a path into U+FFFD and could make two files share a
// name. A commit that changes such a path is refused rather than reviewed under the wrong name.
const checkPaths = (repo: Repo, base: string, head: string) => {
  // --name-status lists both names of a rename; --name-only would omit the old one.
  const raw = execFileSync("git", ["diff", ...DIFF_FLAGS, "--name-status", "-z", base, head], {
    cwd: repo.gitDir,
    maxBuffer: MAX_OUTPUT,
    stdio: ["ignore", "pipe", "pipe"],
    env: cleanEnv({ GIT_DIR: repo.gitDir }),
  })
  try {
    strictUtf8.decode(raw)
  } catch {
    throw new GitError("The commit changes a file whose name is not valid UTF-8. The reviewer cannot name it reliably.")
  }
}

// Paths the model names are literal: ":(top)x" or "*.ts" means that exact file.
const literal = ["--literal-pathspecs"]

const inside = (child: string, parent: string) => {
  const relative = path.relative(parent, child)
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

// A directory only this user can enter, outside the reviewed repository. Another local user could otherwise create it
// first and plant alternates that the review would read as the repository.
const privateRoot = (avoid: readonly string[]) => {
  // Never created here: a missing TMPDIR could name a path inside the reviewed repository, and creating it would write
  // there before the containment check could refuse.
  if (!existsSync(tmpdir())) {
    throw new GitError(`The temporary directory ${tmpdir()} does not exist. Create it or point TMPDIR elsewhere.`)
  }
  const temporary = realpathSync(tmpdir())
  // A later turn reopens from the Git directory, so the work tree may be gone by then. A path that no longer exists
  // cannot hold the temporary directory.
  if (avoid.some((dir) => existsSync(dir) && inside(temporary, realpathSync(dir)))) {
    throw new GitError(
      `The temporary directory ${temporary} is inside the reviewed repository. Point TMPDIR elsewhere.`,
    )
  }
  const dir = path.join(temporary, `spindle-code-reviewer-${process.getuid?.() ?? "user"}`)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const stat = lstatSync(dir)
  // Windows has no POSIX owner or mode bits; its per-user temporary directory is already private.
  const shared = process.getuid !== undefined && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0)
  if (!stat.isDirectory() || shared) {
    throw new GitError(`${dir} is not a private directory owned by this user`)
  }
  return dir
}

// Private directories made during the current tool call. A tool call runs to completion before the next starts.
const opened = new Set<string>()

// Removes every private directory the current tool call made. It holds no objects, so nothing reviewed is lost.
export const closeAll = () => {
  for (const dir of opened) {
    rmSync(dir, { recursive: true, force: true })
  }
  opened.clear()
}

// A fresh, empty bare Git directory that reads only this object store. Made for each open, so nothing left behind by an
// earlier review can change what this one reads. It holds no refs and no objects of its own.
const isolated = (objects: string, format: string, avoid: readonly string[]) => {
  const dir = mkdtempSync(path.join(privateRoot(avoid), "git-"))
  opened.add(dir)
  exec(dir, ["init", "--quiet", "--bare", "--template=", `--object-format=${format}`, dir])
  mkdirSync(path.join(dir, "objects", "info"), { recursive: true })
  // Git reads alternates as one path per line unless the entry is quoted.
  const quoted = `"${objects.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n")}"`
  writeFileSync(path.join(dir, "objects", "info", "alternates"), `${quoted}\n`)
  return dir
}

// One value from `git rev-parse`, without the newline Git adds. A path may itself contain newlines.
const revParse = (cwd: string, ...args: string[]) => exec(cwd, ["rev-parse", ...args]).replace(/\n$/u, "")

// Reads where the repository lives. These are the only commands that run against the repository itself, and none of
// them reads the index, the working tree or a setting that runs a program.
// Binds to the repository's own Git directory. Every later turn reopens from that directory with GIT_DIR set, so a
// core.worktree setting cannot send it to another repository.
const bind = (root: string, repoDir: string): Repo => {
  const env = { GIT_DIR: repoDir }
  const format = exec(repoDir, ["rev-parse", "--show-object-format"], env).replace(/\n$/u, "")
  const objects = exec(repoDir, ["rev-parse", "--path-format=absolute", "--git-path", "objects"], env).replace(
    /\n$/u,
    "",
  )
  const gitDir = isolated(objects, format, [root, repoDir, path.dirname(objects)])
  const emptyTree = exec(gitDir, ["hash-object", "-t", "tree", "--stdin"], { GIT_DIR: gitDir }, [], "").trim()
  return { root, repoDir, gitDir, emptyTree }
}

// Finds the repository holding the workspace.
export const openRepo = (workspace: string): Repo => {
  const root = revParse(workspace, "--path-format=absolute", "--show-toplevel")
  const repoDir = revParse(workspace, "--path-format=absolute", "--git-dir")
  if (!root || !repoDir) {
    throw new GitError("The workspace is not inside a Git work tree")
  }
  return bind(root, repoDir)
}

// Reopens a review's repository on a later turn.
export const reopenRepo = (root: string, repoDir: string) => bind(root, repoDir)

// The commit a revision names in the repository. ":path" and ":0:path" name index entries and are refused, so the
// index is never read; ":/text" searches commit messages and stays allowed. The name is resolved before peeling, since
// ":/text^{commit}" would search for that whole text.
export const resolveCommit = (repo: Repo, ref: string) => {
  const resolve = (name: string) =>
    exec(
      repo.root,
      ["rev-parse", "--verify", "--quiet", "--end-of-options", name],
      { GIT_DIR: repo.repoDir },
      [1],
    ).trim() || undefined
  const indexed = ref.startsWith(":") && !ref.startsWith(":/")
  const named = indexed ? undefined : resolve(ref)
  const oid = named && resolve(`${named}^{commit}`)
  if (!oid) {
    throw new GitError(`Cannot resolve ${JSON.stringify(ref)} to a commit`)
  }
  return oid
}

// The first parent, or the empty tree for a root commit. A shallow clone lists a parent it does not hold; comparing
// against the empty tree there would report every file as added, so the review refuses instead.
export const parentOf = (repo: Repo, commit: string) => {
  // `^1` names the parent the commit lists, held or not; it fails only for a root commit.
  const parent = git(repo, ["rev-parse", "--verify", "--quiet", `${commit}^1`], [1]).trim()
  if (!parent) {
    return repo.emptyTree
  }
  if (git(repo, ["cat-file", "-t", parent], [128]).trim() !== "commit") {
    throw new GitError(`The parent of ${commit.slice(0, 12)} is not in this clone. Fetch more history and try again.`)
  }
  return parent
}

const count = (value: string) => (value === "-" ? null : Number(value))

export const changedFiles = (repo: Repo, base: string, head: string): ChangedFile[] => {
  checkPaths(repo, base, head)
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

const globEscape = (file: string) => file.replaceAll(/[\\*?[]/gu, String.raw`\$&`)

// The diff of exactly these files. A path that was a file in one version and a directory in the other also names its
// descendants, so those not requested are excluded. A gitlink is not a directory to Git, so the exclude spares it.
export const diff = (repo: Repo, base: string, head: string, files: readonly string[]) =>
  git(repo, [
    "diff",
    ...DIFF_FLAGS,
    base,
    head,
    "--",
    ...files.map((file) => `:(top,literal)${file}`),
    ...files
      .filter((file) => !files.some((other) => other.startsWith(`${file}/`)))
      .map((file) => `:(top,glob,exclude)${globEscape(file)}/**`),
  ])

// The repository-relative spelling Git uses for a file in a tree, so "./a" and "a//b" match the names the review
// lists. Undefined unless the path names a file itself: Git would otherwise list a directory's children for it.
export const canonical = (repo: Repo, tree: string, file: string) => {
  // Each entry is "<mode> <type> <oid>\t<path>", and a path may itself contain tabs.
  const entry = git(repo, [...literal, "ls-tree", "-z", "--full-tree", tree, "--", file]).split("\0")[0] ?? ""
  const tab = entry.indexOf("\t")
  const name = entry.slice(tab + 1)
  return tab > 0 &&
    entry.slice(0, tab).split(" ")[1] === "blob" &&
    name === path.posix.normalize(file).replace(/^\.\//u, "")
    ? name
    : undefined
}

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
    ["-c", "core.quotePath=false", "grep", "-n", "-I", "--no-color", "-E", "-e", pattern, tree, "--", ...paths],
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
