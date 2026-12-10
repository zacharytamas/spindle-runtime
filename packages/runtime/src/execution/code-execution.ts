import type { CodeExecution, CodeExecutionResult, ThreadState } from "@standardagents/spec"
import { Function, Predicate } from "effect"
import { lazyCodeWorker } from "#platform"
import type { Callback } from "#runtime/execution/callback.ts"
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
import { isPlain } from "#runtime/execution/redact.ts"
import { InvalidArguments } from "#runtime/store/model.ts"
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

// M6-2 carries plain data into the sandbox: primitives, arrays, and plain objects without a cycle. Each value is copied
// once here, so a getter runs at admission and the Worker gets a snapshot.
const plainData = (value: unknown, path: string, ancestors: Set<object>): unknown => {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) {
    return typeof value === "symbol" || typeof value === "bigint" ? refuse(`${path} must be plain data`) : value
  }
  if (ancestors.has(value)) {
    return refuse(`${path} must be plain data without a cycle`)
  }
  if (typeof value === "function" || !isPlain(value)) {
    return refuse(`${path} must be plain data`)
  }
  ancestors.add(value)
  try {
    if (!Array.isArray(value)) {
      return Object.fromEntries(
        Object.entries(value).map(([key, member]) => [key, plainData(member, `${path}.${key}`, ancestors)]),
      )
    }
    const copy: unknown[] = []
    copy.length = value.length
    for (const index of value.keys()) {
      if (Object.hasOwn(value, index)) {
        copy[index] = plainData(value[index], `${path}[${index}]`, ancestors)
      }
    }
    return copy
  } finally {
    ancestors.delete(value)
  }
}

const checkImports = (value: unknown) =>
  Object.fromEntries(
    Object.entries(record(value, "imports")).map(([key, exports]) => {
      if (!bareSpecifier(key)) {
        refuse(`imports key ${key} must be a bare module specifier`)
      }
      return [key, plainData(record(exports, `imports.${key}`), `imports.${key}`, new Set()) as Record<string, unknown>]
    }),
  )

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

