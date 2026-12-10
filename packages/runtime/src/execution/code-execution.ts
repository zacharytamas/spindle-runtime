import type { CodeExecution, CodeExecutionResult, ThreadState } from "@standardagents/spec"
import { Effect, Function, Latch, Predicate } from "effect"
import { lazyCodeWorker } from "#platform"
import { onChainAbort } from "#runtime/execution/abort-link.ts"
import type { Callback } from "#runtime/execution/callback.ts"
import { openHostBridge } from "#runtime/execution/code-host.ts"
import type { HostBridge } from "#runtime/execution/code-host.ts"
import { encode } from "#runtime/execution/code-marshal.ts"
import type { Bridges } from "#runtime/execution/code-marshal.ts"
import { canonicalEntry } from "#runtime/execution/code-paths.ts"
import {
  DEFAULT_MEMORY_LIMIT_BYTES,
  MAX_ACTIVE_WORKERS,
  MAX_MEMORY_LIMIT_BYTES,
} from "#runtime/execution/code-protocol.ts"
import type {
  CodeWorkerPool,
  CodeWorkerRun,
  RunExecute,
  RunReply,
  RunRequest,
} from "#runtime/execution/code-protocol.ts"
import type { Quiescing } from "#runtime/execution/deletion.ts"
import { isPlain } from "#runtime/execution/redact.ts"
import { InvalidArguments, SerializationError } from "#runtime/store/model.ts"
import type { Chain } from "#runtime/store/model.ts"
import { describeCause, everyIndex } from "#runtime/untrusted.ts"

const OPTION_KEYS = new Set([
  "execute",
  "imports",
  "modules",
  "globals",
  "language",
  "memoryLimitBytes",
  "filename",
  "report",
])
const EXECUTE_KEYS = new Set(["fn", "args"])
const INTERNAL_PREFIX = "__spindle_"
const URL_SCHEME = /^[a-z][a-z\d+.-]*:/iu
// An ECMAScript IdentifierName without escapes.
const IDENTIFIER = /^[$_\p{ID_Start}][$\u200C\u200D\p{ID_Continue}]*$/u
const RESERVED = new Set(
  (
    "await break case catch class const continue debugger default delete do else enum export extends false finally for " +
    "function if implements import in instanceof interface let new null package private protected public return static " +
    "super switch this throw true try typeof var void while with yield arguments eval undefined NaN Infinity"
  ).split(" "),
)

const refuse = (message: string): never => {
  throw new InvalidArguments({ message })
}

const record = (value: unknown, name: string): Record<string, unknown> =>
  Predicate.isObject(value) && !Array.isArray(value) && isPlain(value)
    ? (value as Record<string, unknown>)
    : refuse(`${name} must be a plain object`)

// Each key is read once, so a getter that throws or changes its answer is read the one time.
const fields = (value: Record<string, unknown>, allowed: ReadonlySet<string>, name: string) => {
  const read = new Map<string, unknown>()
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || !allowed.has(key)) {
      refuse(`${name} has an unknown key ${String(key)}`)
    }
    read.set(key as string, value[key as string])
  }
  return read
}

const pathSafe = (text: string) => !text.includes("\0") && !text.includes("\\")

const bareSpecifier = (key: string) =>
  key !== "" &&
  pathSafe(key) &&
  !key.startsWith(".") &&
  !key.startsWith("/") &&
  !key.startsWith(INTERNAL_PREFIX) &&
  !URL_SCHEME.test(key)

// Rule 6: a module key is a path from the graph root, as ./lib/math.ts, with no empty, . or .. segment.
const moduleKey = (key: string) =>
  key.startsWith("./") &&
  pathSafe(key) &&
  everyIndex(key.slice(2).split("/"), (part) => part !== "" && part !== "." && part !== "..")

