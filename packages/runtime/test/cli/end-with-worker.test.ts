import { expect, it } from "@effect/vitest"
import { Effect, FileSystem, Stream } from "effect"
import { ChildProcess } from "effect/process"
import { PlatformLive, platformName, processAlive } from "#platform"
import { startCommand, until } from "#runtime/test/cli/processes.ts"

const idle = [platformName, "-e", "setInterval(() => {}, 1000)"]
const withTool = [
  platformName,
  "-e",
  'console.log(require("node:child_process").spawn("sleep", ["60"]).pid); setInterval(() => {}, 1000)',
]

it.live(
  "a command that a test started ends with its tools when the test's worker is gone",
  () =>
    Effect.gen(function* () {
      const worker = yield* ChildProcess.make("sleep", ["60"])
      const env = { SPINDLE_TEST_WORKER: String(worker.pid) }
      const nested = ["sh", "-c", '"$@"; exit 7', "sh", ...idle]
      const direct = yield* startCommand("", idle, () => Effect.void, { env })
      const inShell = yield* startCommand("", nested, () => Effect.void, { env })
      let tool = 0
      const parent = yield* startCommand(
        "",
        withTool,
        (channel, text) =>
          Stream.runForEach(text, (line) =>
            Effect.sync(() => {
              tool = channel === "out" ? Number(line) : tool
            }),
          ),
        { env },
      )
      yield* until(
        "the tool to start",
        Effect.sync(() => tool > 0),
      )
      yield* worker.kill({ killSignal: "SIGKILL" })
      expect(yield* direct.exit).toBe(-1)
      expect(yield* inShell.exit).toBe(7)
      expect(yield* parent.exit).toBe(-1)
      yield* until(
        "the tool to end",
        Effect.map(processAlive(tool), (alive) => !alive),
      )
    }).pipe(Effect.timeout("10 seconds"), Effect.scoped, Effect.provide(PlatformLive)),
  15_000,
)

it.live(
  "a command ends when nothing collects the exited worker, as in a container whose PID 1 does not",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      // Only Linux has such containers, and /proc shows the state there.
      if (!(yield* fs.exists("/proc/self/stat"))) {
        return
      }
      const holder = yield* ChildProcess.make("sh", ["-c", "sleep 1 & echo $!; exec sleep 60"])
      const [worker = ""] = yield* holder.stdout.pipe(
        Stream.decodeText,
        Stream.splitLines,
        Stream.take(1),
        Stream.runCollect,
      )
      const child = yield* startCommand("", idle, () => Effect.void, { env: { SPINDLE_TEST_WORKER: worker } })
      expect(yield* child.exit).toBe(-1)
    }).pipe(Effect.timeout("10 seconds"), Effect.scoped, Effect.provide(PlatformLive)),
  15_000,
)
