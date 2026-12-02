import { expect, it } from "@effect/vitest"
import { Effect, FileSystem } from "effect"
import { PlatformLive } from "#platform"
import { setupWithPrefix, spawn } from "#runtime/test/cli/processes.ts"

const probe = new URL("../../scripts/store-probe.ts", import.meta.url).pathname

it.live(
  "review finding 2 the kill-mid-close lane writes no fixture file into its caller's working directory",
  () =>
    Effect.gen(function* () {
      const { db, gate: dir, at } = yield* setupWithPrefix("spindle-close-files-")
      const fs = yield* FileSystem.FileSystem
      yield* fs.writeFileString(at("tool-entered-lead"), "preexisting fixture data")
      // An empty gate directory makes the fixture's hold tool write relative to its working directory.
      const lane = yield* spawn(dir, probe, ["subagent-kill-mid-close", "--rounds", "1", "--db", db], {
        env: { SPINDLE_GATE_DIR: "" },
        cwd: dir,
      })
      expect(yield* lane.exit, lane.err.join("\n")).toBe(0)
      expect(yield* fs.readFileString(at("tool-entered-lead"))).toBe("preexisting fixture data")
      expect(yield* fs.exists(at("tool-log"))).toBe(false)
    }).pipe(Effect.timeout("60 seconds"), Effect.scoped, Effect.provide(PlatformLive)),
  65000,
)
