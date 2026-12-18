import { execFileSync } from "node:child_process"
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { credentialReason } from "#code-reviewer/withheld.ts"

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
  readonly format: string
  // Where the repository keeps its objects, index and info files. Linked work trees keep the index apart.
  readonly paths: Readonly<Record<GitFile, string>>
}

const GIT_FILES = ["objects", "index", "info/exclude", "info/attributes"] as const
type GitFile = (typeof GIT_FILES)[number]

const EMPTY_TREE: Readonly<Record<string, string>> = {
  sha1: "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
  sha256: "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321",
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

export const inside = (child: string, parent: string) => {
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

const emptyBare = (dir: string, format: string) =>
  exec(dir, ["init", "--quiet", "--bare", "--template=", `--object-format=${format}`, dir])

// Git reads alternates as one path per line unless the entry is quoted.
const alternate = (objects: string) =>
  `"${objects.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n")}"\n`

// A fresh, empty bare Git directory that reads only these object stores. Made for each open, so nothing left behind by
// an earlier review can change what this one reads. It holds no refs and no objects of its own.
const isolated = (stores: readonly string[], format: string, avoid: readonly string[]) => {
  const dir = mkdtempSync(path.join(privateRoot(avoid), "git-"))
  opened.add(dir)
  emptyBare(dir, format)
  mkdirSync(path.join(dir, "objects", "info"), { recursive: true })
  writeFileSync(path.join(dir, "objects", "info", "alternates"), stores.map(alternate).join(""))
  return dir
}

// Lets the reads see another snapshot's objects too, for comparing two snapshots.
const readAlso = (repo: Repo, store: string) =>
  writeFileSync(path.join(repo.gitDir, "objects", "info", "alternates"), alternate(path.join(store, "objects")), {
    flag: "a",
  })

// Values `git rev-parse` prints one per line. A repository path holding a newline cannot be told apart, so it is
// refused rather than misread.
const revParse = (cwd: string, env: Record<string, string>, args: readonly string[], count: number) => {
  const values = exec(cwd, ["rev-parse", ...args], env)
    .replace(/\n$/u, "")
    .split("\n")
  if (values.length !== count) {
    throw new GitError("The repository's path contains a line break, which the reviewer cannot handle.")
  }
  return values
}

// Reads where the repository lives. These are the only commands that run against the repository itself, and none of
// them reads the index, the working tree or a setting that runs a program.
// Binds to the repository's own Git directory. Every later turn reopens from that directory with GIT_DIR set, so a
// core.worktree setting cannot send it to another repository.
const bind = (root: string, repoDir: string, store?: string): Repo => {
  // One process for every location, since a Git process costs tens of milliseconds on a busy machine.
  const [format = "", ...located] = revParse(
    repoDir,
    { GIT_DIR: repoDir },
    ["--path-format=absolute", "--show-object-format", ...GIT_FILES.flatMap((name) => ["--git-path", name])],
    GIT_FILES.length + 1,
  )
  const paths = Object.fromEntries(GIT_FILES.map((name, at) => [name, located[at] ?? ""])) as Record<GitFile, string>
  const emptyTree = EMPTY_TREE[format]
  if (emptyTree === undefined) {
    throw new GitError(`The repository uses the unsupported object format ${JSON.stringify(format)}.`)
  }
  if (store !== undefined && !existsSync(store)) {
    throw new GitError("This review's snapshot is gone: snapshots are removed after a week. Start a new review.")
  }
  const stores = store === undefined ? [paths.objects] : [paths.objects, path.join(store, "objects")]
  const gitDir = isolated(stores, format, [root, repoDir, path.dirname(paths.objects)])
  return { root, repoDir, gitDir, emptyTree, format, paths }
}

// Finds the repository holding the workspace.
export const openRepo = (workspace: string): Repo => {
  const [root, repoDir] = revParse(workspace, {}, ["--path-format=absolute", "--show-toplevel", "--git-dir"], 2)
  if (!root || !repoDir) {
    throw new GitError("The workspace is not inside a Git work tree")
  }
  return bind(root, repoDir)
}

// Reopens a review's repository on a later turn, with its snapshot's objects when it has one.
export const reopenRepo = (root: string, repoDir: string, store?: string) => bind(root, repoDir, store)

const resolve = (repo: Repo, name: string) =>
  exec(
    repo.root,
    ["rev-parse", "--verify", "--quiet", "--end-of-options", name],
    { GIT_DIR: repo.repoDir },
    [1],
  ).trim() || undefined

// The commit HEAD names, or undefined before the first commit.
export const headCommit = (repo: Repo) => resolve(repo, "HEAD^{commit}")

// The commit a revision names in the repository. ":path" and ":0:path" name index entries and are refused, so the
// index is never read; ":/text" searches commit messages and stays allowed. The name is resolved before peeling, since
// ":/text^{commit}" would search for that whole text.
export const resolveCommit = (repo: Repo, ref: string) => {
  const indexed = ref.startsWith(":") && !ref.startsWith(":/")
  const named = indexed ? undefined : resolve(repo, ref)
  const oid = named && resolve(repo, `${named}^{commit}`)
  if (!oid) {
    throw new GitError(`Cannot resolve ${JSON.stringify(ref)} to a commit`)
  }
  return oid
}

// The merge base of two resolved commits, or undefined when they share no history. The private Git directory has no
// refs and no shallow list, so a shallow clone's missing history fails here instead of yielding a wrong base.
export const mergeBase = (repo: Repo, a: string, b: string) => {
  try {
    return git(repo, ["merge-base", a, b], [1]).trim() || undefined
  } catch (error) {
    const reason = error instanceof Error ? error.message : "git failed"
    throw new GitError(`Cannot find the merge base: ${reason}. A shallow clone may lack the history; fetch more.`)
  }
}

export const treeOf = (repo: Repo, commit: string) => git(repo, ["rev-parse", `${commit}^{tree}`]).trim()

// Settings that change what `git add -A` stores, from the repository's, the user's and the system configuration.
// Reading a value runs nothing. Each one is passed to the snapshot explicitly, since it reads no configuration itself.
const SNAPSHOT_SETTINGS = new Set([
  "core.filemode",
  "core.trustctime",
  "core.checkstat",
  "core.autocrlf",
  "core.safecrlf",
  "core.eol",
  "core.ignorecase",
  "core.precomposeunicode",
  "core.symlinks",
])
const USER_FILES = { "core.excludesfile": "ignore", "core.attributesfile": "attributes" } as const

// A filter driver rewrites content only when it names a command. Git passes bytes through an optional driver with none.
const FILTER_COMMAND = /^filter\.(?<driver>.+)\.(?:clean|process)$/u
const CONFIG_ENV = /^GIT_CONFIG_(?:NOSYSTEM|GLOBAL|SYSTEM|COUNT|(?:KEY|VALUE)_\d+)$/u
// Refuse unknown spellings too: silently snapshotting outside the cone can include unintended files.
const DISABLED = /^(?:false|no|off|0*)$/iu

interface Settings {
  readonly config: readonly string[]
  readonly drivers: ReadonlySet<string>
}

const snapshotSettings = (repo: Repo): Settings => {
  // The one read that sees the user's real configuration, so it needs the real home directories.
  const home = Object.fromEntries(
    [
      "HOME",
      "XDG_CONFIG_HOME",
      "USERPROFILE",
      ...Object.keys(process.env).filter((key) => CONFIG_ENV.test(key)),
    ].flatMap((key) => {
      const value = process.env[key]
      return value === undefined ? [] : [[key, value]]
    }),
  )
  const raw = execFileSync("git", ["--no-pager", "config", "-z", "--get-regexp", "^(core|index|filter)\\."], {
    cwd: repo.root,
    encoding: "utf8",
    maxBuffer: MAX_OUTPUT,
    stdio: ["ignore", "pipe", "ignore"],
    env: { PATH: process.env.PATH ?? "", LC_ALL: "C", GIT_DIR: repo.repoDir, ...home },
  })
  const values = new Map<string, string>()
  const drivers = new Set<string>()
  for (const entry of raw.split("\0").filter(Boolean)) {
    const newline = entry.indexOf("\n")
    // A key written without "=" is printed alone, and means true.
    const key = newline === -1 ? entry : entry.slice(0, newline)
    const value = newline === -1 ? "true" : entry.slice(newline + 1)
    values.set(key, value)
  }
  for (const [key, value] of values) {
    const driver = FILTER_COMMAND.exec(key)?.groups?.driver
    if (driver !== undefined && value !== "") {
      drivers.add(driver)
    }
  }
  if (!["index.sparse", "core.sparsecheckout"].every((key) => DISABLED.test(values.get(key) ?? ""))) {
    throw new GitError("The reviewer cannot snapshot a sparse checkout or sparse index. Review a commit instead.")
  }
  const config = [...values].filter(([key]) => SNAPSHOT_SETTINGS.has(key))
  const xdg = home.XDG_CONFIG_HOME ?? (home.HOME === undefined ? undefined : path.join(home.HOME, ".config"))
  // Git's default user files, used when the setting is absent.
  const fallback = (name: string) => (xdg === undefined ? undefined : path.join(xdg, "git", name))
  for (const [key, name] of Object.entries(USER_FILES)) {
    const configured = values.get(key)
    const file = configured === undefined ? fallback(name) : userPath(repo, configured)
    // Only a regular file: Git would block forever opening a FIFO, and the review with it.
    if (file !== undefined && statSync(file, { throwIfNoEntry: false })?.isFile()) {
      config.push([key, file])
    }
  }
  return {
    config: ["-c", "core.untrackedCache=false", ...config.flatMap(([key, value]) => ["-c", `${key}=${value}`])],
    drivers,
  }
}

// A configured path as Git resolves it: `~` is the home directory, and a relative path is relative to the work tree,
// where Git runs `add`.
const userPath = (repo: Repo, value: string) => {
  if (value === "~" || value.startsWith("~/")) {
    const home = process.env.HOME
    return home === undefined ? undefined : path.join(home, value.slice(1))
  }
  return path.resolve(repo.root, value)
}

// Only a regular file. A FIFO would block the copy forever.
const copyIfPresent = (from: string, to: string) => {
  if (statSync(from, { throwIfNoEntry: false })?.isFile()) {
    copyFileSync(from, to)
  }
}

// Removes what a killed process left behind: read directories live for one tool call, and snapshots until their review
// finishes. shortcut: a review resumed after a week finds its snapshot gone and must start again; raise the limit if
// that bites.
const HOUR_MS = 60 * 60 * 1000
const STALE_AFTER_MS: Readonly<Record<string, number>> = { "git-": HOUR_MS, "snapshot-": 7 * 24 * HOUR_MS }
const pruneStale = (root: string) => {
  for (const name of readdirSync(root)) {
    const limit = STALE_AFTER_MS[name.slice(0, name.indexOf("-") + 1)]
    const dir = path.join(root, name)
    if (limit !== undefined && Date.now() - (statSync(dir, { throwIfNoEntry: false })?.mtimeMs ?? Date.now()) > limit) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

// uncommitted: what `git add -A` would record. staged: the index as it stands.
export type SnapshotKind = "uncommitted" | "staged"

export interface Snapshotted {
  readonly tree: string
  // A private Git directory holding every object the snapshot names that is not committed. Kept until the review
  // finishes, so a later turn can read a staged file the user has since replaced and pruned.
  readonly store: string
  // Changed files a filter driver (Git LFS, git-crypt) would rewrite. They keep their staged version, and their working
  // copy's id, so a later edit to one shows up as drift.
  readonly excluded: Readonly<Record<string, string>>
  // Working-copy files left out because their names look like credentials.
  readonly withheld: readonly string[]
  // Ordinary paths renamed on disk into a withheld name, source -> destination.
  readonly renamedInto: Readonly<Record<string, string>>
}

// Copies two kinds of indexed blob from the real store into the snapshot's own: those no commit holds, which a later
// turn must read after the author may have replaced and pruned them, and those of files modified in the work tree,
// which Git reads for `text=auto` to keep CRLF in a file staged with it. Both are only the change, not the repository;
// committed blobs stay readable through alternates. A pack is written, so no real object's time is refreshed. Objects
// the real store lacks (a partial clone) are skipped.
const seedChanged = (
  repo: Repo,
  store: string,
  config: readonly string[],
  head: string | undefined,
  skip: ReadonlySet<string>,
) => {
  const env = { GIT_DIR: store, GIT_WORK_TREE: repo.root }
  const modified = new Set(
    exec(repo.root, [...config, "ls-files", "-m", "-z"], env)
      .split("\0")
      .filter(Boolean),
  )
  const committed = new Set(
    head === undefined
      ? []
      : git(repo, ["ls-tree", "-r", "-z", head])
          .split("\0")
          .map((entry) => entry.split(" ")[2]?.split("\t")[0]),
  )
  const oids = new Set<string>()
  // Each entry is "<mode> <oid> <stage>\t<path>", and a path may itself contain tabs.
  for (const entry of exec(repo.root, [...config, "ls-files", "-s", "-z"], env).split("\0")) {
    const tab = entry.indexOf("\t")
    const [mode, oid] = entry.slice(0, tab).split(" ")
    const file = entry.slice(tab + 1)
    if (
      tab > 0 &&
      mode !== "160000" &&
      oid &&
      !skip.has(file) &&
      credentialReason(file) === undefined &&
      (!committed.has(oid) || modified.has(file))
    ) {
      oids.add(oid)
    }
  }
  if (oids.size === 0) {
    return
  }
  // Piped from one process to the other, so a large staged file never sits whole in this process's memory.
  const script = 'git pack-objects --stdout -q --missing=allow-any | GIT_DIR="$1" git index-pack --stdin >/dev/null'
  execFileSync("sh", ["-c", script, "sh", store], {
    cwd: repo.gitDir,
    input: `${[...oids].join("\n")}\n`,
    stdio: ["pipe", "ignore", "pipe"],
    env: cleanEnv({ GIT_DIR: repo.gitDir }),
  })
}

// The entry on disk, or undefined for anything gone, including a file whose parent directory became a file (ENOTDIR).
const entryAt = (file: string) => {
  try {
    return lstatSync(file)
  } catch {
    return undefined
  }
}

// A source renamed on disk into a withheld name is staged as a bare deletion, so Git cannot pair the two names in
// the snapshot. Against a scratch copy of the index from before `add -A`, an intent-to-add entry for the untracked
// destination lets `git diff -M HEAD` recognize the rename without storing its content, even when its deletion is
// already staged. Returns source -> destination.
const renamesInto = (
  repo: Repo,
  store: string,
  config: readonly string[],
  env: Record<string, string>,
  withheld: readonly string[],
  head: string | undefined,
): Readonly<Record<string, string>> => {
  const renamedInto: Record<string, string> = Object.create(null)
  if (head === undefined) {
    return renamedInto
  }
  const scratch = path.join(store, "index.renames")
  const alternates = path.join(store, "objects", "info", "alternates")
  copyIfPresent(path.join(store, "index"), scratch)
  try {
    const scoped = { ...env, GIT_INDEX_FILE: scratch }
    const tracked =
      withheld.length === 0
        ? new Set<string>()
        : new Set(
            exec(repo.root, [...literal, "ls-files", "-z", "--", ...withheld], scoped)
              .split("\0")
              .filter(Boolean),
          )
    // A tracked withheld path is already in the index and may have no blob in this store.
    const untracked = withheld.filter((file) => !tracked.has(file))
    // Ignored credential files never enter the snapshot, so they are absent from `withheld`. Probe them as rename
    // destinations too. --directory collapses a wholly ignored directory, such as node_modules, into one entry.
    const ignored = exec(
      repo.root,
      [...config, "ls-files", "-z", "-o", "-i", "--exclude-standard", "--directory"],
      scoped,
    )
      .split("\0")
      .filter((file) => {
        if (file === "" || file.endsWith("/") || credentialReason(file) === undefined) {
          return false
        }
        const entry = entryAt(path.join(repo.root, file))
        return entry !== undefined && !entry.isDirectory()
      })
    const destinations = new Set([...untracked, ...ignored])
    if (destinations.size === 0) {
      return renamedInto
    }
    exec(
      repo.root,
      [...config, "add", "-N", "-f", "--pathspec-from-file=-", "--pathspec-file-nul"],
      scoped,
      [],
      `${[...destinations].map((file) => `:(literal,top)${file}`).join("\0")}\0`,
    )
    // The source blob lives in the repository's own objects, and HEAD's tree names a source whose deletion is already
    // staged. The alternate lets diff read both without copying either into this store.
    writeFileSync(alternates, alternate(repo.paths.objects))
    const excludes = tracked.size === 0 ? [] : ["--", ...[...tracked].map((file) => `:(top,literal,exclude)${file}`)]
    const statuses = exec(
      repo.root,
      [...config, "diff", "--no-ext-diff", "--no-textconv", "-M", "--name-status", "-z", head, ...excludes],
      scoped,
    ).split("\0")
    for (let at = 0; at < statuses.length - 1;) {
      const status = statuses[at]?.[0]
      const [from = "", to = ""] = statuses.slice(at + 1, at + 3)
      if (status === "R" && destinations.has(to)) {
        renamedInto[from] = to
      }
      at += status === "R" || status === "C" ? 3 : 2
    }
  } finally {
    rmSync(alternates, { force: true })
    rmSync(scratch, { force: true })
  }
  return renamedInto
}

// The tree `git add -A` (uncommitted) or `git write-tree` (staged) would record, without touching the repository. It
// runs in a private Git directory holding a copy of the index and no configuration, so no hook, filter or fsmonitor
// runs. The real object store is not reachable during the add: Git refreshes the time of any object it would write
// that already exists, so the snapshot writes every object into its own store, and the tree may name committed
// objects it lacks.
export const snapshot = (repo: Repo, kind: SnapshotKind): Snapshotted => {
  const { config, drivers } = snapshotSettings(repo)
  const root = privateRoot([repo.root, repo.repoDir])
  pruneStale(root)
  const store = mkdtempSync(path.join(root, "snapshot-"))
  opened.add(store)
  emptyBare(store, repo.format)
  mkdirSync(path.join(store, "info"), { recursive: true })
  const { index } = repo.paths
  const copy = path.join(store, "index")
  copyIfPresent(index, copy)
  if (existsSync(copy)) {
    // Preserve Git's racy-entry cutoff. Backdating can make Git renormalize unchanged files.
    const seconds = statSync(index).mtimeMs / 1000
    utimesSync(copy, seconds, seconds)
    // A split index names its shared part, which lives beside it.
    for (const name of readdirSync(path.dirname(index))) {
      if (name.startsWith("sharedindex.")) {
        copyIfPresent(path.join(path.dirname(index), name), path.join(store, name))
      }
    }
  }
  for (const name of ["info/exclude", "info/attributes"] as const) {
    copyIfPresent(repo.paths[name], path.join(store, name))
  }
  const env = { GIT_DIR: store, GIT_WORK_TREE: repo.root }
  // No prototype, so a file named "__proto__" is an entry like any other.
  const excluded: Record<string, string> = Object.create(null)
  const candidates =
    kind === "uncommitted"
      ? exec(repo.root, [...config, "ls-files", "-z", "-m", "-o", "--exclude-standard"], env)
          .split("\0")
          .filter(Boolean)
      : []
  // Only a file or symlink holds sensitive bytes. A deleted one is recorded as a deletion, which rename detection then
  // pairs so withhold() withholds both names. A directory that replaced one is added, and its own credential-named
  // files are candidates in their own right.
  const withheld = candidates
    .filter((file) => {
      const entry = entryAt(path.join(repo.root, file))
      return credentialReason(file) !== undefined && entry !== undefined && !entry.isDirectory()
    })
    .toSorted()
  const head = headCommit(repo)
  const renamedInto =
    kind === "uncommitted" ? renamesInto(repo, store, config, env, withheld, head) : Object.create(null)
  // A rename source is deleted from the snapshot, so add -A never reads its blob and the secret stays out of the store.
  seedChanged(repo, store, config, head, new Set(Object.keys(renamedInto)))
  if (kind === "uncommitted") {
    // Git filters only a regular file's bytes. A deletion, a symlink (its target text is stored) and a directory that
    // replaced a file (its contents are added) are recorded as `git add -A` records them.
    const regular = candidates.filter((file) => entryAt(path.join(repo.root, file))?.isFile())
    const attributes = exec(
      repo.root,
      [...config, "check-attr", "-z", "--stdin", "filter"],
      env,
      [],
      regular.join("\0"),
    ).split("\0")
    for (let at = 0; at + 2 < attributes.length; at += 3) {
      const file = attributes[at] ?? ""
      if (drivers.has(attributes[at + 2] ?? "") && !Object.hasOwn(excluded, file)) {
        // The raw bytes' id, read without filtering or storing, so a later edit shows as drift.
        excluded[file] = exec(repo.root, ["hash-object", "--no-filters", "--", file], env).trim()
      }
    }
    const pathspecs = [
      ":/",
      ...[...new Set([...Object.keys(excluded), ...withheld])].map((file) => `:(exclude,literal,top)${file}`),
    ]
    exec(
      repo.root,
      [...config, "add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"],
      env,
      [],
      `${pathspecs.join("\0")}\0`,
    )
  }
  const tree = exec(repo.root, [...config, "write-tree", "--missing-ok"], env).trim()
  // The index copy holds the user's file metadata and is not needed to read the snapshot.
  rmSync(path.join(store, "index"), { force: true })
  return { tree, store, excluded, withheld, renamedInto }
}

// A snapshot is removed with the tool call's other private directories unless the review keeps it.
export const keep = (store: string) => opened.delete(store)

// Files that differ between the snapshot a review started from and the state of the repository now.
const compareSnapshot = (repo: Repo, kind: SnapshotKind, then: Pick<Snapshotted, "tree" | "excluded">) => {
  const now = snapshot(repo, kind)
  const filtered = [...new Set([...Object.keys(then.excluded), ...Object.keys(now.excluded)])].filter(
    (file) => then.excluded[file] !== now.excluded[file],
  )
  if (now.tree !== then.tree) {
    readAlso(repo, now.store)
  }
  const changed =
    now.tree === then.tree
      ? []
      : git(repo, ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z", then.tree, now.tree])
          .split("\0")
          .filter(Boolean)
  return [...new Set([...changed, ...filtered])].toSorted()
}

export const drift = (repo: Repo, kind: SnapshotKind, then: Pick<Snapshotted, "tree" | "excluded">) => {
  try {
    return compareSnapshot(repo, kind, then)
  } catch {
    // A missing checkout or an edit Git refuses to stage leaves the frozen review valid.
    return null
  }
}

export const removeSnapshot = (store: string) => rmSync(store, { recursive: true, force: true })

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
// descendants, so those not requested and those withheld are excluded. A gitlink is not a directory to Git, so the
// exclude spares it.
export const diff = (
  repo: Repo,
  base: string,
  head: string,
  files: readonly string[],
  withheld: readonly string[] = [],
) =>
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
    // Only beneath a requested path: a withheld file can show only there, and its exclude would also hide any
    // readable descendants it has as a directory in the other version.
    ...withheld
      .filter((file) => files.some((other) => file.startsWith(`${other}/`)))
      .map((file) => `:(top,literal,exclude)${file}`),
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
export const grep = (
  repo: Repo,
  tree: string,
  pattern: string,
  paths: readonly string[],
): readonly { readonly file: string; readonly line: string }[] => {
  const output = git(
    repo,
    ["-c", "core.quotePath=false", "grep", "-z", "-n", "-I", "--no-color", "-E", "-e", pattern, tree, "--", ...paths],
    [1],
  )
  const matches: { readonly file: string; readonly line: string }[] = []
  let at = 0
  while (at < output.length) {
    // Each match is "<tree>:<path>\0<line number>\0<text>\n"; a path may contain a newline, and the last record may
    // have no trailing newline.
    const pathEnd = output.indexOf("\0", at)
    if (pathEnd === -1) {
      break
    }
    const numberEnd = output.indexOf("\0", pathEnd + 1)
    if (numberEnd === -1) {
      break
    }
    const newline = output.indexOf("\n", numberEnd + 1)
    const textEnd = newline === -1 ? output.length : newline
    const file = output.slice(at + tree.length + 1, pathEnd)
    const number = output.slice(pathEnd + 1, numberEnd)
    const text = output.slice(numberEnd + 1, textEnd)
    matches.push({ file, line: `${file}:${number}:${text}` })
    at = newline === -1 ? output.length : newline + 1
  }
  return matches
}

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