// Rule 15: each import's exports must be a plain object, whose keys name the module's exports.
const checkImports = (value: unknown, bridges: Bridges): NonNullable<RunRequest["imports"]> => {
  const imports = record(value, "imports")
  // fromEntries keeps a "__proto__" specifier an own key.
  const names = Object.fromEntries(
    Object.entries(imports).map(([key, exports]) => {
      if (!bareSpecifier(key)) {
        refuse(`imports key ${key} must be a bare module specifier`)
      }
      return [key, Object.keys(record(exports, `imports.${key}`))]
    }),
  )
  return { names, values: encode(imports, bridges) }
}

const checkModules = (value: unknown, filename: string) => {
  const entry = canonicalEntry(filename)
  const modules: Record<string, string> = {}
  for (const [key, source] of Object.entries(record(value, "modules"))) {
    if (!moduleKey(key) || key === entry) {
      refuse(`modules key ${key} must be a ./ path inside the module graph that is not the entry file`)
    }
    if (typeof source !== "string") {
      return refuse(`modules.${key} must be a string of source`)
    }
    modules[key] = source
  }
  return modules
}

const checkGlobals = (value: unknown) => {
  const globals = record(value, "globals")
  for (const key of Object.keys(globals)) {
    if (!IDENTIFIER.test(key) || RESERVED.has(key) || key.startsWith(INTERNAL_PREFIX)) {
      refuse(`globals key ${key} must be an identifier`)
    }
  }
  return globals
}

const checkExecute = (value: unknown, bridges: Bridges): RunExecute => {
  if (value === undefined) {
    return { fn: "default" }
  }
  const execute = fields(record(value, "execute"), EXECUTE_KEYS, "execute")
  const { fn = "default", args = [] } = Object.fromEntries(execute)
  if (typeof fn !== "string" || fn === "") {
    return refuse("execute.fn must be a non-empty string")
  }
  if (!Array.isArray(args)) {
    return refuse("execute.args must be an array")
  }
  return { fn, args: encode(args, bridges) }
}

const checkFilename = (value: unknown) => {
  if (value === undefined) {
    return "<runCode>"
  }
  return typeof value === "string" && value !== "" && pathSafe(value)
    ? value
    : refuse("filename must be a non-empty string without NUL or backslash")
}

const checkMemory = (value: unknown) => {
  if (value === undefined) {
    return DEFAULT_MEMORY_LIMIT_BYTES
  }
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? Math.min(value, MAX_MEMORY_LIMIT_BYTES)
    : refuse("memoryLimitBytes must be a positive safe integer")
}

type Admitted = Omit<RunRequest, "ctrl" | "port">

// Rule 18: the sink options.report forwards to, and the request. Values cross as transfers that admission encodes, so a
// getter runs here once and the Worker gets a snapshot.
interface Admission {
  readonly request: Admitted
  readonly sink: ((value: unknown) => unknown) | undefined
}

const checkSink = (value: unknown) => {
  if (value !== undefined && typeof value !== "function") {
    refuse("report must be a function")
  }
  return value as ((value: unknown) => unknown) | undefined
}

const checkOptions = (options: unknown, bridges: Bridges): Admission => {
  const base = { filename: "<runCode>", memoryLimitBytes: DEFAULT_MEMORY_LIMIT_BYTES, console: true } as const
  if (options === undefined) {
    return { request: { ...base, source: "", language: "typescript" }, sink: undefined }
  }
  const read = fields(record(options, "options"), OPTION_KEYS, "options")
  const raw = read.get("language")
  const language = raw === undefined ? "typescript" : raw
  if (language !== "typescript" && language !== "javascript") {
    return refuse("language must be typescript or javascript")
  }
  const filename = checkFilename(read.get("filename"))
  const sink = checkSink(read.get("report"))
  const rawGlobals = read.get("globals")
  const globals = rawGlobals === undefined ? undefined : checkGlobals(rawGlobals)
  if (sink !== undefined && globals !== undefined && Object.hasOwn(globals, "report")) {
    refuse("report and globals.report cannot both be given")
  }
  const rawImports = read.get("imports")
  const rawModules = read.get("modules")
  const request: Admitted = {
    source: "",
    language,
    filename,
    memoryLimitBytes: checkMemory(read.get("memoryLimitBytes")),
    ...(rawImports !== undefined && { imports: checkImports(rawImports, bridges) }),
    modules: rawModules === undefined ? {} : checkModules(rawModules, filename),
    execute: checkExecute(read.get("execute"), bridges),
    ...(globals !== undefined && { globals: { names: Object.keys(globals), values: encode(globals, bridges) } }),
    report: sink !== undefined,
    console: globals === undefined || !Object.hasOwn(globals, "console"),
  }
  return { request, sink }
}

