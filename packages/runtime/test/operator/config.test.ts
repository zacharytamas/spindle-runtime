import { assert, describe, expect, it } from "@effect/vitest"
import { ConfigProvider, Effect, FileSystem, Path } from "effect"
import { PlatformLive } from "#platform"
import { loadOperatorConfig } from "#runtime/operator/config.ts"
import { routeKey } from "#runtime/providers/connection.ts"
import { describeCause } from "#runtime/untrusted.ts"

const VALID = `
[providers.work]
type = "openai-compatible"
base_url = "https://gateway.example.com/v1 "
api_key_env = "WORK_LLM_API_KEY"

[providers.local]
type = "openai-compatible"
base_url = "http://127.0.0.1:8317/v1"

[providers.direct]
type = "anthropic"

[[routes]]
provider = "openai_compatible"
model = "gpt-4.1-mini"
via = "work"

[[routes]]
provider = "openai_compatible"
model = "org/local-model"
via = "local"

[[routes]]
provider = "anthropic"
model = "claude-haiku-4-5"
via = "direct"
`

// Writes `text` (when given) to `<dir>/<relative>` and loads the operator file with only `env(dir)` in the environment.
const load = (
  env: (dir: string) => Record<string, string>,
  text?: string | Uint8Array,
  relative = "spindle/config.toml",
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const dir = yield* fs.makeTempDirectoryScoped()
    if (text !== undefined) {
      const file = path.join(dir, relative)
      yield* fs.makeDirectory(path.dirname(file), { recursive: true })
      yield* fs.writeFile(file, typeof text === "string" ? new TextEncoder().encode(text) : text)
    }
    return yield* loadOperatorConfig.pipe(
      Effect.mapError((error) => describeCause(error)),
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(env(dir)))),
      Effect.result,
    )
  }).pipe(Effect.scoped, Effect.provide(PlatformLive))

const xdg = (dir: string) => ({ XDG_CONFIG_HOME: dir })

const failure = (text: string) =>
  load(xdg, text).pipe(
    Effect.map((result) => {
      expect(result._tag).toBe("Failure")
      return result._tag === "Failure" ? result.failure : ""
    }),
  )

