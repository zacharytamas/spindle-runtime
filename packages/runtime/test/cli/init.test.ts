import { describe, expect, it } from "@effect/vitest"
import { Effect, FileSystem, Path } from "effect"
import { PlatformLive } from "#platform"
import { spindle } from "#runtime/test/cli/processes.ts"

const cli = (cwd: string, args: readonly string[]) =>
  Effect.gen(function* () {
    const child = yield* spindle(cwd, args, { cwd })
    const code = yield* child.exit
    return { code, out: child.out, text: [...child.out, ...child.err].join("\n") }
  }).pipe(Effect.timeout("15 seconds"), Effect.scoped)

const linkDependencies = Effect.fn(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const runtime = path.resolve(yield* path.fromFileUrl(new URL("../../", import.meta.url)))
  const nodeModules = path.join(dir, "node_modules")
  yield* fs.makeDirectory(nodeModules, { recursive: true })
  yield* fs.symlink(path.join(runtime, "node_modules/@standardagents"), path.join(nodeModules, "@standardagents"))
  yield* fs.symlink(path.join(runtime, "node_modules/zod"), path.join(nodeModules, "zod"))
  yield* fs.symlink(runtime, path.join(nodeModules, "spindle-runtime"))
})

describe("spindle init", () => {
  it.live(
    "quotes the project directory and validates the default scaffold",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const parent = yield* fs.makeTempDirectoryScoped({ prefix: "spindle-init-" })
        const dir = `${parent}/Sam's $projects`
        const init = yield* cli(parent, ["init", dir, "--name", "triage"])
        expect(init.code, init.text).toBe(0)
        expect(init.text).toContain(`  cd '${parent}/Sam'\\''s $projects'`)
        expect(init.text).toContain(`  npm install
  spindle validate . --list
  spindle types .
  spindle run triage --script scripts/sample.json -m "Save status as ready"`)
        expect(init.out.join("\n")).toContain("OPENROUTER_API_KEY")
        yield* linkDependencies(dir)
        const listed = yield* cli(dir, ["validate", dir, "--list"])
        expect(listed.code, listed.text).toBe(0)
        expect(listed.out).toContainEqual(expect.stringMatching(/^agent\s+triage\s+-\s+triage\s+global$/u))
        expect(listed.out).toContainEqual(expect.stringMatching(/^tool\s+save_note\s+-\s+save_note\s+global$/u))

        yield* fs.writeFileString(`${dir}/agents/agents/triage.ts`, 'throw new Error("Missing refund policy")')
        const broken = yield* cli(dir, ["validate", dir])
        expect(broken.code, broken.text).toBeGreaterThan(0)
        expect(broken.out).toContainEqual(
          expect.stringMatching(/^definition_load_failed error agents\/agents\/triage\.ts .*Missing refund policy/u),
        )
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    20_000,
  )

  it.live(
    "scaffolds a valid project that passes validate, types, and a scripted run",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const parent = yield* fs.makeTempDirectoryScoped({ prefix: "spindle-init-" })
        const dir = path.join(parent, "refund-helper")

        const init = yield* cli(parent, ["init", dir, "--provider", "openai-compatible", "--model", "gpt-4.1-nano"])
        expect(init.code, init.text).toBe(0)
        expect(init.text).toContain("OPENAI_BASE_URL and OPENAI_API_KEY")

        yield* linkDependencies(dir)

        const modelSource = yield* fs.readFileString(path.join(dir, "agents/models/default.ts"))
        expect(modelSource).toContain("openaiCompatible")
        expect(modelSource).toContain('"gpt-4.1-nano"')

        const validated = yield* cli(dir, ["validate", dir, "--list"])
        expect(validated.code, validated.text).toBe(0)
        expect(validated.text).toContain("0 errors, 0 warnings")

        const generated = yield* cli(dir, ["types", dir])
        expect(generated.code, generated.text).toBe(0)

        const checked = yield* cli(dir, ["types", dir, "--check"])
        expect(checked.code, checked.text).toBe(0)

        const ran = yield* cli(dir, [
          "run",
          "refund_helper",
          "--script",
          path.join(dir, "scripts/sample.json"),
          "-m",
          "Save status as ready",
        ])
        expect(ran.code, ran.text).toBe(0)
        expect(ran.out).toContain("Saved status as ready.")
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    30_000,
  )

  it.live(
    "refuses to overwrite existing files without --force and rejects invalid agent names",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "spindle-init-guard-" })

        const bad = yield* cli(dir, ["init", dir, "--name", "Not-Valid"])
        expect(bad.code).toBeGreaterThan(0)
        expect(bad.text).toContain("invalid agent name")

        const first = yield* cli(dir, ["init", dir, "--name", "triage", "--provider", "anthropic"])
        expect(first.code, first.text).toBe(0)

        const sentinel = "// custom edit\n"
        const promptFile = path.join(dir, "agents/prompts/triage.ts")
        yield* fs.writeFileString(promptFile, sentinel)

        const blocked = yield* cli(dir, ["init", dir, "--name", "triage"])
        expect(blocked.code).toBeGreaterThan(0)
        expect(blocked.text).toContain("refusing to overwrite")
        expect(yield* fs.readFileString(promptFile)).toBe(sentinel)

        const forced = yield* cli(dir, ["init", dir, "--name", "triage", "--force"])
        expect(forced.code, forced.text).toBe(0)
        expect(yield* fs.readFileString(promptFile)).toContain("definePrompt")
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    20_000,
  )
})
