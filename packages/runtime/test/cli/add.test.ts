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
  // Stands in for npm: records the spec it was asked for, runs a step, then copies the packages into the project.
  const fakeNpm = Effect.fnUntraced(function* (step = "", packages: readonly string[] = [NAME], after = "") {
    const path = yield* Config.String("PATH")
    const copies = packages.map((name) => `cp -R "${home}/${name === NAME ? "source" : name}" "node_modules/${name}"`)
    const script = [
      "#!/bin/sh",
      `echo "$2" >> "${home}/asked"`,
      step,
      "rm -rf node_modules",
      "mkdir node_modules",
      ...copies,
      after,
    ]
    yield* fs.makeDirectory(`${home}/bin`, { recursive: true })
    yield* fs.writeFileString(`${home}/bin/npm`, `${script.join("\n")}\n`, { mode: 0o755 })
    return { PATH: `${home}/bin:${path}` }
  })
  return { fs, home, source, config, add, addWith, configure, fakeNpm, key: `${home}/.local/state/spindle/mcp.key` }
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

  it.live(
    "refuses an update that breaks a tool registered from the installed version",
    () =>
      Effect.gen(function* () {
        const { fs, source, config, add } = yield* sandbox({ tools: TOOLS })
        const first = yield* add(...ENDPOINT)
        expect(first.code, first.err).toBe(0)
        const before = yield* fs.readFileString(config)

        const manifest = yield* fs.readFileString(`${source}/package.json`)
        yield* fs.writeFileString(
          `${source}/package.json`,
          manifest
            .replace('"entryAgents":["planner"]', '"entryAgents":["designer"]')
            .replace('"plan_upgrade":{"agent":"planner"', '"design":{"agent":"designer"'),
        )
        yield* fs.writeFileString(
          `${source}/index.js`,
          ENTRY.replace('planner: load({\n    name: "planner"', 'designer: load({\n    name: "designer"').replace(
            'entryAgents: ["planner"]',
            'entryAgents: ["designer"]',
          ),
        )
        for (const args of [[], ["--alias", "other"]]) {
          const refused = yield* add(...args)
          expect(refused).toMatchObject({
            code: 1,
            err: expect.stringContaining("does not work with tools.plan_upgrade"),
          })
          expect(refused.out).not.toContain("Installing")
        }
        expect(yield* fs.readFileString(config)).toBe(before)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    120_000,
  )

  it.live(
    "installs a package separately for each operator file, so neither can break the other's tools",
    () =>
      Effect.gen(function* () {
        const { fs, home, source, config, addWith, configure, fakeNpm } = yield* sandbox({ tools: TOOLS })
        const env = yield* fakeNpm()
        yield* configure("")
        const first = yield* addWith(env, ...ENDPOINT)
        expect(first.code, first.err).toBe(0)
        const installed = `${home}/.local/share/spindle/${NAME}/node_modules/${NAME}/package.json`
        const before = yield* fs.readFileString(installed)

        const manifest = yield* fs.readFileString(`${source}/package.json`)
        yield* fs.writeFileString(`${source}/package.json`, manifest.replace('"interactive"', '"reply"'))
        const other = `${home}/other.toml`
        yield* fs.writeFileString(other, "")
        const projectIn = (text: string) => /^project = "(?<project>.+)"$/mu.exec(text)?.groups?.project
        const second = yield* addWith({ ...env, SPINDLE_CONFIG: other }, ...ENDPOINT)
        expect(second.code, second.err).toBe(0)
        const project = projectIn(yield* fs.readFileString(other))
        expect(project).toMatch(new RegExp(`^${home}/.local/share/spindle/_[0-9a-f]{16}/${NAME}$`, "u"))
        expect(yield* fs.exists(`${project}/node_modules/${NAME}/package.json`)).toBe(true)
        expect(yield* fs.readFileString(installed)).toBe(before)
        expect(projectIn(yield* fs.readFileString(config))).toBe(`${home}/.local/share/spindle/${NAME}`)

        const again = yield* addWith({ ...env, SPINDLE_CONFIG: other }, ...ENDPOINT)
        expect(again).toMatchObject({ code: 0, out: expect.stringContaining("already has everything it needs") })
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    60_000,
  )

  it.live(
    "treats every path to one operator file as the same file",
    () =>
      Effect.gen(function* () {
        const { fs, home, config, addWith, fakeNpm } = yield* sandbox({ tools: TOOLS })
        const env = yield* fakeNpm()
        yield* fs.makeDirectory(`${home}/dotfiles`)
        yield* fs.symlink(`${home}/dotfiles`, `${home}/linked`)
        const same = { code: 0, out: expect.stringContaining("already has everything it needs") }

        // The first run creates the file, below a linked folder.
        const created = yield* addWith({ ...env, XDG_CONFIG_HOME: `${home}/linked` }, ...ENDPOINT)
        expect(created.code, created.err).toBe(0)
        const target = `${home}/dotfiles/spindle/config.toml`
        expect(yield* addWith({ ...env, SPINDLE_CONFIG: target })).toMatchObject(same)

        yield* fs.writeFileString(`${target}.lock`, "")
        expect(yield* addWith({ ...env, XDG_CONFIG_HOME: `${home}/linked` })).toMatchObject({
          code: 1,
          err: expect.stringContaining("Another spindle add"),
        })
        yield* fs.remove(`${target}.lock`)

        const linked = `${home}/dotfiles/default.toml`
        yield* fs.writeFileString(linked, "")
        yield* fs.makeDirectory(`${home}/.config/spindle`, { recursive: true })
        yield* fs.symlink(linked, config)
        const usual = yield* addWith(env, ...ENDPOINT)
        expect(usual.code, usual.err).toBe(0)
        expect(yield* fs.readFileString(linked)).toContain(`project = "${home}/.local/share/spindle/${NAME}"`)
        expect(yield* addWith({ ...env, SPINDLE_CONFIG: linked })).toMatchObject(same)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    90_000,
  )

  it.live(
    "keeps one installation when the operator file is a link to a file that does not exist yet",
    () =>
      Effect.gen(function* () {
        const { fs, home, config, addWith, fakeNpm } = yield* sandbox({ tools: TOOLS })
        const env = yield* fakeNpm()
        const same = { code: 0, out: expect.stringContaining("already has everything it needs") }
        yield* fs.makeDirectory(`${home}/.config/spindle`, { recursive: true })
        // Relative to the folder of the link. The target's own folder is missing too.
        yield* fs.symlink("../../dotfiles/spindle.toml", config)
        yield* fs.makeDirectory(`${home}/xdg/spindle`, { recursive: true })
        yield* fs.symlink(`${home}/other/spindle.toml`, `${home}/xdg/spindle/config.toml`)

        for (const [variables, target] of [
          [env, `${home}/dotfiles/spindle.toml`],
          [{ ...env, XDG_CONFIG_HOME: `${home}/xdg` }, `${home}/other/spindle.toml`],
        ] as const) {
          const created = yield* addWith(variables, ...ENDPOINT)
          expect(created.code, created.err).toBe(0)
          expect(yield* fs.readFileString(target)).toContain("[tools.plan_upgrade]")
          expect(yield* addWith(variables)).toMatchObject(same)
          expect(yield* addWith({ ...env, SPINDLE_CONFIG: target })).toMatchObject(same)
        }
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    90_000,
  )

  it.live(
    "keeps rejected connection values out of its errors",
    () =>
      Effect.gen(function* () {
        const { fs, config, add } = yield* sandbox({ tools: TOOLS })
        for (const connection of [
          ["--base-url", "https://gateway.example.com/v1?key=hunter2"],
          ["--base-url", "https://gateway.example.com/v1", "--api-key-env", "sk-hunter2"],
        ]) {
          const refused = yield* add(...connection)
          expect(refused).toMatchObject({ code: 1, err: expect.stringContaining("Spindle changed nothing") })
          expect(refused.out + refused.err).not.toContain("hunter2")
        }
        expect(yield* fs.exists(config)).toBe(false)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    90_000,
  )

  it.live(
    "registers an alias that is also the name of an object's prototype",
    () =>
      Effect.gen(function* () {
        const { fs, config, add } = yield* sandbox({ tools: TOOLS })
        const added = yield* add(...ENDPOINT, "--alias", "__proto__")
        expect(added.code, added.err).toBe(0)
        expect(yield* fs.readFileString(config)).toContain("[tools.__proto__]")
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    60_000,
  )

  it.live(
    "installs the files it checked, asks npm only once and keeps other files in the project",
    () =>
      Effect.gen(function* () {
        const { fs, home, addWith, fakeNpm } = yield* sandbox({ tools: TOOLS })
        const project = `${home}/.local/share/spindle/${NAME}`
        const helper = `${project}/node_modules/helper.txt`
        // Each run of npm resolves a newer dependency than the one before.
        const env = yield* fakeNpm("", [NAME], `wc -l < "${home}/asked" | tr -d " " > node_modules/helper.txt`)
        const first = yield* addWith(env, ...ENDPOINT)
        expect(first.code, first.err).toBe(0)
        expect(yield* fs.readFileString(helper)).toBe("1\n")
        yield* fs.writeFileString(`${project}/notes.txt`, "mine")

        const second = yield* addWith(env)
        expect(second.code, second.err).toBe(0)
        expect(yield* fs.readFileString(helper)).toBe("2\n")
        expect(yield* fs.readFileString(`${project}/notes.txt`)).toBe("mine")
        expect(yield* fs.readDirectory(`${home}/.local/share/spindle`)).toStrictEqual([NAME])
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    60_000,
  )

  it.live(
    "leaves the installed agent alone when the operator file changed during the checks",
    () =>
      Effect.gen(function* () {
        const { fs, home, config, addWith, configure, fakeNpm } = yield* sandbox({ tools: TOOLS })
        yield* configure("# mine\n")
        const env = yield* fakeNpm(`echo "# theirs" >> "${config}"`)
        expect(yield* addWith(env, ...ENDPOINT)).toMatchObject({
          code: 1,
          err: expect.stringContaining("changed while Spindle was checking"),
        })
        expect(yield* fs.readFileString(config)).toBe("# mine\n# theirs\n")
        expect(yield* fs.exists(`${home}/.local/share/spindle/${NAME}`)).toBe(false)
        expect(yield* fs.exists(`${config}.lock`)).toBe(false)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    30_000,
  )

  it.live(
    "adds nothing while another command holds the operator file's lock, and releases its own",
    () =>
      Effect.gen(function* () {
        const { fs, home, config, addWith, configure, fakeNpm } = yield* sandbox({ tools: TOOLS })
        const env = yield* fakeNpm()
        const lock = `${config}.lock`
        yield* configure("# mine\n")
        yield* fs.writeFileString(lock, "")
        expect(yield* addWith(env, ...ENDPOINT)).toMatchObject({ code: 1, err: expect.stringContaining(lock) })
        expect(yield* fs.readFileString(config)).toBe("# mine\n")
        expect(yield* fs.exists(lock)).toBe(true)
        expect(yield* fs.exists(`${home}/.local/share/spindle/${NAME}`)).toBe(false)

        yield* fs.remove(lock)
        const added = yield* addWith(env, ...ENDPOINT)
        expect(added.code, added.err).toBe(0)
        expect(yield* fs.readFileString(config)).toContain("[tools.plan_upgrade]")
        expect(yield* fs.exists(lock)).toBe(false)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    60_000,
  )

  it.live(
    "routes the models of a dependency only when the package uses its agents",
    () =>
      Effect.gen(function* () {
        const helper = "standardagent-helper"
        const { fs, home, source, addWith, fakeNpm } = yield* sandbox({ tools: TOOLS })
        const manifest = yield* fs.readFileString(`${source}/package.json`)
        yield* fs.makeDirectory(`${home}/${helper}`)
        yield* fs.writeFileString(`${home}/${helper}/package.json`, manifest.replaceAll(NAME, helper))
        yield* fs.writeFileString(
          `${home}/${helper}/index.js`,
          ENTRY.replaceAll(NAME, helper).replace('model: "plan-1"', 'model: "help-1"'),
        )
        const env = yield* fakeNpm("", [NAME, helper])

        const unused = yield* addWith(env, ...ENDPOINT, "--dry-run")
        expect(unused.code, unused.err).toBe(0)
        expect(unused.out).toContain('model = "plan-1"')
        expect(unused.out).not.toContain("help-1")

        const delegating = `sideA: { subagents: [{ agent: "${helper}/planner" }], prompt`
        yield* fs.writeFileString(`${source}/index.js`, ENTRY.replace("sideA: { prompt", delegating))
        const used = yield* addWith(env, ...ENDPOINT, "--dry-run")
        expect(used.code, used.err).toBe(0)
        expect(used.out).toContain('model = "help-1"')
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    60_000,
  )

  it.live(
    "names the default operator file in the client settings when SPINDLE_CONFIG selected it",
    () =>
      Effect.gen(function* () {
        const { home, config, addWith, configure } = yield* sandbox({ tools: TOOLS })
        yield* configure("")
        const added = yield* addWith({ SPINDLE_CONFIG: config, XDG_CONFIG_HOME: `${home}/xdg` }, ...ENDPOINT)
        expect(added.code, added.err).toBe(0)
        expect(added.out).toContain(`-e SPINDLE_CONFIG=${config}`)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    60_000,
  )
})