describe("operator routes", () => {
  it.effect("follows an operator symlink but refuses a file replaced after inspection", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped()
      const file = `${dir}/config.toml`
      const link = `${dir}/operator.toml`
      const replacement = `${dir}/new.toml`
      yield* fs.writeFileString(file, VALID)
      yield* fs.symlink(file, link)
      const read = loadOperatorConfig.pipe(
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord({ SPINDLE_CONFIG: link }))),
      )
      expect((yield* read).routes.size).toBe(3)
      yield* fs.writeFileString(replacement, VALID)
      const stat = (path: string) => fs.stat(path).pipe(Effect.tap(() => fs.rename(replacement, file)))
      const result = yield* read.pipe(Effect.provideService(FileSystem.FileSystem, { ...fs, stat }), Effect.result)
      expect(result).toMatchObject({ _tag: "Failure", failure: `Could not read the Spindle configuration ${link}` })
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("requires a regular file for operator configuration", () =>
    Effect.gen(function* () {
      const result = yield* load((dir) => ({ SPINDLE_CONFIG: dir }))
      assert(result._tag === "Failure")
      expect(result.failure).toContain("regular file")
    }),
  )

  it.effect("rejects malformed UTF-8 instead of silently changing a model ID", () =>
    Effect.gen(function* () {
      const config = VALID.replace("org/local-model", "org/café")
      const utf8 = yield* load(xdg, config)
      assert(utf8._tag === "Success")
      expect(utf8.success.routes.get(routeKey("openai_compatible", "org/café"))?.via).toBe("local")
      const latin1 = yield* load(
        xdg,
        Uint8Array.from(config, (character) => character.codePointAt(0) ?? 0),
      )
      assert(latin1._tag === "Failure")
      expect(latin1.failure).toContain("UTF-8")
    }),
  )

  it.effect("reads routes from XDG_CONFIG_HOME and keeps a keyless custom endpoint keyless", () =>
    Effect.gen(function* () {
      const result = yield* load(xdg, VALID)
      assert(result._tag === "Success")
      const { routes } = result.success
      expect(routes.get(routeKey("openai_compatible", "gpt-4.1-mini"))).toStrictEqual({
        provider: "openai_compatible",
        model: "gpt-4.1-mini",
        via: "work",
        baseUrl: "https://gateway.example.com/v1",
        apiKeyEnv: "WORK_LLM_API_KEY",
      })
      expect(routes.get(routeKey("openai_compatible", "org/local-model"))).toStrictEqual({
        provider: "openai_compatible",
        model: "org/local-model",
        via: "local",
        baseUrl: "http://127.0.0.1:8317/v1",
      })
      expect(routes.get(routeKey("anthropic", "claude-haiku-4-5"))).toStrictEqual({
        provider: "anthropic",
        model: "claude-haiku-4-5",
        via: "direct",
      })
    }),
  )

  it.effect("returns no routes when no default file exists, and never reads the working directory", () =>
    Effect.gen(function* () {
      for (const result of [yield* load(xdg), yield* load(() => ({}))]) {
        assert(result._tag === "Success")
        expect(result.success).toStrictEqual({ routes: new Map(), tools: new Map() })
      }
    }),
  )

  it.effect("prefers an explicit SPINDLE_CONFIG, then XDG_CONFIG_HOME, then HOME, then USERPROFILE", () =>
    Effect.gen(function* () {
      const explicit = yield* load(
        (dir) => ({ SPINDLE_CONFIG: `${dir}/elsewhere.toml`, XDG_CONFIG_HOME: dir }),
        VALID,
        "elsewhere.toml",
      )
      expect(explicit._tag === "Success" ? explicit.success.routes.size : 0).toBe(3)
      const home = yield* load(
        (dir) => ({ HOME: dir, XDG_CONFIG_HOME: "relative" }),
        VALID,
        ".config/spindle/config.toml",
      )
      expect(home._tag === "Success" ? home.success.routes.size : 0).toBe(3)
      const profile = yield* load((dir) => ({ USERPROFILE: dir }), VALID, ".config/spindle/config.toml")
      expect(profile._tag === "Success" ? profile.success.routes.size : 0).toBe(3)
    }),
  )

  it.effect("fails on a missing explicit file or a relative SPINDLE_CONFIG", () =>
    Effect.gen(function* () {
      expect(yield* load((dir) => ({ SPINDLE_CONFIG: `${dir}/absent.toml` }))).toMatchObject({ _tag: "Failure" })
      expect(yield* load(() => ({ SPINDLE_CONFIG: "config.toml" }))).toMatchObject({
        _tag: "Failure",
        failure: "SPINDLE_CONFIG must be an absolute path",
      })
    }),
  )

  it.effect("rejects malformed TOML without echoing the file", () =>
    Effect.gen(function* () {
      const message = yield* failure(`api_key = "sk-secret-value"\n[[routes]\n`)
      expect(message).toMatch(/Malformed TOML in .* at line 2/u)
      expect(message).not.toContain("sk-secret")
    }),
  )

  it.effect.each([
    ["an unknown top-level field", `secret = "sk-hidden"`, /unknown field "secret"/u],
    [
      "an unknown connection field",
      `[providers.a]\ntype = "anthropic"\napi_key = "sk-hidden"`,
      /unknown field "api_key"/u,
    ],
    [
      "remote_model",
      `[providers.a]\ntype = "anthropic"\n[[routes]]\nprovider = "anthropic"\nmodel = "m"\nvia = "a"\nremote_model = "x"`,
      /remote_model is not supported/u,
    ],
    ["an unknown connection type", `[providers.a]\ntype = "openai"`, /type must be/u],
    ["an unknown destination", `[[routes]]\nprovider = "anthropic"\nmodel = "m"\nvia = "missing"`, /via must name/u],
    [
      "an unknown source provider",
      `[providers.a]\ntype = "anthropic"\n[[routes]]\nprovider = "openai"\nmodel = "m"\nvia = "a"`,
      /provider must be/u,
    ],
    [
      "a cross-protocol route",
      `[providers.a]\ntype = "openrouter"\n[[routes]]\nprovider = "anthropic"\nmodel = "m"\nvia = "a"`,
      /does not speak the anthropic protocol/u,
    ],
    [
      "a duplicate source pair",
      `[providers.a]\ntype = "anthropic"\n[[routes]]\nprovider = "anthropic"\nmodel = "m"\nvia = "a"\n[[routes]]\nprovider = "anthropic"\nmodel = "m"\nvia = "a"`,
      /already exists/u,
    ],
    [
      "a keyless custom Anthropic endpoint",
      `[providers.a]\ntype = "anthropic"\nbase_url = "https://proxy.example.com"`,
      /needs api_key_env/u,
    ],
    [
      "a keyless custom OpenRouter endpoint",
      `[providers.a]\ntype = "openrouter"\nbase_url = "https://proxy.example.com"`,
      /needs api_key_env/u,
    ],
    [
      "plain http off loopback",
      `[providers.a]\ntype = "openai-compatible"\nbase_url = "http://gateway.example.com/v1"`,
      /must use https/u,
    ],
    [
      "URL credentials",
      `[providers.a]\ntype = "openai-compatible"\nbase_url = "https://user:sk-hidden@example.com/v1"`,
      /credentials/u,
    ],
    [
      "a query string",
      `[providers.a]\ntype = "openai-compatible"\nbase_url = "https://example.com/v1?key=sk-hidden"`,
      /a query/u,
    ],
    [
      "an empty fragment",
      `[providers.a]\ntype = "openai-compatible"\nbase_url = "https://example.com/v1#"`,
      /a fragment/u,
    ],
    [
      "a non-name key selector",
      `[providers.a]\ntype = "anthropic"\napi_key_env = "sk-hidden value"`,
      /environment variable name/u,
    ],
    [
      "SPINDLE_ENCRYPTION_KEY",
      `[providers.a]\ntype = "anthropic"\napi_key_env = "SPINDLE_ENCRYPTION_KEY"`,
      /Spindle setting/u,
    ],
    [
      "SPINDLE_ENCRYPTION_KEY_FILE",
      `[providers.a]\ntype = "anthropic"\napi_key_env = "SPINDLE_ENCRYPTION_KEY_FILE"`,
      /Spindle setting/u,
    ],
    ["SPINDLE_CONFIG", `[providers.a]\ntype = "anthropic"\napi_key_env = "SPINDLE_CONFIG"`, /Spindle setting/u],
  ] as const)("rejects %s without echoing values", ([, text, pattern]) =>
    Effect.gen(function* () {
      const message = yield* failure(text)
      expect(message).toMatch(/^Invalid Spindle configuration /u)
      expect(message).toMatch(pattern)
      expect(message).not.toContain("sk-hidden")
    }),
  )
})

