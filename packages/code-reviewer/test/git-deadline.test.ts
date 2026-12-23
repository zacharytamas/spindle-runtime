import { execFileSync, spawnSync } from "node:child_process"
import { closeSync, constants, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import type { ThreadState } from "@standardagents/spec"
import { afterEach, expect, test, vi } from "vitest"
import {
  blob,
  closeAll,
  drift,
  headCommit,
  mergeBase,
  openRepo,
  reopenRepo,
  resolveCommit,
  snapshot,
} from "#code-reviewer/git.ts"
import { GitCancelledError, GitError, withGitBudget } from "#code-reviewer/subprocess.ts"
import { repository, reviewer } from "#code-reviewer/test/fixture.ts"
import { guarded } from "#code-reviewer/workflow.ts"

const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim()
const fakeDirs: string[] = []

afterEach(() => {
  for (const dir of fakeDirs.splice(0)) {
    for (const pid of readPids(dir)) {
      try {
        process.kill(pid, "SIGKILL")
      } catch {
        // Already gone; a surviving helper fails the test's own pid check.
      }
    }
    rmSync(dir, { recursive: true, force: true })
  }
  closeAll()
})

const readLines = (file: string) => {
  try {
    return readFileSync(file, "utf8").split("\n").filter(Boolean)
  } catch {
    return []
  }
}

const readPids = (dir: string) => readLines(path.join(dir, "pids")).map(Number)

const fakeGit = (mode: "hang" | "linger" | "flood", target: string) => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "reviewer-fake-git-")))
  fakeDirs.push(dir)
  const branch = {
    hang: `echo $$ >> "${dir}/pids"
  sleep 600 &
  echo $! >> "${dir}/pids"
  wait`,
    linger: `sleep 600 </dev/null >/dev/null 2>&1 &
  echo $! >> "${dir}/pids"`,
    flood: `head -c 70000000 /dev/zero
  exit 0`,
  }[mode]
  const script = `#!/bin/sh
sub= skip=
for arg do
  if [ -n "$skip" ]; then skip=; continue; fi
  case $arg in -c|-C) skip=1 ;; -*) ;; *) sub=$arg; break ;; esac
done
echo "$sub" >> "${dir}/calls"
if [ "$sub" = "${target}" ]; then
  ${branch}
fi
exec "${realGit}" "$@"
`
  writeFileSync(path.join(dir, "git"), script, { mode: 0o755 })
  vi.stubEnv("PATH", `${dir}${path.delimiter}${process.env.PATH ?? ""}`)
  return { dir, calls: () => readLines(path.join(dir, "calls")), pids: () => readPids(dir) }
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
  } catch (error) {
    return !(error instanceof Error && "code" in error && error.code === "ESRCH")
  }
  const stat = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" })
  // A zombie has exited; ps can show it briefly before its reaper collects it.
  return stat.status === 0 && !stat.stdout.trim().startsWith("Z")
}

const waitForPidsGone = async (pids: readonly number[]) => {
  const deadline = performance.now() + 3000
  let remaining = pids.filter(alive)
  while (remaining.length > 0 && performance.now() < deadline) {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 25)
    })
    remaining = remaining.filter(alive)
  }
  return remaining
}

const rejection = async (call: () => unknown | Promise<unknown>) => {
  try {
    await call()
  } catch (error) {
    return error
  }
  throw new Error("Expected the call to reject")
}

const gitFailure = async (call: () => unknown | Promise<unknown>) => {
  const error = await rejection(call)
  expect(error).toBeInstanceOf(GitError)
  return error as GitError
}

const timeoutPattern = (subcommand: string) => new RegExp(`git ${subcommand} did not finish within 0\\.5 seconds`, "u")

const assertKilled = async (fake: ReturnType<typeof fakeGit>, started: number) => {
  expect(performance.now() - started).toBeLessThan(10_000)
  const pids = fake.pids()
  expect(pids.length).toBeGreaterThan(0)
  await expect(waitForPidsGone(pids)).resolves.toStrictEqual([])
}

const stages = [
  ["discovery", "rev-parse", "discovery"],
  ["config read", "config", "config"],
  ["object inspection", "cat-file", "blob"],
  ["packing", "pack-objects", "packing"],
] as const

const prepareStage = (stage: (typeof stages)[number][2]) => {
  const repo = repository(stage === "packing" ? { "src/average.js": "changed\n" } : {})
  if (stage === "discovery") {
    return () => openRepo(repo.root)
  }
  const opened = openRepo(repo.root)
  if (stage === "config") {
    return () => snapshot(opened, "uncommitted")
  }
  if (stage === "packing") {
    return () => snapshot(opened, "uncommitted")
  }
  const shot = snapshot(opened, "uncommitted")
  return () => blob(opened, shot.tree, "src/average.js")
}

test.each(stages)(
  "times out %s during %s and kills every process it started",
  async (_label, subcommand, stage) => {
    const call = prepareStage(stage)
    const fake = fakeGit("hang", subcommand)
    const started = performance.now()
    const error = await gitFailure(() => withGitBudget(undefined, async () => call(), 500))
    expect(error.message).toMatch(timeoutPattern(subcommand))
    expect(error.message).toMatch(/review a commit instead/iu)
    await assertKilled(fake, started)
  },
  20_000,
)

