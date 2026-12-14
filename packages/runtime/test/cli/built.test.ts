import { expect, it } from "@effect/vitest"
import { Effect, FileSystem, Path } from "effect"
import { PlatformLive, platformName } from "#platform"
import { query, setupWithPrefix } from "#runtime/test/cli/processes.ts"
import { buildRuntime, command } from "#runtime/test/registry/typegen-fixture.ts"

it.live(
  "reads a saved note from the same SQLite thread in a second built CLI process",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const runtime = yield* path.fromFileUrl(new URL("../../", import.meta.url))
      const project = yield* path.fromFileUrl(new URL("../../../conformance/fixtures/notebook", import.meta.url))
      const pkg = yield* buildRuntime(runtime)
      yield* fs.symlink(`${runtime}/node_modules`, `${pkg}/node_modules`)
      const { db } = yield* setupWithPrefix("spindle-notebook-")
      const cli = [platformName, `${pkg}/dist/cli/main.js`]

      const run = yield* command(project, [...cli, "run", "notes", "--db", db, "-m", "color=blue"])
      expect(run.code, run.text).toBe(0)
      expect(run.out.trim()).toBe("Saved color")
      const thread = /^spindle: thread (?<id>\S+)$/mu.exec(run.err)?.groups?.id
      expect.assert(thread, run.text)

      const send = yield* command(project, [...cli, "send", thread, "--db", db, "-m", "color"])
      expect(send.code, send.text).toBe(0)
      expect(send.out.trim()).toBe("color is blue")
      expect(yield* query(db, "SELECT role, content FROM messages WHERE thread_id = ? ORDER BY seq", [thread])).toEqual(
        [
          { role: "user", content: "color=blue" },
          { role: "assistant", content: "Saved color" },
          { role: "user", content: "color" },
          { role: "assistant", content: "color is blue" },
        ],
      )
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  60_000,
)