// Code execution design note rule 6: checks the source and the options in the call, before a Worker or a listener is
// taken. A getter that throws refuses the call the same way an invalid value does, and a value that cannot cross the
// boundary throws SerializationError.
const admitCode = (source: unknown, options: unknown, bridges: Bridges): Admission => {
  if (typeof source !== "string") {
    throw new InvalidArguments({ message: "runCode takes a string of source" })
  }
  try {
    const admitted = checkOptions(options, bridges)
    return { ...admitted, request: { ...admitted.request, source } }
  } catch (error) {
    if (error instanceof InvalidArguments || error instanceof SerializationError) {
      throw error
    }
    throw new InvalidArguments({ message: `runCode could not read its options: ${describeCause(error)}` })
  }
}

const RESOURCE_LIMIT: RunReply = {
  status: "error",
  error: {
    name: "ResourceLimitError",
    message: `Maximum concurrent code executions (${MAX_ACTIVE_WORKERS}) exceeded`,
  },
}

const terminated = (message: string): RunReply => ({
  status: "terminated",
  error: { name: "TerminatedError", message },
})

export interface CodeRuns extends Quiescing {
  readonly pool: () => Promise<CodeWorkerPool>
  // Registers a live run's terminate under its thread. The result, called once as the run settles, keeps the run in
  // its thread's quiescence until freed, its Worker's slot, resolves.
  readonly track: (threadId: string, stop: (reason: string) => void) => (freed?: Promise<void>) => void
  readonly closed: () => boolean
  // Whether a deletion has marked the thread, so a run it starts later stops before it starts.
  readonly deleting: (threadId: string) => boolean
  // Marks threadIds as deleting synchronously and stops all active runs on them.
  readonly fence: (threadIds: ReadonlySet<string> | readonly string[]) => void
  // Reads whether a thread is currently marked for deletion or already purged across restarts/untracked marks.
  readonly isMarked: (threadId: string) => Promise<boolean>
  // Polls active runs' threads in the store so deletions committed by another supervisor stop them too.
  readonly recheck: Effect.Effect<void>
  readonly forget: (threadIds: readonly string[]) => void
  readonly dispose: Effect.Effect<void>
}

interface Tracked {
  readonly stop: (reason: string) => void
  readonly freed: Latch.Latch
}