test("times out inside a worker whose host ends the group, and leaves the helper to that host", async () => {
  vi.stubEnv("SPINDLE_WORKER_GROUP", String(process.pid))
  const repo = repository({})
  const fake = fakeGit("hang", "rev-parse")
  const started = performance.now()
  const error = await gitFailure(() => withGitBudget(undefined, async () => openRepo(repo.root), 500))
  expect(error.message).toMatch(timeoutPattern("rev-parse"))
  expect(performance.now() - started).toBeLessThan(10_000)
  const [git = 0, helper = 0] = fake.pids()
  expect([alive(git), alive(helper)]).toStrictEqual([false, true])
}, 20_000)

test("stops a blocked Git command and its helper when the host stops the review", async () => {
  const repo = repository({ "src/average.js": "changed\n" })
  const fake = fakeGit("hang", "ls-files")
  const server = await reviewer(repo.root, [{ name: "inspect_changes" }])
  try {
    void server.review({ changes: "uncommitted" })
    await expect.poll(() => fake.pids().length, { timeout: 15_000 }).toBe(2)
  } finally {
    await server.close()
  }
  await expect(waitForPidsGone(fake.pids())).resolves.toStrictEqual([])
}, 30_000)

test("times out a real Git snapshot blocked on a FIFO .gitignore and leaves no reader", async () => {
  const repo = repository({})
  const opened = openRepo(repo.root)
  const fifo = path.join(repo.root, ".gitignore")
  execFileSync("mkfifo", [fifo])
  const started = performance.now()
  const error = await gitFailure(() => withGitBudget(undefined, async () => snapshot(opened, "uncommitted"), 500))
  expect(error.message).toMatch(timeoutPattern("ls-files"))
  expect(performance.now() - started).toBeLessThan(10_000)
  let probeError: unknown
  try {
    const fd = openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK)
    closeSync(fd)
  } catch (error_) {
    probeError = error_
  }
  expect(probeError).toMatchObject({ code: "ENXIO" })
}, 20_000)

test("shares one budget across Git calls and starts no Git after the timeout", async () => {
  const repo = repository({})
  const fake = fakeGit("hang", "rev-parse")
  const started = performance.now()
  const result = await withGitBudget(
    undefined,
    async () => {
      const first = await gitFailure(() => openRepo(repo.root))
      const callsAfterFirst = fake.calls()
      const secondStarted = performance.now()
      const second = await gitFailure(() => openRepo(repo.root))
      return {
        first,
        second,
        callsAfterFirst,
        callsAfterSecond: fake.calls(),
        secondElapsed: performance.now() - secondStarted,
      }
    },
    500,
  )
  expect(result.first.message).toMatch(timeoutPattern("rev-parse"))
  expect(result.second.message).toMatch(timeoutPattern("rev-parse"))
  expect(result.secondElapsed).toBeLessThan(1000)
  expect(result.callsAfterFirst).toStrictEqual(["rev-parse"])
  expect(result.callsAfterSecond).toStrictEqual(["rev-parse"])
  await assertKilled(fake, started)
}, 20_000)

test("keeps the budget of each overlapping tool call apart", async () => {
  const repo = repository({})
  const spent = Promise.withResolvers<undefined>()
  const finished = Promise.withResolvers<undefined>()
  const short = withGitBudget(
    undefined,
    async () => {
      await spent.promise
      return openRepo(repo.root)
    },
    1,
  )
  const long = withGitBudget(undefined, async () => {
    await new Promise((resolve) => {
      setTimeout(resolve, 20)
    })
    spent.resolve(undefined)
    await finished.promise
    return openRepo(repo.root)
  })
  await expect(short).rejects.toThrow(/did not finish within 0\.001 seconds/u)
  finished.resolve(undefined)
  await expect(long).resolves.toMatchObject({ root: repo.root })
}, 20_000)

test("rejects a Git call with GitCancelledError without starting Git when already aborted", async () => {
  const repo = repository({})
  const fake = fakeGit("hang", "rev-parse")
  const started = performance.now()
  const error = await rejection(() => withGitBudget(AbortSignal.abort(), async () => openRepo(repo.root), 500))
  expect(error).toBeInstanceOf(GitError)
  expect(error).toBeInstanceOf(GitCancelledError)
  expect(fake.calls()).toStrictEqual([])
  expect(performance.now() - started).toBeLessThan(10_000)
}, 20_000)

