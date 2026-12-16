import { expect, it } from "@effect/vitest"
import { Effect, FileSystem } from "effect"
import { PlatformLive } from "#platform"
import { exists, queueFixtureArgs as project, setup, spindle } from "#runtime/test/cli/processes.ts"
import { endpointFixture as endpoints } from "#runtime/test/server/app.ts"
import { listen, shutdown } from "#runtime/test/server/live.ts"

// M4-3b fix round 3: 0.0004 seconds rounds to 0 ms, so a hook, a definition load or a request would end before its code
// ran. At 3d52283b `run --hook-timeout 0.0004` exited 0 and skipped a hook that changes stored data, and `serve` took the
// value unchecked. Every duration flag now refuses it with one message before the command opens its database.
it.live(
  "refuses a duration below 1 ms on every duration flag before the command starts",
  () =>
    Effect.gen(function* () {
      const { gate, at } = yield* setup
      const cases = [
        ["--hook-timeout", ["run", "assistant", "-m", "go", ...project]],
        ["--load-timeout", ["run", "assistant", "-m", "go", ...project]],
        ["--hook-timeout", ["serve", "--port", "0", endpoints]],
        ["--load-timeout", ["serve", "--port", "0", endpoints]],
        ["--endpoint-timeout", ["serve", "--port", "0", endpoints]],
      ] as const
      yield* Effect.forEach(
        cases.entries(),
        ([index, [flag, command]]) =>
          Effect.gen(function* () {
            const caseDb = at(`case-${index}.db`)
            const child = yield* spindle(gate, [...command, "--db", caseDb, flag, "0.0004"])
            expect([command[0], flag, yield* child.exit]).toStrictEqual([command[0], flag, 1])
            expect(child.err.join("\n")).toContain(
              `Invalid value for flag ${flag}: "0.0004". Expected: ${flag} takes a number of seconds from 0.001 to 9007199254740`,
            )
            expect(child.err.join("\n")).not.toContain("spindle: listening")
            expect(yield* exists(caseDb)).toBe(false)
          }).pipe(Effect.scoped),
        { concurrency: 4, discard: true },
      )
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  60_000,
)

// M4-3b fix round 4: the minimum is exact. At 6cf5af7d 0.0005 seconds passed every check because it rounds to 1 ms,
// and the definition loader armed a 0.5 ms timer for it. Every duration flag and both forms of the tool limit refuse it
// now, before any database exists, and 0.001 still starts a run and a server.
it.live(
  "refuses 0.0005 seconds on every duration flag and tool limit, and accepts 0.001",
  () =>
    Effect.gen(function* () {
      const files = yield* setup
      const { gate, db, at } = files
      const runBase = ["run", "assistant", "-m", "go", ...project]
      const serveBase = ["serve", "--port", "0", endpoints]
      const invalidCases = [
        [...runBase, "--hook-timeout", "0.0005"],
        [...runBase, "--load-timeout", "0.0005"],
        [...runBase, "--tool-timeout", "0.0005"],
        [...runBase, "--tool-timeout", "hold=0.0005"],
        [...serveBase, "--hook-timeout", "0.0005"],
        [...serveBase, "--load-timeout", "0.0005"],
        [...serveBase, "--endpoint-timeout", "0.0005"],
      ] as const
      yield* Effect.forEach(
        invalidCases.entries(),
        ([index, command]) =>
          Effect.gen(function* () {
            const caseDb = at(`invalid-${index}.db`)
            const child = yield* spindle(gate, [...command, "--db", caseDb])
            expect([command.slice(-2), yield* child.exit]).toStrictEqual([command.slice(-2), 1])
            expect(child.err.join("\n")).toContain("takes a number of seconds from 0.001 to 9007199254740")
            expect(yield* exists(caseDb)).toBe(false)
          }).pipe(Effect.scoped),
        { concurrency: 4, discard: true },
      )
      const script = at("reply.json")
      yield* (yield* FileSystem.FileSystem).writeFileString(script, JSON.stringify({ responses: [{ text: "ready" }] }))
      const accepted = yield* spindle(gate, [
        ...runBase,
        "--db",
        db,
        "--script",
        script,
        "--tool-timeout",
        "0.001",
        "--tool-timeout",
        "hold=0.001",
      ])
      expect(yield* accepted.exit, accepted.err.join("\n")).toBe(0)
      const served = { ...files, db: at("served.db") }
      const server = yield* listen(served, ["--endpoint-timeout", "0.001"])
      yield* shutdown(server.cli, served.db)
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  60_000,
)
