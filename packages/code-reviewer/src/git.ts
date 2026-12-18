import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs"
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
  HOME: tmpdir(),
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

// Paths the model names are literal: ":(top)x" or "*.ts" means that exact file.
const literal = ["--literal-pathspecs"]

// A directory only this user can enter. Another local user could otherwise create it first and plant alternates that
// the review would read as the repository.
const privateRoot = () => {
  const dir = path.join(tmpdir(), `spindle-code-reviewer-${process.getuid?.() ?? "user"}`)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const stat = lstatSync(dir)
  // Windows has no POSIX owner or mode bits; its per-user temporary directory is already private.
  const shared = process.getuid !== undefined && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0)
  if (!stat.isDirectory() || shared) {
    throw new GitError(`${dir} is not a private directory owned by this user`)
  }
  return dir
}

// One private Git directory per object store, made once and reused by every turn. It holds no refs and no objects of
// its own; reads never write, so the repository's objects keep their modification times.
const isolated = (objects: string, format: string) => {
  const key = createHash("sha256").update(`${format}\0${objects}`).digest("hex").slice(0, 16)
  const dir = path.join(privateRoot(), key)
  if (existsSync(dir)) {
    return dir
  }
  // Built aside and renamed into place, so a concurrent turn never sees a half-made directory.
  const scratch = mkdtempSync(`${dir}-`)
  exec(scratch, ["init", "--quiet", "--bare", "--template=", `--object-format=${format}`, scratch])
  mkdirSync(path.join(scratch, "objects", "info"), { recursive: true })
  // Git reads alternates as one path per line unless the entry is quoted.
  const quoted = `"${objects.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n")}"`
  writeFileSync(path.join(scratch, "objects", "info", "alternates"), `${quoted}\n`)
  try {
    renameSync(scratch, dir)
  } catch {
    // Another turn finished first.
    rmSync(scratch, { recursive: true, force: true })
  }
  return dir
}

// Reads where the repository lives. These are the only commands that run in the repository itself, and none of them
// reads the index, the working tree or a setting that runs a program.
export const openRepo = (workspace: string): Repo => {
  const [format, root, objects] = exec(workspace, [
    "rev-parse",
    "--show-object-format",
    "--path-format=absolute",
    "--show-toplevel",
    "--git-path",
    "objects",
  ])
    .trim()
    .split("\n")
  if (!format || !root || !objects) {
    throw new GitError("The workspace is not inside a Git work tree")
  }
  const gitDir = isolated(objects, format)
  const emptyTree = exec(gitDir, ["hash-object", "-t", "tree", "--stdin"], { GIT_DIR: gitDir }, [], "").trim()
  return { root, gitDir, emptyTree }
}

// The commit a revision names in the repository. ":path" and ":0:path" name index entries and are refused, so the
// index is never read; ":/text" searches commit messages and stays allowed. The name is resolved before peeling, since
// ":/text^{commit}" would search for that whole text.
export const resolveCommit = (repo: Repo, ref: string) => {
  const resolve = (name: string) =>
    exec(repo.root, ["rev-parse", "--verify", "--quiet", "--end-of-options", name], {}, [1]).trim() || undefined
  const indexed = ref.startsWith(":") && !ref.startsWith(":/")
  const named = indexed ? undefined : resolve(ref)
  const oid = named && resolve(`${named}^{commit}`)
  if (!oid) {
    throw new GitError(`Cannot resolve ${JSON.stringify(ref)} to a commit`)
  }
  return oid
}

// The first parent, or the empty tree for a root commit.
export const parentOf = (repo: Repo, commit: string) =>
  git(repo, ["rev-parse", "--verify", "--quiet", `${commit}^1^{commit}`], [1]).trim() || repo.emptyTree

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
