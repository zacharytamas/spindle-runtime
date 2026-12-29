import { describe, expect, it } from "@effect/vitest"
import { Config, Effect, FileSystem } from "effect"
import { PlatformLive } from "#platform"
import { spindle } from "#runtime/test/cli/processes.ts"

const NAME = "standardagent-planner"

// A package without dependencies, so npm needs no network. Its provider carries the mark of a built-in one.
const ENTRY = `
const provider = Object.defineProperty(() => ({}), Symbol.for("spindle-runtime/builtin-provider/v1"), {
  value: "openai_compatible",
})
const load = (value) => async () => value
export const agents = {
  planner: load({
    name: "planner",
    toolDescription: "Plan an upgrade.",
    sideA: { prompt: "planner", stopTool: "ask", stopToolResponseProperty: "turn" },
    sideB: { human: true },
  }),
}
export const prompts = {
  planner: load({ name: "planner", toolDescription: "Plan", prompt: "Plan.", model: "planner", tools: ["ask"] }),
}
export const models = { planner: load({ name: "planner", provider, model: "plan-1" }) }
export const tools = {
  ask: load({ description: "Ask", execute: async () => ({ status: "success", result: "{}" }) }),
}
export const hooks = {}
export const handlers = {}
export const __meta = { packageId: "${NAME}", version: "1.0.0", entryAgents: ["planner"], packedAt: 0 }
`

const TOOLS = { plan_upgrade: { agent: "planner", completion: "interactive" } }
const ENDPOINT = ["--connection", "work", "--base-url", "https://gateway.example.com/v1", "--api-key-env", "WORK_KEY"]

const sandbox = Effect.fn(function* (declared: object) {
  const fs = yield* FileSystem.FileSystem
  const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "spindle-add-test-" }))
  const source = `${home}/source`
  yield* fs.makeDirectory(source)
  yield* fs.writeFileString(`${source}/index.js`, ENTRY)
  yield* fs.writeFileString(
    `${source}/package.json`,
    JSON.stringify({
      name: NAME,
      version: "1.0.0",
      type: "module",
      main: "./index.js",
      keywords: ["standardagent"],
      standardagent: { entryAgents: ["planner"] },
      spindle: declared,
    }),
  )
  const config = `${home}/.config/spindle/config.toml`
  const addWith = (env: Record<string, string>, ...args: readonly string[]) =>
    Effect.gen(function* () {
      const child = yield* spindle(home, ["add", `${NAME}@file:${source}`, ...args], {
        cwd: home,
        env: { HOME: home, XDG_CONFIG_HOME: "", SPINDLE_CONFIG: "", npm_config_cache: `${home}/npm`, ...env },
      })
      return { code: yield* child.exit, out: child.out.join("\n"), err: child.err.join("\n") }
    }).pipe(Effect.scoped)
  const add = (...args: readonly string[]) => addWith({}, ...args)
  const configure = Effect.fnUntraced(function* (text: string) {
    yield* fs.makeDirectory(`${home}/.config/spindle`, { recursive: true })
    yield* fs.writeFileString(config, text)
  })
  return { fs, home, source, config, add, addWith, configure, key: `${home}/.local/state/spindle/mcp.key` }
})

