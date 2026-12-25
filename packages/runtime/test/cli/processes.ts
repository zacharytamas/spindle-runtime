import { Effect, Fiber, FileSystem, Layer, Path, Stream } from "effect"
import type { Scope } from "effect"
import { ChildProcess } from "effect/process"
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import { SqlClient } from "effect/sql/SqlClient"
import { platformName, processId, SqliteLive } from "#platform"
import { appendMessages } from "#runtime/scripts/store-fixtures.ts"
import { bindProject } from "#runtime/store/sealed.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { storeAt } from "#runtime/test/store/contract-fixtures.ts"

// The tests that use this module run the real command in separate processes on one database file. The gated model
// and the tools of the queue fixture wait for files that a test creates, so every ordering is one the test made.
const source = (relative: string) => new URL(relative, import.meta.url).pathname
export const main = source("../../src/cli/main.ts")
export const probe = source("../../scripts/queue-probe.ts")
export const storeProbe = source("../../scripts/store-probe.ts")
const fixture = source("../../../conformance/fixtures/queue")
const endWithWorker = source("../../../conformance/fixtures/queue/end-with-worker.mjs")
const shiftClock = source("../../../conformance/fixtures/queue/shift-clock.mjs")
export const shortBusy = source("../../../conformance/fixtures/queue/short-busy.mjs")

export const queueFixtureArgs = ["--dir", fixture]

export const seedQueue = Effect.fn(function* (db: string, agent = "assistant") {
  const canonical = yield* Effect.flatMap(FileSystem.FileSystem, (fs) => fs.realPath(fixture))
  return yield* Effect.gen(function* () {
    const sql = yield* SqlClient
    yield* bindProject(sql, canonical)
    const thread = yield* ThreadStore.use((store) => store.createThread({ agentId: agent }))
    yield* sql`UPDATE threads SET initialized_at = 1 WHERE id = ${thread.id}`
    yield* appendMessages(thread.id, [
      { role: "user", content: "seed" },
      { role: "assistant", content: "ack: seed", prompt: agent },
    ])
    return thread.id
  }).pipe(Effect.provide(storeAt(db)))
})

export interface Child {
  readonly pid: number
  readonly out: string[]
  readonly err: string[]
  readonly exit: Effect.Effect<number, unknown>
  // Sends the signal and returns. A process that a signal killed has no exit code, so exit reads -1 for it.
  readonly signal: (signal: "SIGKILL" | "SIGINT" | "SIGTERM" | "SIGHUP") => Effect.Effect<void, never, Scope.Scope>
}

export interface SpawnOptions {
  readonly preload?: string | readonly string[]
  // Moves the wall clock of the process by this many milliseconds.
  readonly clockShiftMs?: number
  // Shortens SQLite's default 5s busy_timeout in lock-contention tests.
  readonly busyTimeoutMs?: number
  // Overrides the environment the command gets, SPINDLE_GATE_DIR included, and its working directory.
  readonly env?: Record<string, string>
  readonly cwd?: string
}

const collectLines = (stream: Stream.Stream<string, unknown>, into: string[]) =>
  stream.pipe(
    Stream.splitLines,
    Stream.runForEach((line) => Effect.sync(() => into.push(line))),
  )

export const startCommand = (
  gate: string,
  words: readonly string[],
  read: (channel: "out" | "err", text: Stream.Stream<string, unknown>) => Effect.Effect<void, unknown>,
  options: Pick<ChildProcess.CommandOptions, "env" | "stdin" | "cwd"> = {},
) =>
  Effect.gen(function* () {
    const [name = "", ...args] = words
    const handle = yield* ChildProcess.make(name, args, {
      ...options,
      env: {
        SPINDLE_GATE_DIR: gate,
        NODE_NO_WARNINGS: "1",
        // Options and not arguments, so the preload also reaches a command that a shell or a terminal starts.
        NODE_OPTIONS: `--import=${endWithWorker}`,
        BUN_OPTIONS: `--preload=${endWithWorker}`,
        SPINDLE_TEST_WORKER: String(processId),
        ...options.env,
      },
      extendEnv: true,
    })
    const reading = yield* Effect.forkScoped(
      Effect.all([read("out", Stream.decodeText(handle.stdout)), read("err", Stream.decodeText(handle.stderr))], {
        concurrency: 2,
      }),
    )
    return {
      pid: Number(handle.pid),
      exit: handle.exitCode.pipe(
        Effect.map(Number),
        Effect.orElseSucceed(() => -1),
        Effect.tap(() => Fiber.join(reading)),
      ),
      // kill waits until the process exits, so it runs on its own fiber.
      signal: (signal) => Effect.asVoid(Effect.forkScoped(Effect.ignore(handle.kill({ killSignal: signal })))),
    } satisfies Pick<Child, "pid" | "exit" | "signal">
  })

const preloadArgs = (preload: SpawnOptions["preload"]) => {
  if (preload === undefined) {
    return []
  }
  const files = typeof preload === "string" ? [preload] : preload
  return files.flatMap((file) => ["--import", file])
}

export const spawn = (gate: string, script: string, args: readonly string[], options: SpawnOptions = {}) =>
  Effect.gen(function* () {
    const shifted = options.clockShiftMs !== undefined
    const short = options.busyTimeoutMs !== undefined
    const words = [
      platformName,
      ...(shifted ? ["--import", shiftClock] : []),
      ...(short ? ["--import", shortBusy] : []),
      ...preloadArgs(options.preload),
      "--conditions=spindle-source",
      script,
      ...args,
    ]
    const output: { out: string[]; err: string[] } = { out: [], err: [] }
    const child = yield* startCommand(gate, words, (channel, text) => collectLines(text, output[channel]), {
      env: {
        ...(shifted && { SPINDLE_CLOCK_SHIFT_MS: String(options.clockShiftMs) }),
        ...(short && { SPINDLE_BUSY_TIMEOUT_MS: String(options.busyTimeoutMs) }),
        ...options.env,
      },
      ...(options.cwd && { cwd: options.cwd }),
    })
    return { ...child, ...output } satisfies Child
  })