test("drift returns null on timeout and rethrows GitCancelledError when cancelled", async () => {
  const repo = repository({ "src/average.js": "edited\n" })
  const opened = openRepo(repo.root)
  const shot = snapshot(opened, "uncommitted")
  const then = { tree: shot.tree, excluded: shot.excluded }
  const fake = fakeGit("hang", "add")
  const started = performance.now()
  // Real Git commands run before add, and a slow machine can spend a small budget on those alone.
  const result = await withGitBudget(undefined, async () => drift(opened, "uncommitted", then), 3000)
  expect(result).toBeNull()
  await assertKilled(fake, started)
  const callsBefore = fake.calls()
  const controller = new AbortController()
  const error = await rejection(() =>
    withGitBudget(
      controller.signal,
      async () => {
        controller.abort()
        return drift(opened, "uncommitted", then)
      },
      500,
    ),
  )
  expect(error).toBeInstanceOf(GitCancelledError)
  expect(fake.calls()).toStrictEqual(callsBefore)
}, 20_000)

test("rejects Git output larger than 64 MiB quickly", async () => {
  const repo = repository({})
  const opened = openRepo(repo.root)
  const shot = snapshot(opened, "uncommitted")
  fakeGit("flood", "cat-file")
  const started = performance.now()
  const error = await gitFailure(() => withGitBudget(undefined, async () => blob(opened, shot.tree, "src/average.js")))
  expect(error.message).toMatch(/more than 64 MiB/u)
  expect(performance.now() - started).toBeLessThan(10_000)
}, 20_000)

test("kills a helper process left behind by a successful Git call", async () => {
  const repo = repository({})
  const fake = fakeGit("linger", "rev-parse")
  const started = performance.now()
  const opened = await withGitBudget(undefined, async () => openRepo(repo.root))
  expect(opened.root).toBe(repo.root)
  await assertKilled(fake, started)
}, 20_000)

test("mergeBase keeps cancellation distinct from missing history", async () => {
  const repo = repository({})
  const opened = openRepo(repo.root)
  const head = resolveCommit(opened, "HEAD")
  const error = await rejection(() =>
    withGitBudget(AbortSignal.abort(), async () => mergeBase(opened, head, head), 500),
  )
  expect(error).toBeInstanceOf(GitCancelledError)
}, 20_000)

test("mergeBase keeps a timeout distinct from missing history", async () => {
  const repo = repository({})
  const opened = openRepo(repo.root)
  const head = resolveCommit(opened, "HEAD")
  const fake = fakeGit("hang", "merge-base")
  const started = performance.now()
  const error = await gitFailure(() => withGitBudget(undefined, async () => mergeBase(opened, head, head), 500))
  expect(error.message).toMatch(timeoutPattern("merge-base"))
  expect(error.message).not.toMatch(/shallow clone/u)
  await assertKilled(fake, started)
}, 20_000)

const missingPaths = [
  [
    "a removed checkout",
    () => {
      const repo = repository({})
      const opened = openRepo(repo.root)
      rmSync(repo.root, { recursive: true, force: true })
      return () => headCommit(opened)
    },
    /no longer exists/u,
  ],
  [
    "Git absent from PATH",
    () => {
      const repo = repository({})
      const empty = realpathSync(mkdtempSync(path.join(tmpdir(), "reviewer-empty-path-")))
      fakeDirs.push(empty)
      vi.stubEnv("PATH", empty)
      return () => openRepo(repo.root)
    },
    /Git is not installed or not on PATH/u,
  ],
] as const

test.each(missingPaths)("reports ENOENT for %s", async (_label, prepare, pattern) => {
  const call = prepare()
  const error = await gitFailure(() => call())
  expect(error.message).toMatch(pattern)
})

test("guarded installs the budget and forwards the tool's abort signal", async () => {
  const repo = repository({})
  const fake = fakeGit("hang", "rev-parse")
  const state = { execution: { abortSignal: AbortSignal.abort() } } as unknown as ThreadState
  const result = await guarded(async () => {
    openRepo(repo.root)
    return "unreachable"
  })(state, {})
  expect(result).toMatchObject({ status: "error" })
  expect(result.error).toMatch(/cancelled/u)
  expect(result.result).toBe(result.error)
  expect(fake.calls()).toStrictEqual([])
}, 20_000)

test("guarded runs a tool with a live abort signal", async () => {
  const repo = repository({})
  const state = { execution: { abortSignal: new AbortController().signal } } as unknown as ThreadState
  const result = await guarded(async () => openRepo(repo.root).root)(state, {})
  expect(result).toStrictEqual({ status: "success", result: repo.root })
}, 20_000)

test("snapshots and reads a staged new file inside a budget", async () => {
  const repo = repository({})
  repo.write("src/new.js", "new\n")
  repo.git("add", "src/new.js")
  const opened = openRepo(repo.root)
  const plain = snapshot(opened, "uncommitted")
  const plainContent = blob(reopenRepo(opened.root, opened.repoDir, plain.store), plain.tree, "src/new.js")
  const within = await withGitBudget(undefined, async () => {
    const shot = snapshot(opened, "uncommitted")
    const reopened = reopenRepo(opened.root, opened.repoDir, shot.store)
    return { tree: shot.tree, content: blob(reopened, shot.tree, "src/new.js") }
  })
  expect(within.tree).toBe(plain.tree)
  expect(within.content).toBe(plainContent)
  expect(plainContent).toBe("new\n")
}, 20_000)