describe("spindle add", () => {
  it.live(
    "installs and registers a package, keeps the operator's file, and changes nothing the second time",
    () =>
      Effect.gen(function* () {
        const { fs, home, config, add, configure, key } = yield* sandbox({ tools: TOOLS })
        const before = '# my settings\n[tools.other]\nproject = "/opt/other"\nagent = "other" # keep'
        yield* configure(before)

        const first = yield* add(...ENDPOINT)
        expect(first.code, first.err).toBe(0)
        const written = yield* fs.readFileString(config)
        const project = `${home}/.local/share/spindle/${NAME}`
        expect(written).toBe(`${before}

[providers.work]
type = "openai-compatible"
base_url = "https://gateway.example.com/v1"
api_key_env = "WORK_KEY"

[[routes]]
provider = "openai_compatible"
model = "plan-1"
via = "work"

[tools.plan_upgrade]
project = "${project}"
agent = "${NAME}/planner"
input = "message"
completion = "interactive"
`)
        expect(first.out).not.toContain("SPINDLE_CONFIG")
        expect(first.out).toContain('env_vars = [ "WORK_KEY" ]')
        expect(first.out).toContain(`claude mcp add --scope user spindle -e SPINDLE_ENCRYPTION_KEY_FILE=${key} --`)
        const secret = yield* fs.readFileString(key)
        expect(secret).toMatch(/^[A-Za-z0-9+/]{43}=\n$/u)
        expect(first.out).not.toContain(secret.trim())
        const modes = yield* Effect.forEach([key, `${home}/.local/state/spindle/sessions`], (file) => fs.stat(file), {
          concurrency: 1,
        })
        expect(modes.map(({ mode }) => mode % 0o1000)).toStrictEqual([0o600, 0o700])

        const second = yield* add(...ENDPOINT)
        expect(second).toMatchObject({
          code: 0,
          out: expect.stringContaining("already has everything it needs"),
          err: expect.stringContaining("connection flags were not used"),
        })
        expect([yield* fs.readFileString(config), yield* fs.readFileString(key)]).toStrictEqual([written, secret])
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    90_000,
  )

  it.live(
    "writes nothing for a dry run, a missing endpoint, a taken alias or a file it cannot extend",
    () =>
      Effect.gen(function* () {
        const { fs, home, config, add, configure, key } = yield* sandbox({ tools: TOOLS })
        const dry = yield* add(...ENDPOINT, "--dry-run")
        expect(dry.code, dry.err).toBe(0)
        expect(dry.out).toContain("[tools.plan_upgrade]")
        expect(yield* fs.exists(`${home}/.local`)).toBe(false)
        expect(yield* fs.exists(config)).toBe(false)

        const unattended = yield* add()
        expect(unattended).toMatchObject({ code: 1, err: expect.stringContaining("Pass --base-url") })
        expect(yield* fs.exists(config)).toBe(false)

        for (const [text, message] of [
          ['[tools.plan_upgrade]\nproject = "/opt/mine"\nagent = "mine"\n', "already registers plan_upgrade"],
          ['tools = { other = { project = "/opt/other", agent = "other" } }\n', "Spindle changed nothing"],
        ] as const) {
          yield* configure(text)
          const refused = yield* add(...ENDPOINT)
          expect(refused).toMatchObject({ code: 1, err: expect.stringContaining(message) })
          expect(yield* fs.readFileString(config)).toBe(text)
        }
        expect(yield* fs.exists(key)).toBe(false)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    120_000,
  )

  it.live(
    "refuses a package that does not say how to register its agent",
    () =>
      Effect.gen(function* () {
        const silent = yield* sandbox({})
        expect(yield* silent.add(...ENDPOINT, "--dry-run")).toMatchObject({
          code: 1,
          err: expect.stringContaining("declares no spindle.tools"),
        })
        const wrong = yield* sandbox({ tools: { plan: { agent: "missing" } } })
        expect(yield* wrong.add(...ENDPOINT, "--dry-run")).toMatchObject({
          code: 1,
          err: expect.stringContaining("one of its entry agents in spindle.tools.plan.agent"),
        })
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    90_000,
  )

  it.live(
    "leaves the installed agent alone when the new version does not pass its checks",
    () =>
      Effect.gen(function* () {
        const { fs, home, source, config, add } = yield* sandbox({ tools: TOOLS })
        const first = yield* add(...ENDPOINT)
        expect(first.code, first.err).toBe(0)
        const project = `${home}/.local/share/spindle/${NAME}`
        const manifest = yield* fs.readFileString(`${source}/package.json`)
        // npm links a local directory, so give the project a copy that stays at the first version.
        yield* fs.remove(`${project}/node_modules/${NAME}`, { recursive: true })
        yield* fs.copy(source, `${project}/node_modules/${NAME}`)
        const installed = Effect.all(
          [
            fs.readFileString(`${project}/node_modules/${NAME}/package.json`),
            fs.readFileString(`${project}/node_modules/${NAME}/index.js`),
            fs.readFileString(config),
          ],
          { concurrency: 1 },
        )
        const before = yield* installed

        yield* fs.writeFileString(`${source}/package.json`, manifest.replace('"interactive"', '"reply"'))
        expect(yield* add()).toMatchObject({
          code: 1,
          err: expect.stringContaining("This version registers plan_upgrade differently"),
        })
        expect(yield* installed).toStrictEqual(before)

        yield* fs.writeFileString(`${source}/package.json`, manifest)
        yield* fs.writeFileString(`${source}/index.js`, 'throw new Error("broken release")')
        expect(yield* add()).toMatchObject({ code: 1, err: expect.stringContaining("broken release") })
        expect(yield* installed).toStrictEqual(before)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    120_000,
  )

  it.live(
    "names the operator file in the client settings when it is not the default one",
    () =>
      Effect.gen(function* () {
        const { fs, home, config, addWith } = yield* sandbox({ tools: TOOLS })
        const added = yield* addWith({ XDG_CONFIG_HOME: `${home}/xdg` }, ...ENDPOINT)
        expect(added.code, added.err).toBe(0)
        const file = `${home}/xdg/spindle/config.toml`
        expect(added.out).toContain(`SPINDLE_CONFIG = "${file}"`)
        expect(added.out).toContain(`-e SPINDLE_CONFIG=${file}`)
        expect(yield* fs.exists(file)).toBe(true)
        expect(yield* fs.exists(config)).toBe(false)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    60_000,
  )

  it.live(
    "asks npm for the latest version unless the operator names one, so adding again updates",
    () =>
      Effect.gen(function* () {
        const { fs, home } = yield* sandbox({ tools: TOOLS })
        const path = yield* Config.String("PATH")
        // Stands in for npm: prints its arguments and fails.
        yield* fs.makeDirectory(`${home}/bin`)
        yield* fs.writeFileString(`${home}/bin/npm`, '#!/bin/sh\necho "asked for $2" >&2\nexit 1\n', { mode: 0o755 })
        for (const [spec, asked] of [
          [NAME, `${NAME}@latest`],
          [`@acme/${NAME}`, `@acme/${NAME}@latest`],
          [`${NAME}@1.2.3`, `${NAME}@1.2.3`],
        ] as const) {
          const child = yield* spindle(home, ["add", spec, "--dry-run"], {
            cwd: home,
            env: { HOME: home, XDG_CONFIG_HOME: "", SPINDLE_CONFIG: "", PATH: `${home}/bin:${path}` },
          })
          expect(yield* child.exit).toBe(1)
          expect(child.err.join("\n")).toMatch(new RegExp(`asked for ${asked}$`, "mu"))
        }
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    30_000,
  )
})
