import { describe, expect, it } from "@effect/vitest"
import { Effect, FileSystem, Path } from "effect"
import { PlatformLive } from "#platform"
import { inclusionProblem } from "#runtime/registry/tsconfig-inclusion.ts"

const project = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "spindle-tsconfig-" }))
  const at = (name: string) => path.join(root, name)
  const write = Effect.fn(function* (name: string, content: string) {
    yield* fs.makeDirectory(path.dirname(at(name)), { recursive: true })
    yield* fs.writeFileString(at(name), content)
  })
  return { fs, at, write }
})

describe("inclusionProblem", () => {
  it.live(
    "skips dot directories under a recursive include as tsc does, and reads a config with a byte order mark",
    () =>
      Effect.gen(function* () {
        const { at, write } = yield* project
        yield* write("tsconfig.json", "﻿{ include: ['**/*'] }")
        expect(yield* inclusionProblem(at("tsconfig.json"), at("generated/types.d.ts"))).toBeUndefined()
        expect(yield* inclusionProblem(at("tsconfig.json"), at(".agents/types.d.ts"))).toMatch(/does not include/u)
        // As in tsc, a last component with a dot names a file, not a directory.
        yield* write("tsconfig.json", "{ include: ['.agents'] }")
        expect(yield* inclusionProblem(at("tsconfig.json"), at(".agents/types.d.ts"))).toMatch(/does not include/u)
        yield* write("tsconfig.json", "{ include: ['src', '.agents/*.d.ts'] }")
        expect(yield* inclusionProblem(at("tsconfig.json"), at(".agents/types.d.ts"))).toBeUndefined()
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.live("finds a bare extends under node_modules and reports a symlinked extends cycle", () =>
    Effect.gen(function* () {
      const { fs, at, write } = yield* project
      yield* write("node_modules/@base/config/tsconfig.json", `{ files: ['\${configDir}/.agents/types.d.ts'] }`)
      yield* write("tsconfig.json", "{ extends: '@base/config' }")
      expect(yield* inclusionProblem(at("tsconfig.json"), at(".agents/types.d.ts"))).toBeUndefined()
      yield* write("a.json", "{ extends: './link.json' }")
      yield* fs.symlink(at("a.json"), at("link.json"))
      expect(yield* inclusionProblem(at("a.json"), at(".agents/types.d.ts"))).toMatch(/extends itself/u)
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )
})