// Rules 19 and 20: a supervisor's live runs and its Worker pool, which loads with the first run. Disposing ends every
// run and every Worker and waits until their Workers leave their slots. Quiescing a set of threads stops their runs
// and waits until each has settled and its Worker has left its slot; the threads stay marked until purge, so a deadline
// that ends the wait leaves a retry the same runs.
export const makeCodeRuns = (
  isMarked: (threadId: string) => Promise<boolean> = () => Promise.resolve(false),
): CodeRuns => {
  let pool: Promise<CodeWorkerPool> | undefined
  let closed = false
  const live = new Map<string, Set<Tracked>>()
  const deleting = new Set<string>()
  const stopAll = (entries: Iterable<Tracked>, reason: string) => {
    for (const entry of [...entries]) {
      entry.stop(reason)
    }
  }
  const fenceRuns = (threadIds: ReadonlySet<string> | readonly string[]) => {
    for (const threadId of threadIds) {
      deleting.add(threadId)
    }
    const waits: Effect.Effect<void>[] = []
    for (const threadId of threadIds) {
      const entries = live.get(threadId)
      if (entries) {
        for (const entry of entries) {
          waits.push(entry.freed.await)
        }
        stopAll(entries, "The thread is being deleted")
      }
    }
    return waits
  }
  return {
    pool: () => {
      pool ??= lazyCodeWorker()
      return pool
    },
    track: (threadId, stop) => {
      const entry: Tracked = { stop, freed: Latch.makeUnsafe() }
      const entries = live.get(threadId) ?? new Set()
      live.set(threadId, entries.add(entry))
      const release = () => {
        entries.delete(entry)
        if (entries.size === 0 && live.get(threadId) === entries) {
          live.delete(threadId)
        }
        entry.freed.openUnsafe()
      }
      return (freed) => {
        if (freed === undefined) {
          release()
        } else {
          void freed.then(release)
        }
      }
    },
    closed: () => closed,
    deleting: (threadId) => deleting.has(threadId),
    fence: (threadIds) => {
      fenceRuns(threadIds)
    },
    isMarked,
    recheck: Effect.suspend(() => {
      if (live.size === 0) {
        return Effect.void
      }
      return Effect.forEach(
        [...live.keys()],
        (threadId) =>
          Effect.promise(() => isMarked(threadId).catch(() => false)).pipe(
            Effect.tap((marked) =>
              Effect.sync(() => {
                if (marked) {
                  const entries = live.get(threadId)
                  if (entries) {
                    stopAll(entries, "The thread is being deleted")
                  }
                }
              }),
            ),
          ),
        { concurrency: 1, discard: true },
      )
    }),
    forget: (threadIds) => {
      for (const threadId of threadIds) {
        deleting.delete(threadId)
      }
    },
    quiesce: (threadIds) =>
      Effect.suspend(() => Effect.all(fenceRuns(threadIds), { concurrency: "unbounded", discard: true })),
    dispose: Effect.suspend(() => {
      closed = true
      const waits: Effect.Effect<void>[] = []
      for (const entries of [...live.values()]) {
        for (const entry of entries) {
          waits.push(entry.freed.await)
        }
        stopAll(entries, "Spindle is shutting down")
      }
      const current = pool
      if (current) {
        waits.push(Effect.promise(() => current.then((ready) => ready.dispose(), Function.constVoid)))
      }
      return Effect.all(waits, { concurrency: "unbounded", discard: true })
    }),
  }
}

// What ends a run that its caller did not stop: each callback whose lifetime bounds the handle that started it (a hook
// call, the endpoint or tool callback around it, and a nested prompt's), the execution it belongs to, the chain it was
// reached through, and its thread's deletion.
interface CodeOwner {
  readonly threadId: string
  readonly deleting?: boolean | undefined
  readonly callbacks: readonly (Callback | undefined)[]
  readonly signal?: AbortSignal | undefined
  readonly chain?: Chain | undefined
}

const linkOwner = (owner: CodeOwner, stop: (reason: string) => void, link: (unlink: () => void) => void) => {
  for (const callback of owner.callbacks) {
    if (callback) {
      link(callback.onEnd(() => stop("The call that started this run ended")))
    }
  }
  if (owner.chain) {
    link(onChainAbort(owner.chain, () => stop("A run this call was reached through was aborted")))
  }
  const { signal } = owner
  if (signal) {
    const abort = () => stop("The execution that started this run was aborted")
    signal.addEventListener("abort", abort, { once: true })
    link(() => signal.removeEventListener("abort", abort))
  }
}