export const spindle = (gate: string, args: readonly string[], options?: SpawnOptions) =>
  spawn(gate, main, args, options)

// Runs a system command to its end and returns what it printed.
const command = (name: string, args: readonly string[]) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner
    const handle = yield* spawner
      .spawn(ChildProcess.make(name, [...args]))
      .pipe(
        Effect.catch((error) => Effect.die(new Error(`Could not start ${name} ${args.join(" ")}`, { cause: error }))),
      )
    const out: string[] = []
    const err: string[] = []
    yield* Effect.all(
      [collectLines(Stream.decodeText(handle.stdout), out), collectLines(Stream.decodeText(handle.stderr), err)],
      { concurrency: 2 },
    )
    const code = yield* handle.exitCode
    if (code !== 0) {
      return yield* Effect.die(new Error(`${name} ${args.join(" ")} exited ${code}: ${err.join("\n")}`))
    }
    return out
  }).pipe(Effect.scoped)

// Waits for a condition that the processes make true. The deadline only bounds a failure.
export const until = <E, R>(what: string, check: Effect.Effect<boolean, E, R>) =>
  Effect.gen(function* () {
    for (let tries = 0; tries < 1500; tries++) {
      if (yield* check) {
        return
      }
      yield* Effect.sleep("20 millis")
    }
    return yield* Effect.die(new Error(`timed out waiting for ${what}`))
  })

// The pid that a process writes to file. The file exists before it has any content.
export const pidIn = (what: string, file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    let text = ""
    yield* until(
      what,
      Effect.map(
        Effect.orElseSucceed(fs.readFileString(file), () => ""),
        (read) => {
          text = read
          return text !== ""
        },
      ),
    )
    return Number(text)
  })

// The complete lines printed so far. A prompt that waits for input is not one of them.
export const linesOf = (text: string) => text.split("\n").slice(0, -1)

export const printed = (what: string, text: () => string, line: string | RegExp) =>
  until(
    `the line ${what}`,
    Effect.sync(() => linesOf(text()).some((found) => (typeof line === "string" ? found === line : line.test(found)))),
  )

export const processGroup = (pid: number) =>
  Effect.map(command("ps", ["-o", "pgid=", "-p", String(pid)]), (lines) => Number(lines.join("").trim()))

const processState = (pid: number) =>
  Effect.map(command("ps", ["-o", "stat=", "-p", String(pid)]), (lines) => lines.join("").trim())

export const whileFrozen = <A, E, R>(child: Pick<Child, "pid">, body: Effect.Effect<A, E, R>) => {
  const resume = command("kill", ["-CONT", String(child.pid)])
  return Effect.gen(function* () {
    yield* command("kill", ["-STOP", String(child.pid)]).pipe(Effect.uninterruptible)
    yield* until(
      `process ${child.pid} to stop`,
      Effect.map(processState(child.pid), (state) => state.startsWith("T")),
    )
    const result = yield* body
    yield* resume
    return result
  }).pipe(Effect.onError(() => Effect.ignoreCause(resume)))
}

export const exists = (file: string) => Effect.flatMap(FileSystem.FileSystem, (fs) => fs.exists(file))

export const touch = (file: string) => Effect.flatMap(FileSystem.FileSystem, (fs) => fs.writeFileString(file, ""))

export const entries = (dir: string) => Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readDirectory(dir))

export const lines = (file: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    Effect.map(fs.readFileString(file), (text) => text.split("\n").filter((line) => line !== "")),
  )

export const threadIn = (child: Child) =>
  Effect.gen(function* () {
    yield* until(
      "the thread id",
      Effect.sync(() => child.err.some((line) => line.startsWith("spindle: thread "))),
    )
    return child.err.find((line) => line.startsWith("spindle: thread "))?.slice("spindle: thread ".length) ?? ""
  })

export const setupWithPrefix = (prefix: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const gate = yield* fs.makeTempDirectoryScoped({ prefix })
    return { gate, db: path.join(gate, "spindle.db"), at: (name: string) => path.join(gate, name) }
  })

export const setup = setupWithPrefix("spindle-ownership-")

type Row = Record<string, unknown>

// One statement on a connection of the test's own, which no command uses.
export const query = (db: string, statement: string, parameters: readonly unknown[] = []) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient
    return yield* sql.unsafe<Row>(statement, parameters)
  }).pipe(Effect.provide(Layer.fresh(SqliteLive({ filename: db }))))

// What the thread stores, row by row, for a comparison before and after a process that must change nothing.
export const stored = (db: string, thread: string) =>
  Effect.gen(function* () {
    const [row] = yield* query(db, "SELECT * FROM threads WHERE id = ?", [thread])
    const messages = yield* query(db, "SELECT * FROM messages WHERE thread_id = ? ORDER BY seq", [thread])
    const queue = yield* query(db, "SELECT * FROM queue WHERE thread_id = ? ORDER BY seq", [thread])
    const values = yield* query(db, "SELECT * FROM kv WHERE thread_id = ? ORDER BY key", [thread])
    return {
      status: [row?.run_state, row?.run_reason ?? null],
      terminated: row?.terminated_at ?? null,
      flow: row?.flow_id ?? null,
      revision: row?.revision,
      messages: messages.map((message) => [message.role, message.tool_status ?? message.content]),
      queue: queue.map((entry) => [entry.kind, entry.payload]),
      values: values.map((value) => [value.key, value.value]),
    }
  })
