import { describe, expect, it } from "@effect/vitest"
import { Effect, FileSystem, Path } from "effect"
import { PlatformLive } from "#platform"
import { spindle } from "#runtime/test/cli/processes.ts"
import type { Child } from "#runtime/test/cli/processes.ts"

// A definition file is user code that runs while spindle validate loads it. These tests run the real command in a
// child process, because each fault reaches the process itself: an exception thrown from a timer, a rejected promise
// nobody handles, a call to process.exit, and a top-level await that never settles. Each child has a time limit, and
// the scope kills it when the test ends.

const LIMIT = "8 seconds"

const VALID = 'export default { description: "A valid tool", execute: async () => ({ status: "success" }) }'

// A file whose top-level await settles after 200 ms. It keeps the load running while a timer of another file fires.
const SLOW = `await new Promise((resolve) => setTimeout(resolve, 200))\n${VALID}`

const SUMMARY = /^(?<errors>\d+) errors?, (?<warnings>\d+) warnings?$/u

const project = (files: Record<string, string>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "spindle-isolation-" })
    yield* fs.makeDirectory(path.join(root, "agents", "tools"), { recursive: true })
    for (const [name, text] of Object.entries(files)) {
      yield* fs.writeFileString(path.join(root, "agents", "tools", name), `${text}\n`)
    }
    return root
  })

const validate = (root: string, flags: readonly string[] = []) =>
  Effect.gen(function* () {
    const child = yield* spindle(root, ["validate", ...flags, root])
    const exit = yield* child.exit.pipe(
      Effect.timeoutOrElse({
        duration: LIMIT,
        orElse: () => Effect.die(new Error(`spindle validate did not exit within ${LIMIT}`)),
      }),
    )
    return { exit, out: child.out, err: child.err }
  })

// A stack frame of Spindle's own code or of a package it depends on. Node and Bun both print a frame as "at ...".
const ownFrames = (child: Pick<Child, "err">) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const runtime = yield* path.fromFileUrl(new URL("../../", import.meta.url))
    return child.err.filter(
      (line) => /^\s*at\s/u.test(line) && (line.includes(runtime) || line.includes("node_modules")),
    )
  })

const errorCount = (out: readonly string[]) => {
  const summary = out.map((line) => SUMMARY.exec(line)).find((match) => match !== null)
  return summary ? Number(summary[1]) : undefined
}

describe("spindle validate with a definition file that reaches the process", () => {
  for (const [fault, file, code] of [
    ["throws from a timer after it loads", "late.js", 'setTimeout(() => { throw new Error("late failure") }, 0)'],
    ["leaves a rejected promise unhandled", "orphan.js", 'Promise.reject(new Error("nobody listens"))'],
  ] as const) {
    it.live(
      `prints its report and exits 1 when a definition file ${fault}`,
      () =>
        Effect.gen(function* () {
          const root = yield* project({ [file]: `${code}\n${VALID}`, "slow.js": SLOW })
          const run = yield* validate(root)
          expect(run.out.slice(-1)).toStrictEqual([expect.stringMatching(SUMMARY)])
          expect(errorCount(run.out)).toBeGreaterThan(0)
          expect(run.exit).toBe(1)
          expect(yield* ownFrames(run)).toStrictEqual([])
        }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
      20_000,
    )
  }

  it.live(
    "reports the intercepted process.exit(0) and exits 1",
    () =>
      Effect.gen(function* () {
        const root = yield* project({ "quit.js": `process.exit(0)\n${VALID}`, "slow.js": SLOW })
        const run = yield* validate(root)
        expect(run.out.filter((line) => line.startsWith("definition_load_failed "))).toStrictEqual([
          expect.stringMatching(/^definition_load_failed error agents\/tools\/quit\.js .*called process\.exit\(0\)/u),
        ])
        expect(run.out.at(-1)).toBe("1 error, 0 warnings")
        expect(run.exit).toBe(1)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    20_000,
  )

  // --load-timeout takes seconds, the format of --hook-timeout. With 0.3 seconds the run ends in about a second; the
  // default of 30 seconds would outlast the child's time limit.
  it.live(
    "reports the configured load timeout for a top-level await that never settles and exits 1",
    () =>
      Effect.gen(function* () {
        const root = yield* project({ "stuck.js": `await new Promise(() => {})\n${VALID}`, "fine.js": VALID })
        const run = yield* validate(root, ["--load-timeout", "0.3"])
        expect(run.out.filter((line) => line.startsWith("definition_load_failed "))).toStrictEqual([
          expect.stringMatching(
            /^definition_load_failed error agents\/tools\/stuck\.js .*exceeded the 0\.3 second time limit$/u,
          ),
        ])
        expect(run.out.at(-1)).toBe("1 error, 0 warnings")
        expect(run.exit).toBe(1)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    20_000,
  )

  it.live(
    "documents --load-timeout as a number of seconds with a default of 30",
    () =>
      Effect.gen(function* () {
        const root = yield* project({})
        const child = yield* spindle(root, ["validate", "--help"])
        yield* child.exit.pipe(
          Effect.timeoutOrElse({
            duration: LIMIT,
            orElse: () => Effect.die(new Error(`spindle validate --help did not exit within ${LIMIT}`)),
          }),
        )
        expect(child.out.filter((line) => line.includes("--load-timeout"))).toStrictEqual([
          expect.stringMatching(/--load-timeout\s+number\s+.*\bdefault is 30\b/iu),
        ])
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    20_000,
  )
})
