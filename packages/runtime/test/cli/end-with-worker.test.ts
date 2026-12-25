import { expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { ChildProcess } from "effect/process"
import { PlatformLive, platformName } from "#platform"
import { startCommand } from "#runtime/test/cli/processes.ts"

const idle = [platformName, "-e", "setInterval(() => {}, 1000)"]

it.live(
  "a command that a test started ends when the test's worker is gone",
  () =>
    Effect.gen(function* () {
      const worker = yield* ChildProcess.make("sleep", ["60"])
      const env = { SPINDLE_TEST_WORKER: String(worker.pid) }
      const nested = ["sh", "-c", '"$@"; exit 7', "sh", ...idle]
      const direct = yield* startCommand("", idle, () => Effect.void, { env })
      const inShell = yield* startCommand("", nested, () => Effect.void, { env })
      yield* worker.kill({ killSignal: "SIGKILL" })
      expect(yield* direct.exit).toBe(-1)
      expect(yield* inShell.exit).toBe(7)
    }).pipe(Effect.timeout("10 seconds"), Effect.scoped, Effect.provide(PlatformLive)),
  15_000,
)
