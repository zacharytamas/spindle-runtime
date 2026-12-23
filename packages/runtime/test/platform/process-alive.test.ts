import { expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { PlatformLive, processAlive, processId, processStarted } from "#platform"
import { linesOf, shell } from "#runtime/test/cli/chat-process.ts"
import { setup, until } from "#runtime/test/cli/processes.ts"

// The shell becomes a sleep that never collects its child, as a container's PID 1 may not. Only Linux can tell.
it.live.skipIf(!/^linux/iu.test(navigator.platform))(
  "counts a process that exited as dead although nothing collected it",
  () =>
    Effect.gen(function* () {
      const { gate } = yield* setup
      const parent = yield* shell(gate, "sleep 0.1 & echo $!; exec sleep 10", [])
      const started = Effect.sync(() => linesOf(parent.out())[0])
      yield* until(
        "the child's pid",
        Effect.map(started, (line) => line !== undefined),
      )
      const pid = Number(yield* started)
      yield* until(
        "the child to exit",
        Effect.map(processAlive(pid), (alive) => !alive),
      )
      expect(yield* processAlive(parent.pid)).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
)

it.live.skipIf(!/^(?:linux|mac)/iu.test(navigator.platform))("tells a process from others by when it started", () =>
  Effect.gen(function* () {
    const { gate } = yield* setup
    const own = processStarted(processId)
    expect(own).toMatch(/\d/u)
    // The macOS clock of a start has whole seconds.
    yield* Effect.sleep("1100 millis")
    const later = yield* shell(gate, "exec sleep 10", [])
    const started = processStarted(later.pid)
    expect(started).toMatch(/\d/u)
    expect(started).not.toBe(own)
    expect([processStarted(processId), processStarted(later.pid)]).toEqual([own, started])
    expect(processStarted(2_147_483_646)).toBeNull()
  }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
)
