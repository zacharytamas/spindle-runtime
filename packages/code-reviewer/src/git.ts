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
// --ignore-submodules=none: otherwise Git reads the real index to look up each submodule's ignore setting, and an
// "ignore = all" there would hide a submodule's commit change.
const DIFF_FLAGS = ["--no-ext-diff", "--no-textconv", "--no-color", "--find-renames", "--ignore-submodules=none"]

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
  // Otherwise a submodule's diff runs inside it, under its own diff and textconv settings.
  "diff.submodule=short",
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
  // Environment that disables every filter the repository configures, so no Git command runs a project program.
  // Passed as GIT_CONFIG_* variables because a driver name may contain "=", which `-c` would split on.
  readonly noFilters: Readonly<Record<string, string>>
  // The names of those filters.
  readonly filters: readonly string[]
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
  // A partial clone would otherwise fetch a missing object from its configured remote. Git 2.45 honors the first;
  // older versions refuse every transport through the second, which repository config cannot widen.
  GIT_NO_LAZY_FETCH: "1",
  GIT_ALLOW_PROTOCOL: "none",
  // A replace ref would show other bytes than the ones reviewed.
  GIT_NO_REPLACE_OBJECTS: "1",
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
  exec(repo.root, args, { ...repo.noFilters, ...storeEnv(repo), ...env }, allowed)

// Paths the model names are literal: ":(top)x" or "*.ts" means that exact file.
const literal = ["--literal-pathspecs"]

const FILTER = /^filter\.(?<name>.+)\.(?:clean|process)$/u

// A temporary directory only this user can enter. Another local user could otherwise create it first, or a link in its
// place, and plant objects the review would read as the snapshot.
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
  const filters = [
    ...new Set(
      exec(root, ["config", "--name-only", "--get-regexp", String.raw`^filter\..*\.(clean|process)$`], {}, [1])
        .split("\n")
        .flatMap((key) => FILTER.exec(key)?.groups?.name ?? []),
    ),
  ]
  const settings = filters.flatMap((name) =>
    ["clean", "process", "required"].map((key) => [`filter.${name}.${key}`, key === "required" ? "false" : ""]),
  )
  const noFilters = Object.fromEntries([
    ["GIT_CONFIG_COUNT", String(settings.length)],
    ...settings.flatMap(([key, value], at) => [
      [`GIT_CONFIG_KEY_${at}`, key],
      [`GIT_CONFIG_VALUE_${at}`, value],
    ]),
  ])
  // shortcut: snapshot objects live in the OS temporary directory, so clearing it mid-interview loses the snapshot.
  // Move them into an operator-owned state directory if that happens in practice.
  const key = createHash("sha256").update(objects).digest("hex").slice(0, 16)
  const snapshots = path.join(privateRoot(), key, "objects")
  mkdirSync(snapshots, { recursive: true, mode: 0o700 })
  // Hashed in the repository, so it matches its object format (SHA-1 or SHA-256).
  const emptyTree = exec(root, ["hash-object", "-t", "tree", "--stdin"], {}).trim()
  return { root, objects, snapshots, index, format, emptyTree, noFilters, filters }
}

// Files whose attributes name a filter the repository configures. With filters off, their working bytes are not what
// Git would store, so the reviewer reports them as not reviewable rather than as changed.
export const filtered = (repo: Repo, files: readonly string[]) => {
  if (repo.filters.length === 0 || files.length === 0) {
    return []
  }
  const fields = withIndex(repo, (env) =>
    git(repo, [...literal, "check-attr", "-z", "filter", "--", ...files], [], env),
  ).split("\0")
  const hits: string[] = []
  for (let at = 0; at + 2 < fields.length; at += 3) {
    if (repo.filters.includes(fields[at + 2] ?? "")) {
      hits.push(fields[at] ?? "")
    }
  }
  return hits
}

// Undefined when the revision does not exist. A revision like ":path" or ":0:path" names an index entry, and reading the
// real index would refresh a split index's shared file, so the reviewer never resolves one. ":/text" searches commit
// messages and stays allowed.
export const revision = (repo: Repo, rev: string) =>
  rev.startsWith(":") && !rev.startsWith(":/")
    ? undefined
    : git(repo, ["rev-parse", "--verify", "--quiet", "--end-of-options", rev], [1]).trim() || undefined

// The commit a revision names. It is resolved before peeling, since ":/text^{commit}" would search for that whole text.
export const commit = (repo: Repo, ref: string) => {
  const named = revision(repo, ref)
  const oid = named && revision(repo, `${named}^{commit}`)
  if (!oid) {
    throw new GitError(`Cannot resolve ${JSON.stringify(ref)} to a commit`)
  }
  return oid
}