const checkExecute = (value: unknown): RunExecute => {
  if (value === undefined) {
    return { fn: "default", args: [] }
  }
  const execute = fields(record(value, "execute"), EXECUTE_KEYS, "execute")
  const { fn = "default", args = [] } = Object.fromEntries(execute)
  if (typeof fn !== "string" || fn === "") {
    return refuse("execute.fn must be a non-empty string")
  }
  if (!Array.isArray(args)) {
    return refuse("execute.args must be an array")
  }
  return { fn, args: plainData(args, "execute.args", new Set()) as unknown[] }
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

const checkOptions = (options: unknown): Omit<RunRequest, "source" | "ctrl"> => {
  if (options === undefined) {
    return {
      language: "typescript",
      filename: "<runCode>",
      memoryLimitBytes: DEFAULT_MEMORY_LIMIT_BYTES,
      imports: {},
      modules: {},
      execute: checkExecute(undefined),
    }
  }
  const read = fields(record(options, "options"), OPTION_KEYS, "options")
  const raw = read.get("language")
  const language = raw === undefined ? "typescript" : raw
  if (language !== "typescript" && language !== "javascript") {
    return refuse("language must be typescript or javascript")
  }
  const filename = checkFilename(read.get("filename"))
  const report = read.get("report")
  if (report !== undefined && typeof report !== "function") {
    refuse("report must be a function")
  }
  const imports = read.get("imports") === undefined ? {} : checkImports(read.get("imports"))
  const modules = read.get("modules") === undefined ? {} : checkModules(read.get("modules"), filename)
  const execute = checkExecute(read.get("execute"))
  const globals = read.get("globals") === undefined ? undefined : checkGlobals(read.get("globals"))
  if (report !== undefined && globals !== undefined && Object.hasOwn(globals, "report")) {
    refuse("report and globals.report cannot both be given")
  }
  return { language, filename, memoryLimitBytes: checkMemory(read.get("memoryLimitBytes")), imports, modules, execute }
}

// Code execution design note rule 6: checks the source and the options in the call, before a Worker or a listener is
// taken. A getter that throws refuses the call the same way an invalid value does.
const admitCode = (source: unknown, options: unknown): Omit<RunRequest, "ctrl"> => {
  if (typeof source !== "string") {
    throw new InvalidArguments({ message: "runCode takes a string of source" })
  }
  try {
    return { source, ...checkOptions(options) }
  } catch (error) {
    if (error instanceof InvalidArguments) {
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

export interface CodeRuns {
  readonly pool: () => Promise<CodeWorkerPool>
  // Registers a live run's terminate until the run settles.
  readonly track: (stop: (reason: string) => void) => () => void
  readonly closed: () => boolean
  readonly dispose: () => void
}

// Rules 19 and 20: a supervisor's live runs and its Worker pool, which loads with the first run. Disposing ends every
// run and every Worker.
export const makeCodeRuns = (): CodeRuns => {
  let pool: Promise<CodeWorkerPool> | undefined
  let closed = false
  const live = new Set<(reason: string) => void>()
  return {
    pool: () => {
      pool ??= lazyCodeWorker()
      return pool
    },
    track: (stop) => {
      live.add(stop)
      return () => live.delete(stop)
    },
    closed: () => closed,
    dispose: () => {
      closed = true
      for (const stop of [...live]) {
        stop("Spindle is shutting down")
      }
      void pool?.then((ready) => ready.dispose(), Function.constVoid)
    },
  }
}

// What ends a run that its caller did not stop: each callback whose lifetime bounds the handle that started it (a hook
// call, the endpoint or tool callback around it, and a nested prompt's), and the execution it belongs to.
interface CodeOwner {
  readonly callbacks: readonly (Callback | undefined)[]
  readonly signal?: AbortSignal | undefined
}

const linkOwner = (owner: CodeOwner, stop: (reason: string) => void) => {
  const unlinks: (() => void)[] = []
  for (const callback of owner.callbacks) {
    if (callback) {
      unlinks.push(callback.onEnd(() => stop("The call that started this run ended")))
    }
  }
  const { signal } = owner
  if (signal) {
    const abort = () => stop("The execution that started this run was aborted")
    signal.addEventListener("abort", abort, { once: true })
    unlinks.push(() => signal.removeEventListener("abort", abort))
  }
  return unlinks
}

// Rule 8: one settlement per run. A termination asked for before it wins over whatever the Worker replies.
const startRun = (
  runs: CodeRuns,
  owner: CodeOwner,
  request: Omit<RunRequest, "ctrl">,
  started: number,
): CodeExecution => {
  const settled = Promise.withResolvers<CodeExecutionResult>()
  let result: CodeExecutionResult | undefined
  let stopping: string | undefined
  let worker: CodeWorkerRun | undefined
  const unlinks: (() => void)[] = []
  const settle = (reply: RunReply) => {
    if (result !== undefined) {
      return
    }
    const final = stopping === undefined ? reply : terminated(stopping)
    result = { ...final, reports: [], logs: [], durationMs: performance.now() - started }
    for (const unlink of unlinks) {
      unlink()
    }
    settled.resolve(result)
  }
  const terminate = (reason?: string) => {
    if (result !== undefined || stopping !== undefined) {
      return
    }
    stopping = typeof reason === "string" ? reason : "Execution terminated"
    if (worker === undefined) {
      settle(terminated(stopping))
    } else {
      worker.terminate()
    }
  }
  unlinks.push(runs.track(terminate), ...linkOwner(owner, terminate))
  if (runs.closed()) {
    terminate("Spindle is shutting down")
  }
  // The run starts after a pool's await, so a terminate in the same task stops it before any user code runs.
  const dispatch = async () => {
    try {
      const pool = await runs.pool()
      if (result === undefined) {
        worker = pool.start(request, settle)
        if (worker === undefined) {
          settle(RESOURCE_LIMIT)
        }
      }
    } catch (error) {
      settle({ status: "error", error: { name: "Error", message: describeCause(error) } })
    }
  }
  void dispatch()
  return {
    get running() {
      return result === undefined
    },
    get reports() {
      return []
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
    return startRun(runs, owner, admitCode(source, options), started)
  }
