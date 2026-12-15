import { assert, describe, expect, it } from "@effect/vitest"
import { ConfigProvider, Effect, FileSystem, Path } from "effect"
import { PlatformLive } from "#platform"
import { routeKey } from "#runtime/providers/connection.ts"
import { loadRoutes } from "#runtime/providers/routes.ts"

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

// Writes `text` (when given) to `<dir>/<relative>` and loads routes with only `env(dir)` in the environment.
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
    return yield* loadRoutes.pipe(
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
  it.effect("rejects malformed UTF-8 instead of silently changing a model ID", () =>
    Effect.gen(function* () {
      const config = VALID.replace("org/local-model", "org/café")
      const utf8 = yield* load(xdg, config)
      assert(utf8._tag === "Success")
      expect(utf8.success.get(routeKey("openai_compatible", "org/café"))?.via).toBe("local")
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
      const routes = result.success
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
        expect(result.success.size).toBe(0)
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
      expect(explicit._tag === "Success" ? explicit.success.size : 0).toBe(3)
      const home = yield* load(
        (dir) => ({ HOME: dir, XDG_CONFIG_HOME: "relative" }),
        VALID,
        ".config/spindle/config.toml",
      )
      expect(home._tag === "Success" ? home.success.size : 0).toBe(3)
      const profile = yield* load((dir) => ({ USERPROFILE: dir }), VALID, ".config/spindle/config.toml")
      expect(profile._tag === "Success" ? profile.success.size : 0).toBe(3)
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