export const mergeBase = (repo: Repo, a: string, b: string) => {
  const oid = git(repo, ["merge-base", "--end-of-options", a, b], [1]).trim()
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

// Whether a tracked path still names a file or link in the work tree, reached through real directories only. A
// directory replaced by a link would otherwise expose the link's target as tracked files.
const isFileOrLink = (root: string, file: string) => {
  try {
    const parts = file.split("/")
    for (let at = 1; at < parts.length; at++) {
      if (!lstatSync(path.join(root, ...parts.slice(0, at))).isDirectory()) {
        return false
      }
    }
    const stat = lstatSync(path.join(root, file))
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

// Copies the indexed blobs of modified tracked files into the private store. Reading them leaves the repository's
// objects untouched, and unpacking into the private store skips any it already holds.
// shortcut: the pack passes through memory, so modified files over 64 MiB in total fail the review. Stream it if needed.
const seedIndexed = (repo: Repo, env: Record<string, string>) => {
  // --stage with --modified would list every entry, so the stage listing is filtered to the modified paths.
  const modified = new Set(git(repo, ["ls-files", "-z", "--modified"], [], env).split("\0").filter(Boolean))
  const oids =
    modified.size === 0
      ? []
      : git(repo, ["ls-files", "-z", "--stage"], [], env)
          .split("\0")
          .flatMap((entry) => {
            const [mode, oid] = entry.split(" ")
            return oid && mode !== "160000" && modified.has(entry.slice(entry.indexOf("\t") + 1)) ? [oid] : []
          })
  if (oids.length === 0) {
    return
  }
  const run = (args: readonly string[], input: string | Buffer, store: Record<string, string>) => {
    try {
      return execFileSync("git", [...READ_ONLY, ...args], {
        cwd: repo.root,
        input,
        maxBuffer: MAX_OUTPUT,
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...baseEnv(), ...repo.noFilters, ...store },
      })
    } catch (error) {
      throw new GitError(error instanceof Error ? error.message : "git failed")
    }
  }
  const pack = run(["pack-objects", "--stdout", "-q"], `${[...new Set(oids)].join("\n")}\n`, storeEnv(repo))
  run(["unpack-objects", "-q"], pack, { GIT_OBJECT_DIRECTORY: repo.snapshots })
}

// One content-addressed tree of the index, or of the whole working tree when `worktree` is set: tracked edits, staged
// changes and untracked files that are not ignored. The real index, its shared files, refs and the object store stay
// untouched, and no hook or filter runs.
export const snapshot = (repo: Repo, worktree: boolean) =>
  withIndex(repo, (env) => {
    if (worktree) {
      // The same tree as `git add --all`. Git refreshes the modification time of an object it finds already stored, so
      // these writes see only the private store, never the repository's objects. Paths whose file became a directory, or
      // the reverse, are removed first so their replacements do not collide.
      const update = (args: readonly string[], paths: string) =>
        exec(
          repo.root,
          ["update-index", "-z", ...args],
          { ...repo.noFilters, ...env, GIT_OBJECT_DIRECTORY: repo.snapshots },
          [],
          paths,
        )
      // Entries marked assume-unchanged hide their edits from --modified. Skip-worktree entries do too, and stay hidden
      // only inside a sparse checkout, where they are absent on purpose.
      const sparse = git(repo, ["config", "--bool", "core.sparseCheckout"], [1]).trim() === "true"
      const hidden = git(repo, ["ls-files", "-v", "-z"], [], env)
        .split("\0")
        .filter((entry) => /^[a-z] /u.test(entry) || (!sparse && entry.startsWith("S ")))
      // update-index applies only the last of these flags to each path, so each bit is cleared in its own pass.
      const paths = hidden.map((entry) => `${entry.slice(2)}\0`).join("")
      update(["--no-assume-unchanged", "--stdin"], paths)
      update(["--no-skip-worktree", "--stdin"], paths)
      // Line-ending conversion reads a file's indexed blob to decide whether to keep its CRLF. Writes cannot see the
      // repository's store, so the blobs of modified files, hidden ones included now, are copied into the private one.
      seedIndexed(repo, env)
      // Each entry is "<tag> <mode> <oid> <stage>\t<path>". Gitlinks are directories by nature, and entries tagged S sit
      // outside a sparse checkout on purpose. Both stay as recorded.
      const gone = git(repo, ["ls-files", "-v", "--stage", "-z"], [], env)
        .split("\0")
        .flatMap((entry) => {
          const [tag = "", mode = ""] = entry.split(" ")
          return entry === "" || mode === "160000" || (sparse && tag.toUpperCase() === "S")
            ? []
            : [entry.slice(entry.indexOf("\t") + 1)]
        })
        .filter((file) => !isFileOrLink(repo.root, file))
      update(["--force-remove", "--stdin"], gone.map((file) => `${file}\0`).join(""))
      // An untracked directory holding its own repository is listed as "name/", which update-index ignores. `git add`
      // records it as a gitlink at its checked-out commit, so the snapshot does the same.
      const listed = git(repo, ["ls-files", "-z", "--modified", "--others", "--exclude-standard"], [], env).split("\0")
      update(
        ["--add", "--replace", "--remove", "--stdin"],
        listed
          .filter((file) => file !== "" && !file.endsWith("/"))
          .map((file) => `${file}\0`)
          .join(""),
      )
      const embedded = listed.flatMap((file) => {
        if (!file.endsWith("/")) {
          return []
        }
        const head = exec(path.join(repo.root, file), ["rev-parse", "--verify", "--quiet", "HEAD"], {}, [1]).trim()
        if (!head) {
          throw new GitError(`${file} is a repository without a commit checked out`)
        }
        return [`160000 ${head}\t${file.slice(0, -1)}\0`]
      })
      update(["--index-info"], embedded.join(""))
    }
    // Trees the repository already holds count as present without being touched, so no existing object is refreshed.
    return exec(repo.root, ["write-tree", "--missing-ok"], {
      ...repo.noFilters,
      ...env,
      GIT_OBJECT_DIRECTORY: repo.snapshots,
    }).trim()
  })

// Checked-out gitlinks in an index, with the commit each records. Entries are "<mode> <oid> <stage>\t<path>".
const gitlinks = (repo: Repo, env: Record<string, string>) =>
  git(repo, ["ls-files", "--stage", "-z"], [], env)
    .split("\0")
    .flatMap((entry) => {
      const [mode, oid = ""] = entry.split(" ")
      const name = entry.slice(entry.indexOf("\t") + 1)
      const dir = path.join(repo.root, name)
      return mode === "160000" && existsSync(path.join(dir, ".git")) ? [{ name, dir, oid }] : []
    })

const moved = (link: { dir: string; oid: string }) => {
  try {
    return exec(link.dir, ["rev-parse", "--verify", "HEAD"], {}).trim() !== link.oid
  } catch (error) {
    if (error instanceof GitError) {
      return true
    }
    throw error
  }
}

// A submodule has edits when its own files changed, when a gitlink inside it moved (staged or not), or when a submodule
// inside it has edits. Each level reads its own private index. `--ignore-submodules=dirty` still reports gitlink commit
// changes, which need only the nested HEAD, but skips the nested work trees, whose status would read and refresh every
// nested index. Those are walked here instead, each through its own private copy.
const submoduleDirty = (dir: string): boolean => {
  try {
    const submodule = openRepo(dir)
    // A broken .git makes Git find the enclosing repository instead, whose walk would reach this path again.
    if (path.resolve(submodule.root) !== path.resolve(dir)) {
      return true
    }
    return withIndex(submodule, (env) => {
      const status = exec(dir, ["status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=dirty"], {
        ...submodule.noFilters,
        ...env,
      })
      return status.trim() !== "" || gitlinks(submodule, env).some((link) => submoduleDirty(link.dir))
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
// A submodule checked out at another commit than the index records is missing from a working-tree snapshot, but not
// from a staged one, which is the index. Names stay in Git's own spelling, so they match the paths the review lists.
export const dirtySubmodules = (repo: Repo, staged = false) =>
  withIndex(repo, (env) => gitlinks(repo, env))
    .filter((link) => (!staged && moved(link)) || submoduleDirty(link.dir))
    .map((link) => link.name)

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

// Exact repository-relative paths, and everything below them, left out of a search.
const excluding = (paths: readonly string[]) => paths.map((file) => `:(top,literal,exclude)${file}`)

// The diff of exactly these files. A path also names its descendants when it was a file in one version and a directory
// in the other, so not-reviewable paths below a requested one are excluded. An exclude covers its own descendants too,
// so only those strictly below a requested path are passed, never an ancestor of one.
export const diff = (repo: Repo, base: string, head: string, files: readonly string[], outside: readonly string[]) =>
  git(repo, [
    "diff",
    ...DIFF_FLAGS,
    base,
    head,
    "--",
    ...files.map((file) => `:(top,literal)${file}`),
    ...excluding(outside.filter((item) => files.some((file) => item.startsWith(`${file}/`)))),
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
  git(repo, ["diff", ...DIFF_FLAGS, "--name-only", "-z", from, to])
    .split("\0")
    .filter(Boolean)
