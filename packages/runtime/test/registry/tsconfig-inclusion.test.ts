import { describe, expect, it } from "@effect/vitest"
import { Effect, FileSystem, Path } from "effect"
import { PlatformLive } from "#platform"
import { inclusionProblem } from "#runtime/registry/tsconfig-inclusion.ts"
import { tsc } from "#runtime/test/registry/typegen-fixture.ts"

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

  it.live("resolves nested bases and globs separately for each alias of one config", () =>
    Effect.gen(function* () {
      const { fs, at, write } = yield* project
      yield* write("shared/base.json", '{"extends":"./paths.json"}')
      for (const dir of ["shared", "a", "b"]) {
        yield* write(`${dir}/paths.json`, '{"include":["generated/**/*.d.ts"]}')
        yield* write(`${dir}/generated/types.d.ts`, "export {}")
      }
      for (const dir of ["a", "b"]) {
        yield* fs.symlink(at("shared/base.json"), at(`${dir}/base.json`))
      }
      for (const bases of [["a"], ["a", "b"], ["b", "a"]]) {
        yield* write("tsconfig.json", JSON.stringify({ extends: bases.map((dir) => `./${dir}/base.json`) }))
        const listed = yield* tsc(at("."), "--listFilesOnly", "-p", "tsconfig.json")
        for (const dir of ["shared", "a", "b"]) {
          const target = at(`${dir}/generated/types.d.ts`)
          const expected = dir === bases.at(-1)
          expect(listed.text.split("\n").includes(target)).toBe(expected)
          expect((yield* inclusionProblem(at("tsconfig.json"), target)) === undefined).toBe(expected)
        }
      }
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.live("matches native Windows separators in resolved include and exclude globs", () =>
    Effect.gen(function* () {
      const { at, write } = yield* project
      const path = yield* Path.Path
      yield* write("tsconfig.json", '{"include":["generated/**/*.ts"],"exclude":["generated/private"]}')
      const windows = Path.make({
        ...path,
        sep: "\\",
        resolve: (_dir, name) => `C:\\project\\${name.replaceAll("/", "\\")}`,
      })
      const check = (target: string) =>
        inclusionProblem(at("tsconfig.json"), target).pipe(Effect.provideService(Path.Path, windows))
      expect(yield* check("C:\\project\\generated\\types.d.ts")).toBeUndefined()
      expect(yield* check("C:\\project\\generated\\private\\types.d.ts")).toMatch(/excludes/u)
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.live("matches a symlinked output by the path in the config, including exclusions", () =>
    Effect.gen(function* () {
      const { at, fs, write } = yield* project
      yield* write("shared/types.d.ts", "export {}")
      yield* write("project/consumer.ts", "export {}")
      yield* fs.symlink(at("shared"), at("project/generated"))
      const config = at("project/tsconfig.json")
      const target = at("project/generated/types.d.ts")
      yield* write("project/tsconfig.json", '{"include":["generated/**/*.d.ts"]}')
      const listed = yield* tsc(at("project"), "--listFilesOnly", "-p", "tsconfig.json")
      expect(listed.text.split("\n")).toContain(target)
      expect(yield* inclusionProblem(config, target)).toBeUndefined()
      yield* write("project/tsconfig.json", '{"include":["generated/**/*.d.ts","consumer.ts"],"exclude":["generated"]}')
      const excluded = yield* tsc(at("project"), "--listFilesOnly", "-p", "tsconfig.json")
      expect(excluded.text.split("\n")).toContain(at("project/consumer.ts"))
      expect(excluded.text.split("\n")).not.toContain(target)
      expect(yield* inclusionProblem(config, target)).toMatch(/excludes/u)
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  // M7-4b Audit 1: the first write through a symlinked root has no output directory yet to take the real path of.
  it.live("resolves a target under a symlinked root before its directory exists", () =>
    Effect.gen(function* () {
      const { fs, at, write } = yield* project
      yield* write("real/tsconfig.json", '{ "include": [".agents/types.d.ts"] }')
      yield* fs.symlink(at("real"), at("link"))
      expect(yield* inclusionProblem(at("link/tsconfig.json"), at("link/.agents/types.d.ts"))).toBeUndefined()
      expect(yield* inclusionProblem(at("link/tsconfig.json"), at("link/.agents/deep/types.d.ts"))).toMatch(
        /does not include/u,
      )
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  // M7-4b Audit 1: a config shared by many bases is read once, while a later base still overrides an earlier one.
  it.live("reads each config of a diamond-shaped extends graph once and keeps the order of its bases", () =>
    Effect.gen(function* () {
      const { fs, at, write } = yield* project
      yield* write("types.d.ts", "export {}")
      yield* write("0.json", '{ "files": ["types.d.ts"] }')
      for (let level = 1; level <= 8; level++) {
        // The first base overrides the shared files and the second inherits them again, so the second must win.
        yield* write(`${level}a.json`, `{ "extends": "./${level - 1}.json", "files": ["other.d.ts"] }`)
        yield* write(`${level}b.json`, `{ "extends": "./${level - 1}.json" }`)
        yield* write(`${level}.json`, `{ "extends": ["./${level}a.json", "./${level}b.json"] }`)
      }
      let reads = 0
      const counted = {
        ...fs,
        readFileString: (file: string) => fs.readFileString(file).pipe(Effect.tap(() => Effect.sync(() => reads++))),
      }
      const problem = inclusionProblem(at("8.json"), at("types.d.ts"))
      expect(yield* Effect.provideService(problem, FileSystem.FileSystem, counted)).toBeUndefined()
      expect(reads).toBe(25)
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )
})

interface Case {
  readonly id: string
  readonly target: string
  readonly config: object
  readonly files?: Readonly<Record<string, object | string>>
  // Whether tsc compiles the target. "host" leaves it to the disk, which may compare names case-insensitively.
  readonly expected: boolean | "host"
}

const outDirCases: readonly Case[] = [
  { id: "outDir", target: "dist/types.d.ts", config: { compilerOptions: { outDir: "dist" } }, expected: false },
  {
    id: "inheritedOutDir",
    target: "dist/types.d.ts",
    config: { extends: "./cfg/base", include: ["dist/**/*.d.ts"] },
    files: { "cfg/base.json": { compilerOptions: { outDir: "../dist" } } },
    expected: false,
  },
  {
    id: "clearedOutDir",
    target: "dist/types.d.ts",
    config: { extends: "./cfg/base", compilerOptions: { outDir: null } },
    files: { "cfg/base.json": { compilerOptions: { outDir: "../dist" } } },
    expected: true,
  },
  {
    id: "defaultDeclarationDir",
    target: ".agents/types.d.ts",
    config: { compilerOptions: { declaration: true, declarationDir: ".agents" }, include: [".agents/types.d.ts"] },
    expected: false,
  },
  {
    id: "outDirExplicitExclude",
    target: "dist/types.d.ts",
    config: { compilerOptions: { outDir: "dist" }, exclude: [] },
    expected: true,
  },
  {
    id: "outDirFiles",
    target: "dist/types.d.ts",
    config: { compilerOptions: { outDir: "dist" }, files: ["dist/types.d.ts"] },
    expected: true,
  },
]

const globCases: readonly Case[] = [
  {
    id: "globSibling",
    target: "dist/types.d.ts",
    config: { include: ["dist/**/*"] },
    files: { "dist/types.ts": "export const value = 1" },
    expected: false,
  },
  {
    id: "excludedSibling",
    target: "dist/types.d.ts",
    config: { include: ["dist/**/*"], exclude: ["dist/types.ts"] },
    files: { "dist/types.ts": "export const value = 1" },
    expected: true,
  },
  {
    id: "caseInsensitive",
    target: ".agents/types.d.ts",
    config: { include: [".agents/types.d.ts"], exclude: [".AGENTS/**/*"] },
    expected: "host",
  },
  { id: "questionGlob", target: ".agents/types.d.ts", config: { include: ["?agents/*.ts"] }, expected: false },
  { id: "notTS", target: "dist/types.txt", config: { include: ["dist/**/*"] }, expected: false },
  {
    id: "explicitNodeModules",
    target: "node_modules/demo/registry.d.ts",
    config: { include: ["node_modules/demo/registry.d.ts"] },
    expected: true,
  },
  {
    id: "wildcardNodeModules",
    target: "node_modules/demo/registry.d.ts",
    config: { include: ["*/demo/registry.d.ts"] },
    expected: false,
  },
  { id: "rootGlob", target: ".agents/types.d.ts", config: { include: ["**/*"] }, expected: false },
  { id: "dotDir", target: ".agents/types.d.ts", config: { include: [".agents"] }, expected: false },
  { id: "defaultInclude", target: "generated/types.d.ts", config: {}, expected: true },
  { id: "defaultFiles", target: "generated/types.d.ts", config: { files: ["consumer.ts"] }, expected: false },
  {
    id: "excludeDefault",
    target: ".agents/types.d.ts",
    config: { include: [".agents/types.d.ts"], exclude: ["**/*.d.ts"] },
    expected: false,
  },
  {
    id: "excludeSlash",
    target: "dist/types.d.ts",
    config: { include: ["dist/**/*.ts"], exclude: ["dist/"] },
    expected: false,
  },
]

const base = (include: readonly string[]) => ({ include })
// The tsconfig template that names the directory of the config tsc was given.
const fromTop = (rest: string) => `\${configDir}/${rest}`
const extendsCases: readonly Case[] = [
  {
    id: "inheritedExclude",
    target: "dist/types.d.ts",
    config: { extends: "./cfg/base" },
    files: { "cfg/base.json": { include: ["../dist/**/*.ts"], exclude: ["../dist"] } },
    expected: false,
  },
  {
    id: "configDir",
    target: ".agents/types.d.ts",
    config: { extends: "./cfg/base" },
    files: { "cfg/base.json": base([fromTop(".agents/*.d.ts")]) },
    expected: true,
  },
  {
    id: "includeArray",
    target: "dist/types.d.ts",
    config: { extends: ["./cfg/a", "./cfg/b"] },
    files: { "cfg/a.json": base(["../dist"]), "cfg/b.json": { exclude: ["../dist"] } },
    expected: false,
  },
  {
    id: "extendsOrder",
    target: ".agents/types.d.ts",
    config: { extends: ["./cfg/a", "./cfg/b"] },
    files: {
      "cfg/shared.json": base(["../.agents/*.d.ts"]),
      "cfg/a.json": { extends: "./shared", include: ["../src"] },
      "cfg/b.json": { extends: "./shared" },
    },
    expected: true,
  },
  {
    id: "baseFiles",
    target: "dist/types.d.ts",
    config: { extends: "./cfg/base", include: ["consumer.ts"], exclude: ["dist"] },
    files: { "cfg/base.json": { files: ["../dist/types.d.ts"] } },
    expected: true,
  },
  {
    id: "basePkg",
    target: ".agents/types.d.ts",
    config: { extends: "@base/config" },
    files: {
      "node_modules/@base/config/package.json": { name: "@base/config", tsconfig: "./prod.json" },
      "node_modules/@base/config/tsconfig.json": base([fromTop(".agents/*.d.ts")]),
      "node_modules/@base/config/prod.json": base([fromTop("consumer.ts")]),
    },
    expected: false,
  },
  {
    id: "basePkgImplicitJson",
    target: ".agents/types.d.ts",
    config: { extends: "@base/config" },
    files: {
      "node_modules/@base/config/package.json": { name: "@base/config", tsconfig: "./prod" },
      "node_modules/@base/config/tsconfig.json": base([fromTop("consumer.ts")]),
      "node_modules/@base/config/prod.json": base([fromTop(".agents/*.d.ts")]),
    },
    expected: true,
  },
]

const cases = [...outDirCases, ...globCases, ...extendsCases]

// tsc reads a config as JSONC: comments and trailing commas, but double-quoted keys and strings. A package.json stays
// strict JSON, or tsc ignores its fields.
const jsonc = (value: object | string, name: string) => {
  if (typeof value === "string" || name.endsWith("package.json")) {
    return typeof value === "string" ? value : JSON.stringify(value)
  }
  return `// ${name}\n${JSON.stringify(value, null, 2).replace(/\n\}$/u, ",\n}")}`
}

describe("inclusionProblem against tsc", () => {
  for (const [pattern, selected] of [
    ["generated/**", false],
    ["generated/**//", false],
    ["generated/**/.", false],
    ["generated\\**", false],
    ["generated\\**\\..\\types.d.ts", true],
    ["generated\\**/../types.d.ts", true],
    ["generated\\**\\types.d.ts", true],
    ["generated/**/../types.d.ts", false],
    ["generated/**/nested/../types.d.ts", false],
    ["generated/**/*.d.ts", true],
    ["src/../generated/**/*.d.ts", true],
  ] as const) {
    it.live(`predicts root selection before and after writing the declaration for ${pattern}`, () =>
      Effect.gen(function* () {
        const { at, write } = yield* project
        const config = at("tsconfig.json")
        const target = at("generated/types.d.ts")
        yield* write("src/consumer.ts", "export {}")
        yield* write("tsconfig.json", JSON.stringify({ include: ["src/consumer.ts", pattern] }))
        const prediction = yield* inclusionProblem(config, target)
        yield* write("generated/types.d.ts", "export {}")
        const listed = yield* tsc(at("."), "--listFilesOnly", "-p", "tsconfig.json")
        const files = listed.text.split("\n")
        expect(files).toContain(at("src/consumer.ts"))
        expect(yield* inclusionProblem(config, at("src/consumer.ts"))).toBeUndefined()
        expect(files.includes(target)).toBe(selected)
        const problem = yield* inclusionProblem(config, target)
        const expected = selected ? undefined : expect.stringMatching(/does not include/u)
        expect({ prediction, problem }).toEqual({ prediction: expected, problem: expected })
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    )
  }

  // tsc drops an exclude with a parent directory after a recursive wildcard, but keeps one that ends in one.
  for (const [pattern, selected] of [
    ["generated/**/../types.d.ts", true],
    ["generated\\**\\..\\types.d.ts", false],
    ["generated\\**/../types.d.ts", false],
    ["generated\\**\\types.d.ts", false],
    ["generated/**/types.d.ts", false],
    ["generated/**", false],
  ] as const) {
    it.live(`agrees with tsc on the exclude ${pattern}`, () =>
      Effect.gen(function* () {
        const { at, write } = yield* project
        const target = at("generated/types.d.ts")
        yield* write("src/consumer.ts", "export {}")
        yield* write("generated/types.d.ts", "export {}")
        yield* write("tsconfig.json", JSON.stringify({ include: ["src/**/*", "generated/**/*"], exclude: [pattern] }))
        const files = (yield* tsc(at("."), "--listFilesOnly", "-p", "tsconfig.json")).text.split("\n")
        expect(files).toContain(at("src/consumer.ts"))
        expect(files.includes(target)).toBe(selected)
        const problem = yield* inclusionProblem(at("tsconfig.json"), target)
        expect(problem).toEqual(selected ? undefined : expect.stringMatching(/excludes/u))
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    )
  }

  it.live(
    "agrees with tsc --listFilesOnly on outDir, globs, extends and package configs written as JSONC",
    () =>
      Effect.gen(function* () {
        const { at, write } = yield* project
        const outcomes = yield* Effect.forEach(
          cases,
          ({ id, target, config, files = {} }) =>
            Effect.gen(function* () {
              const file = (name: string) => `${id}/${name}`
              yield* write(file("tsconfig.json"), jsonc(config, "tsconfig.json"))
              yield* write(file("consumer.ts"), "export {}")
              yield* write(file(target), "export {}")
              for (const [name, value] of Object.entries(files)) {
                yield* write(file(name), jsonc(value, name))
              }
              const listed = yield* tsc(at(id), "--listFilesOnly", "-p", "tsconfig.json")
              const problem = yield* inclusionProblem(at(file("tsconfig.json")), at(file(target)))
              return { id, tsc: listed.text.split("\n").includes(at(file(target))), spindle: problem === undefined }
            }),
          { concurrency: 4 },
        )
        const expected = cases.map(({ id, expected: included }, index) => {
          const fromTsc = included === "host" ? (outcomes[index]?.tsc ?? false) : included
          return { id, tsc: fromTsc, spindle: fromTsc }
        })
        expect(outcomes).toEqual(expected)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    60_000,
  )
})