// Why a run must not start: checked before the pool's await and again after it.
const refusal = (runs: CodeRuns, owner: CodeOwner) => {
  if (runs.closed()) {
    return "Spindle is shutting down"
  }
  if (owner.deleting || runs.deleting(owner.threadId)) {
    return "The thread is being deleted"
  }
  for (const callback of owner.callbacks) {
    if (callback && (callback.finished || callback.pastDeadline || callback.signal?.aborted)) {
      return "The call that started this run ended"
    }
  }
  if (owner.signal?.aborted) {
    return "The execution that started this run was aborted"
  }
  return undefined
}

// Rule 8: one settlement per run. A termination asked for before it wins over whatever the Worker replies.
const startRun = (
  runs: CodeRuns,
  owner: CodeOwner,
  request: Admitted,
  host: HostBridge,
  started: number,
): CodeExecution => {
  const settled = Promise.withResolvers<CodeExecutionResult>()
  let result: CodeExecutionResult | undefined
  let stopping: string | undefined
  let worker: CodeWorkerRun | undefined
  const unlinks: (() => void)[] = []
  // Bound after terminate below, before anything can settle the run.
  let untrack: (freed?: Promise<void>) => void = Function.constVoid
  const settle = (reply: RunReply) => {
    if (result !== undefined) {
      return
    }
    const final = stopping === undefined ? reply : terminated(stopping)
    host.close()
    result = { ...final, reports: [...host.reports], logs: [...host.logs], durationMs: performance.now() - started }
    for (const unlink of unlinks.splice(0)) {
      unlink()
    }
    untrack(worker?.freed)
    settled.resolve(result)
  }
  const terminate = (reason?: string) => {
    if (result !== undefined || stopping !== undefined) {
      return
    }
    stopping = typeof reason === "string" ? reason : "Execution terminated"
    host.expire()
    if (worker === undefined) {
      settle(terminated(stopping))
    } else {
      worker.terminate()
    }
  }
  // A listener that ends the run while it is linked settles it, so a later link is undone at once.
  const addUnlink = (unlink: () => void) => {
    if (result === undefined) {
      unlinks.push(unlink)
    } else {
      unlink()
    }
  }
  untrack = runs.track(owner.threadId, terminate)
  linkOwner(owner, terminate, addUnlink)
  const refused = refusal(runs, owner)
  if (refused !== undefined) {
    terminate(refused)
  }
  // The run starts after a pool's await, so a terminate in the same task stops it before any user code runs.
  const dispatch = async () => {
    try {
      const pool = await runs.pool()
      const late = refusal(runs, owner)
      if (late !== undefined) {
        terminate(late)
      }
      if (result === undefined && (await runs.isMarked(owner.threadId))) {
        terminate("The thread is being deleted")
      }
      const after = refusal(runs, owner)
      if (result === undefined && after !== undefined) {
        terminate(after)
      }
      if (result === undefined) {
        worker = pool.start(request, settle, host.receive)
        if (worker === undefined) {
          settle(RESOURCE_LIMIT)
        } else {
          host.attach(worker)
        }
      }
    } catch (error) {
      settle({ status: "error", error: { name: "Error", message: describeCause(error) } })
    }
  }
  if (result === undefined) {
    void dispatch()
  }
  return {
    get running() {
      return result === undefined
    },
    get reports() {
      return [...host.reports]
    },
    terminate,
    // oxlint-disable-next-line unicorn/no-thenable -- Code Execution section 2.2: the handle is a PromiseLike.
    then: (onfulfilled, onrejected) => settled.promise.then(onfulfilled, onrejected),
  }
}

// Rule 6: the handle's lifetime is checked first, then the arguments, and only then is anything taken. durationMs counts
// from the call, so it includes admission.
export const codeRunner =
  (runs: CodeRuns, check: () => void, owner: CodeOwner): ThreadState["runCode"] =>
  (source, options) => {
    const started = performance.now()
    check()
    const host = openHostBridge()
    const { request, sink } = admitCode(source, options, host.bridges)
    host.start(sink)
    return startRun(runs, owner, request, host, started)
  }
