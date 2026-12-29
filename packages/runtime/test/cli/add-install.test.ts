import { expect, it } from "@effect/vitest"
import { Effect, FileSystem, PlatformError } from "effect"
import { PlatformLive } from "#platform"
import { promote } from "#runtime/cli/add-install-handler.ts"

it.live("puts the installed version back when a checked file cannot be moved into the project", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "spindle-promote-test-" })
    const trial = `${root}/trial`
    const project = `${root}/project`
    for (const [folder, version] of [
      [project, "old"],
      [trial, "new"],
    ] as const) {
      yield* fs.makeDirectory(`${folder}/node_modules`, { recursive: true })
      yield* fs.writeFileString(`${folder}/node_modules/version`, version)
      yield* fs.writeFileString(`${folder}/package.json`, version)
    }
    const failing = FileSystem.make({
      ...fs,
      rename: (from, to) =>
        from === `${trial}/package.json`
          ? Effect.fail(PlatformError.systemError({ _tag: "Unknown", module: "FileSystem", method: "rename" }))
          : fs.rename(from, to),
    })

    const failed = yield* promote(trial, project).pipe(
      Effect.provideService(FileSystem.FileSystem, failing),
      Effect.isFailure,
    )
    expect(failed).toBe(true)
    expect(yield* fs.readFileString(`${project}/node_modules/version`)).toBe("old")
    expect(yield* fs.readFileString(`${project}/package.json`)).toBe("old")
  }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
)
