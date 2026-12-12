import { describe, expect, it } from "@effect/vitest"
import { Duration, Effect } from "effect"
import { PlatformLive, platformName } from "#platform"
import { spindle } from "#runtime/test/cli/processes.ts"
import { command, compile, populated, project, tool, tsc } from "#runtime/test/registry/typegen-fixture.ts"

const types = (root: string, ...args: string[]) =>
  Effect.gen(function* () {
    const child = yield* spindle(root, ["types", root, ...args], { cwd: root })
    const code = yield* child.exit
    return { code, text: [...child.out, ...child.err].join("\n") }
  }).pipe(Effect.timeout("10 seconds"), Effect.scoped)

describe("spindle types", () => {
  it.live(
    "builds the CLI and generates the default declaration in the working directory for a real tsc consumer",
    () =>
      Effect.gen(function* () {
        const { root, fs, runtime, write } = yield* populated
        // Build outside the checkout so the test cannot use stale dist files or race another build.
        const pkg = yield* fs.makeTempDirectoryScoped({ prefix: "spindle-built-" })
        yield* fs.copy(`${runtime}/package.json`, `${pkg}/package.json`)
        yield* fs.symlink(`${runtime}/node_modules`, `${pkg}/node_modules`)
        const built = yield* tsc(runtime, "-p", "tsconfig.build.json", "--outDir", `${pkg}/dist`, "--noCheck")
        expect(built.code, built.text).toBe(0)
        const cli = [platformName, `${pkg}/dist/cli/main.js`, "types"]
        const [elapsed, result] = yield* Effect.timed(command(root, cli))
        expect(result.code, result.text).toBe(0)
        yield* Effect.logInfo(`${platformName} spindle types (including startup): ${Duration.toMillis(elapsed)} ms`)
        yield* write(
          "consumer.ts",
          `import "@standardagents/spec"
          const agent: StandardAgentSpec.Agents = "local/front"
          const field: StandardAgentSpec.SchemaFields<"@team/standardagent-research/front"> = "subject"
          // @ts-expect-error A missing augmentation would allow this private agent.
          const hidden: StandardAgentSpec.Agents = "local/helper"`,
        )
        const checked = yield* compile(root)
        expect(checked.code, checked.text).toBe(0)
        const current = yield* command(pkg, [...cli, root, "--check"])
        expect(current.code, current.text).toBe(0)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    65_000,
  )
})

describe("spindle types --check", () => {
  it.live(
    "leaves absent, current and stale files untouched",
    () =>
      Effect.gen(function* () {
        const { root, at, fs, output, write } = yield* project
        yield* write("agents/tools/lookup.ts", tool)
        const missing = yield* types(root, "--check")
        expect(missing.code, missing.text).toBeGreaterThan(0)
        expect(missing.text).toContain("types.d.ts")
        expect(yield* fs.exists(at(".agents"))).toBe(false)
        const created = yield* types(root)
        expect(created.code, created.text).toBe(0)
        const original = yield* fs.readFileString(output)
        yield* fs.utimes(output, 1, 1)
        const { ino, mtime } = yield* fs.stat(output)
        const current = yield* types(root, "--check")
        expect(current.code, current.text).toBe(0)
        expect(yield* fs.stat(output)).toMatchObject({ ino, mtime })
        yield* write("agents/tools/added.ts", tool)
        const stale = yield* types(root, "--check")
        expect(stale.code).toBeGreaterThan(0)
        expect(stale.text).toContain("types.d.ts")
        expect(yield* fs.readFileString(output)).toBe(original)
        expect(yield* fs.stat(output)).toMatchObject({ ino, mtime })
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    45_000,
  )

  it.live(
    "preserves the previous declaration and diagnoses a fatal definition error during generation",
    () =>
      Effect.gen(function* () {
        const { root, at, fs, output, write } = yield* project
        yield* write("agents/tools/lookup.ts", tool)
        const created = yield* types(root)
        expect(created.code, created.text).toBe(0)
        const original = yield* fs.readFileString(output)
        expect(original).toContain("lookup")
        yield* fs.utimes(output, 1, 1)
        const { ino, mtime } = yield* fs.stat(output)
        yield* fs.remove(at("agents/tools/lookup.ts"))
        yield* write("agents/tools/broken.ts", 'throw new Error("definition failed")')
        const failed = yield* types(root)
        expect(failed.code).toBeGreaterThan(0)
        expect(failed.text).toContain("broken.ts")
        expect(yield* fs.readFileString(output)).toBe(original)
        expect(yield* fs.stat(output)).toMatchObject({ ino, mtime })
        expect(yield* fs.readDirectory(at(".agents"))).toEqual(["types.d.ts"])
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    25_000,
  )
})

describe("spindle types --out", () => {
  it.live(
    "warns on generation and rejects a current custom output excluded by an inherited JSON5 config",
    () =>
      Effect.gen(function* () {
        const { root, at, fs, output, write } = yield* project
        const out = "generated/nested/registry.d.ts"
        const args = ["--out", out]
        yield* write("tsconfig.json", "{ extends: './config/base.json', }")
        yield* write("config/base.json", "{ extends: './shared/paths.json', exclude: ['../generated/nested'], }")
        yield* write("config/shared/paths.json", "{ /* inherited */ include: ['../../generated/**/*.d.ts'], }")
        yield* write("agents/tools/lookup.ts", tool)
        const excluded = yield* types(root, ...args)
        expect(excluded.code, excluded.text).toBe(0)
        expect(excluded.text).toMatch(/warn/iu)
        expect(excluded.text).toContain("registry.d.ts")
        expect(excluded.text).toMatch(/tsconfig|exclud|includ/iu)
        expect(yield* fs.exists(output)).toBe(false)
        const original = yield* fs.readFileString(at(out))
        expect(original).toContain("lookup")
        yield* fs.utimes(at(out), 1, 1)
        const { ino, mtime } = yield* fs.stat(at(out))
        const check = types(root, ...args, "--check")
        const rejected = yield* check
        expect(rejected.code).toBeGreaterThan(0)
        expect(rejected.text).toMatch(/tsconfig|exclud|includ/iu)
        expect(yield* fs.readFileString(at(out))).toBe(original)
        expect(yield* fs.stat(at(out))).toMatchObject({ ino, mtime })
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    25_000,
  )
})

describe("spindle types config inheritance", () => {
  it.live(
    "resolves inherited JSON5 include and files from each declaring config and honors child overrides",
    () =>
      Effect.gen(function* () {
        const { root, write } = yield* project
        const args = ["--out", "generated/nested/registry.d.ts"]
        yield* write("config/base.json", "{ extends: './shared/paths.json', exclude: ['../generated/nested'], }")
        yield* write("config/shared/paths.json", "{ /* inherited */ include: ['../../generated/**/*.d.ts'], }")
        yield* write("tsconfig.json", "{ extends: './config/base.json', exclude: [], }")
        const created = yield* types(root, ...args)
        expect(created.code, created.text).toBe(0)
        const check = types(root, ...args, "--check")
        const included = yield* check
        expect(included.code, included.text).toBe(0)
        yield* write("tsconfig.json", "{ extends: './config/base.json', include: ['src'], }")
        yield* write("config/base.json", "{ extends: './shared/paths.json', exclude: [], }")
        expect((yield* check).code).toBeGreaterThan(0)
        // Explicit files survive an exclude and are relative to the config that declared them.
        yield* write("config/base.json", "{ files: ['../generated/nested/registry.d.ts'], exclude: ['../generated'], }")
        const explicit = yield* check
        expect(explicit.code, explicit.text).toBe(0)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    45_000,
  )
})
