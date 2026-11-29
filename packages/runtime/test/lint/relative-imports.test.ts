import { describe, expect, it } from "@effect/vitest"
import { Effect, FileSystem, Path, Schema } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { PlatformLive } from "#platform"

const rejected = [
  'import a from "./a.ts"',
  'export { b } from "../b.ts"',
  'export * from "./c.ts"',
  'type D = import("../d.ts").D',
  "const e = () => import(`./e.ts`)",
  "const f = () => import(`./f.ts`, {})",
  'const g = () => import(`../package.json`, { with: { type: "json" } })',
  "const h = (x: string) =>\n  import(`./$" + "{\n    x\n  }.ts`)",
  "const i = () => import(`./i.ts` as string)",
  'const j = () => import("./" + "j.ts")',
  'const k = () => import(("./k.ts"))',
  String.raw`import s from "\x2e/s.ts"`,
  String.raw`export { t } from "\u002e/t.ts"`,
  String.raw`export * from "\56/u.ts"`,
  String.raw`type V = import("\x2e/v.ts").V`,
  String.raw`const w = () => import("\x2e/w.ts")`,
  "const x = () => import('.\\\n/x.ts')",
  'const y = () => import(new URL("./y.ts", import.meta.url).href)',
  'const z = () => import(({ path: "./z.ts" }).path)',
]

const allowed = [
  'import l from "#runtime/l.ts"',
  'import m from "effect"',
  'type N = import("#runtime/n.ts").N',
  'const o = () => import("@standardagents/spec")',
  'const p = () => import("#runtime/p.ts", {})',
  "const q = (href: string) => import(href)",
  "const r = (url: URL) => import(url.href)",
]

const Report = Schema.Struct({
  diagnostics: Schema.Array(
    Schema.Struct({
      category: Schema.String,
      location: Schema.Struct({ path: Schema.String }),
    }),
  ),
})

// Biome matches biome.json overrides against paths under the config's root, so the scratch root mirrors the config.
const lint = (sources: ReadonlyArray<string>, folder: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* path.fromFileUrl(new URL("../../../../", import.meta.url))
    const scratch = yield* fs.makeTempDirectoryScoped({ prefix: "spindle-lint-" })
    const files = sources.map((_, index) => path.join(folder, `probe-${index}.ts`))
    yield* fs.makeDirectory(path.join(scratch, "packages", "runtime"), { recursive: true })
    yield* fs.copy(path.join(root, "packages", "runtime", "lint"), path.join(scratch, "packages", "runtime", "lint"))
    yield* fs.copyFile(path.join(root, "biome.json"), path.join(scratch, "biome.json"))
    yield* fs.copyFile(path.join(root, ".gitignore"), path.join(scratch, ".gitignore"))
    yield* fs.makeDirectory(path.join(scratch, folder), { recursive: true })
    yield* Effect.forEach(
      sources,
      (source, index) => fs.writeFileString(path.join(scratch, files[index] ?? ""), `${source}\n`),
      { concurrency: "unbounded", discard: true },
    )
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const output = yield* spawner.string(
      ChildProcess.make(
        path.join(root, "node_modules", ".bin", "biome"),
        ["lint", "--vcs-enabled=false", "--reporter=json", "--max-diagnostics=none", ...files],
        { cwd: scratch },
      ),
    )
    const report = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Report))(output.trim().split("\n").at(-1))
    const importFindings = report.diagnostics.filter(
      (diagnostic) => diagnostic.category === "plugin" || diagnostic.category === "lint/style/noRestrictedImports",
    )
    return sources.filter((_, index) =>
      importFindings.some((diagnostic) => diagnostic.location.path.endsWith(`probe-${index}.ts`)),
    )
  }).pipe(Effect.scoped, Effect.provide(PlatformLive))

describe("relative import ban", () => {
  it.effect("rejects every relative module path, however the import spells it", () =>
    Effect.gen(function* () {
      expect(yield* lint(rejected, "packages/runtime/src/probe")).toEqual(rejected)
      expect(yield* lint(rejected, "packages/conformance/src/probe")).toEqual(rejected)
    }),
  )

  it.effect("accepts package paths, bare packages, and a computed path held in a variable", () =>
    Effect.gen(function* () {
      expect(yield* lint(allowed, "packages/runtime/src/probe")).toEqual([])
    }),
  )

  it.effect("leaves the conformance fixtures alone, because Spindle loads them as user code", () =>
    Effect.gen(function* () {
      expect(yield* lint(rejected, "packages/conformance/fixtures/probe")).toEqual([])
    }),
  )
})
