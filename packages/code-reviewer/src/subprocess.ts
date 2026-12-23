import { AsyncLocalStorage } from "node:async_hooks"
import { spawnSync } from "node:child_process"
import type { SpawnSyncOptionsWithBufferEncoding } from "node:child_process"
import { existsSync } from "node:fs"

export class GitError extends Error {
  override name = "GitError"
}

// Git itself ran and exited non-zero; supervision failures are not this.
export class GitExitError extends GitError {
  override name = "GitExitError"
}

// The caller stopped the work, so it is never read as "Git could not compare".
export class GitCancelledError extends GitError {
  override name = "GitCancelledError"
}

const GIT_BUDGET_MS = 120_000
const MAX_OUTPUT = 64 * 1024 * 1024

// One deadline shared by every Git process a tool call starts, and the call's abort signal.
interface Budget {
  readonly deadline: number
  readonly ms: number
  readonly signal: AbortSignal | undefined
}

// Async-local, so tool calls that overlap in one worker never see each other's budget.
const budgets = new AsyncLocalStorage<Budget>()

export const withGitBudget = <A>(signal: AbortSignal | undefined, run: () => Promise<A>, ms = GIT_BUDGET_MS) =>
  budgets.run({ deadline: performance.now() + ms, ms, signal }, run)

export interface GitCommand {
  readonly cwd: string
  readonly args: readonly string[]
  // The complete environment, passed as is.
  readonly env: Record<string, string>
  readonly input?: string
  // Non-zero exit statuses whose stdout is returned.
  readonly allowed?: readonly number[]
  // Reads of the user's own config: stderr is ignored and never put in an error.
  readonly quiet?: boolean
}

// Git's subcommand is the first argument that is not an option or an option's value.
const subcommand = (args: readonly string[]) => {
  let value = false
  for (const arg of args) {
    if (value) {
      value = false
    } else if (arg === "-c" || arg === "-C") {
      value = true
    } else if (!arg.startsWith("-")) {
      return arg
    }
  }
  return ""
}

// Git can start helper processes, and spawnSync's timeout kills only Git itself. So Git leads its own group, unless
// Spindle ends this process's whole group with the call. There a group of its own would hide Git from that stop, and
// a helper that outlives its Git command ends with the call instead.
const ownsGroup = () => process.platform !== "win32" && process.env.SPINDLE_WORKER_GROUP !== String(process.pid)

const killGroup = (pid: number | undefined) => {
  if (ownsGroup() && typeof pid === "number" && pid > 0) {
    try {
      process.kill(-pid, "SIGKILL")
    } catch {
      // The group is already gone.
    }
  }
}

const timeout = (name: string, ms: number) => {
  const seconds = Number((ms / 1000).toFixed(3))
  return new GitError(
    `git ${name} did not finish within ${seconds} seconds, so the reviewer stopped it. Processes it started stop now or when this call ends. A very large repository, a slow or network file system, or a FIFO or other special file in the work tree can stall Git. Retry once the file system responds, or review a commit instead.`,
  )
}

interface Failure {
  readonly code?: string
  readonly message: string
}

const failureError = (name: string, ms: number, failure: Failure, cwd: string) => {
  if (failure.code === "ETIMEDOUT") {
    return timeout(name, ms)
  }
  if (failure.code === "ENOBUFS") {
    return new GitError(
      `git ${name} printed more than 64 MiB, so the reviewer stopped it. Ask for fewer files or a narrower search.`,
    )
  }
  if (failure.code === "ENOENT") {
    if (existsSync(cwd)) {
      return new GitError("Git is not installed or not on PATH.")
    }
    return new GitError(`The directory ${cwd} no longer exists, so Git cannot run there.`)
  }
  return new GitError(failure.message)
}

// Node supports `detached` for spawnSync, though its type declarations omit it from SpawnSyncOptions.
type SpawnOptions = SpawnSyncOptionsWithBufferEncoding & { readonly detached: boolean }

export const runGit = (command: GitCommand): Buffer => {
  const { cwd, args, env, input, allowed = [], quiet = false } = command
  const name = subcommand(args)
  const current = budgets.getStore()
  if (current?.signal?.aborted) {
    throw new GitCancelledError("The review was cancelled, so the reviewer started no further Git command.")
  }
  const remaining = current === undefined ? GIT_BUDGET_MS : current.deadline - performance.now()
  const budget = current?.ms ?? GIT_BUDGET_MS
  if (remaining <= 0) {
    throw timeout(name, budget)
  }
  const options: SpawnOptions = {
    cwd,
    env,
    maxBuffer: MAX_OUTPUT,
    timeout: Math.ceil(remaining),
    killSignal: "SIGKILL",
    detached: ownsGroup(),
    windowsHide: true,
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", quiet ? "ignore" : "pipe"],
    ...(input === undefined ? {} : { input }),
  }
  const result = spawnSync("git", [...args], options)
  killGroup(result.pid)
  const failure: Failure | undefined = result.error
  if (failure) {
    throw failureError(name, budget, failure, cwd)
  }
  if (result.status === 0 || (result.status !== null && allowed.includes(result.status))) {
    return result.stdout
  }
  const stderr = quiet ? "" : result.stderr.toString("utf8").trim()
  const stopped = result.signal
    ? `git ${name} was stopped by ${result.signal}`
    : `git ${name} exited with status ${result.status}`
  throw new GitExitError(stderr || stopped)
}