const TOOL = `[tools.ask]
project = "/opt/agents/Package Expert"
agent = "package_api_expert"`

describe("operator tool registrations", () => {
  it.effect("reads tools and routes together, preserving aliases separately from shared settings IDs", () =>
    Effect.gen(function* () {
      const result = yield* load(
        xdg,
        `${VALID}
${TOOL}
config_id = "acme.expert"
input = "message"

[tools."ask.more"]
project = "/opt/other"
agent = "helpers/expert"
config_id = "acme.expert"
description = "Check an API"
input = "structured"
completion = "reply"

[tools.plan]
project = "/opt/other"
agent = "planner"
completion = "interactive"`,
      )
      assert(result._tag === "Success")
      const { tools, routes } = result.success
      expect(routes.size).toBe(3)
      expect(tools.get("ask")).toStrictEqual({
        project: "/opt/agents/Package Expert",
        agent: "package_api_expert",
        configId: "acme.expert",
        input: "message",
        completion: "session",
      })
      expect(tools.get("plan")?.completion).toBe("interactive")
      expect(tools.get("ask.more")).toStrictEqual({
        project: "/opt/other",
        agent: "helpers/expert",
        configId: "acme.expert",
        description: "Check an API",
        input: "structured",
        completion: "reply",
      })
    }),
  )

  it.effect("accepts a tools-only file and leaves omitted settings absent", () =>
    Effect.gen(function* () {
      const result = yield* load(xdg, TOOL)
      assert(result._tag === "Success")
      expect(result.success.routes.size).toBe(0)
      expect(result.success.tools.get("ask")).toStrictEqual({
        project: "/opt/agents/Package Expert",
        agent: "package_api_expert",
        input: "message",
        completion: "session",
      })
    }),
  )

  it.effect("rejects duplicate aliases without replacing a registration", () =>
    Effect.gen(function* () {
      expect(yield* failure(`${TOOL}\n${TOOL}`)).toMatch(/Malformed TOML/u)
    }),
  )

  it.effect.each([
    ["a scalar tools section", 'tools = "sk-hidden"', /tools must be a table/u],
    ["a non-table registration", "tools.ask = 12", /tools.ask must be a table/u],
    ["a blank alias", TOOL.replace("tools.ask", 'tools.""'), /alias/u],
    ["a malformed alias", TOOL.replace("tools.ask", 'tools."two words"'), /alias/u],
    ["a missing project", '[tools.ask]\nagent = "a"', /project must be an absolute path/u],
    ["a relative path", TOOL.replace("/opt/agents/Package Expert", "./sk-hidden"), /project must be an absolute path/u],
    ["a missing agent", '[tools.ask]\nproject = "/opt"', /agent must be/u],
    ["a blank agent", TOOL.replace("package_api_expert", " "), /agent must be/u],
    ["a blank description", `${TOOL}\ndescription = " "`, /description must be/u],
    ["a malformed ID", `${TOOL}\nconfig_id = 42`, /config_id must be/u],
    ["an unknown input mode", `${TOOL}\ninput = "sk-hidden"`, /input must be/u],
    ["an unknown completion", `${TOOL}\ncompletion = "sk-hidden"`, /completion must be/u],
    ["an unknown field", `${TOOL}\napi_key = "sk-hidden"`, /unknown field "api_key"/u],
  ] as const)("rejects %s without echoing registration values", ([, text, pattern]) =>
    Effect.gen(function* () {
      const message = yield* failure(`${text}\n${VALID}`)
      expect(message).toMatch(pattern)
      expect(message).not.toContain("sk-hidden")
    }),
  )
})
