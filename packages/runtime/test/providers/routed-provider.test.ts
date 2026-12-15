import { assert, describe, expect, it } from "@effect/vitest"
import { defineModel, defineProvider } from "@standardagents/spec"
import type { FetchLike, ProviderFactory, ProviderRequest } from "@standardagents/spec"
import { ConfigProvider, Effect, Layer } from "effect"
import { FetchHttpClient } from "effect/http"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { routeReport } from "#runtime/cli/route-report.ts"
import { takeSnapshot } from "#runtime/execution/config-snapshot.ts"
import { newSecrets } from "#runtime/execution/env.ts"
import { createThread, sendMessage } from "#runtime/execution/trigger.ts"
import { anthropic, openaiCompatible, openrouter } from "#runtime/index.ts"
import { providerFor, resolveConfig } from "#runtime/providers/config.ts"
import { routeKey } from "#runtime/providers/connection.ts"
import type { Route } from "#runtime/providers/routes.ts"
import { makeLayer, registryLayer } from "#runtime/test/spindle-driver.ts"

const reply = () =>
  Response.json({
    id: "msg",
    type: "message",
    role: "assistant",
    stop_reason: "end_turn",
    content: [{ type: "text", text: "reply" }],
    usage: { input_tokens: 1, output_tokens: 2 },
  })

const selected = (provider: ProviderFactory, name = "chosen", model = "claude-test") => ({
  kind: "model" as const,
  qualifiedName: name,
  name,
  path: "",
  file: "memory",
  package: undefined,
  value: defineModel({ name, provider, model }),
})
const primary = selected(anthropic)
const route: Route = {
  provider: "anthropic",
  model: "claude-test",
  via: "team",
  baseUrl: "https://team.test/api",
  apiKeyEnv: "TEAM_KEY",
}
const original = { ANTHROPIC_API_KEY: "original-secret", ANTHROPIC_BASE_URL: "https://original.test" }
const registry = (env: Record<string, string>, routes: readonly Route[] = [route]) =>
  registryLayer([primary, selected(openaiCompatible, "other")], [], "memory", routes).pipe(
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(env))),
  )

describe("operator connections", () => {
  it.effect("uses the built-in endpoint and default key for a route without overrides", () => {
    const model = selected(openrouter, "router", "org/model")
    const env = { OPENROUTER_API_KEY: "default-key", OPENROUTER_BASE_URL: "https://ambient.test" }
    const layer = registryLayer([model], [], "memory", [
      { provider: "openrouter", model: model.value.model, via: "work" },
    ]).pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(env))))
    return Effect.gen(function* () {
      expect((yield* resolveConfig(model, newSecrets())).config).toMatchObject({
        baseUrl: "https://openrouter.ai/api/v1",
        apiKey: env.OPENROUTER_API_KEY,
      })
    }).pipe(Effect.provide(layer))
  })

  it.effect("binds routed and direct models when the registry takes its snapshot", () =>
    Effect.gen(function* () {
      const backup = selected(anthropic, "backup", "claude-other")
      const routes = new Map([[routeKey(route.provider, route.model), route]])
      const first = yield* takeSnapshot([primary, backup], routes)
      routes.clear()
      const replacement = { ...route, model: backup.value.model }
      routes.set(routeKey(replacement.provider, replacement.model), replacement)
      const second = yield* takeSnapshot([primary, backup], routes)
      expect(first.routeFor(primary)).toBe(route)
      expect(first.routeFor(backup)).toBeUndefined()
      expect(second.routeFor(primary)).toBeUndefined()
      expect(second.routeFor(backup)).toBe(replacement)
    }),
  )

  it.effect("sends the declared model with only the destination credential and refuses redirects", () =>
    Effect.gen(function* () {
      const sent: Request[] = []
      const secrets = newSecrets()
      const fetch: FetchLike = async (input, init) => {
        sent.push(input instanceof Request ? new Request(input, init) : new Request(String(input), init))
        return reply()
      }
      const setup = yield* providerFor(primary, {} as never, secrets).pipe(
        Effect.provideService(FetchHttpClient.Fetch, fetch as typeof globalThis.fetch),
      )
      assert(setup.lifetime === "shared")
      const request: ProviderRequest = { model: primary.value.model, messages: [{ role: "user", content: "hello" }] }
      const answer = yield* Effect.promise(() => setup.provider.generate(request))
      expect(answer.content).toBe("reply")
      expect(sent).toHaveLength(1)
      const [call] = sent
      expect.assert(call)
      expect(call.url).toBe("https://team.test/api/messages")
      expect(call.redirect).toBe("error")
      expect(call.headers.get("x-api-key")).toBe("team-secret")
      expect(yield* Effect.promise(() => call.json())).toMatchObject({ model: "claude-test" })
      expect(secrets.values).toContain("team-secret")
    }).pipe(Effect.provide(registry({ TEAM_KEY: "team-secret" }))),
  )

  it.effect("sends and traces each fallback attempt through its own connection", () => {
    const sent: Request[] = []
    const fetch: FetchLike = async (input, init) => {
      sent.push(input instanceof Request ? new Request(input, init) : new Request(String(input), init))
      return sent.length === 1 ? new Response("unavailable", { status: 503 }) : reply()
    }
    const capabilities = { supportsStreaming: false }
    const backup = {
      ...route,
      model: "claude-other",
      via: "reserve",
      baseUrl: "https://reserve.test",
      apiKeyEnv: "RESERVE_KEY",
    }
    const layer = makeLayer(
      {
        provider: new ScriptedProvider([]),
        model: { provider: anthropic, model: route.model, capabilities, fallbacks: ["backup"] },
        models: [defineModel({ name: "backup", provider: anthropic, model: backup.model, capabilities })],
      },
      { routes: [route, backup], instanceEnv: { TEAM_KEY: "team-secret", RESERVE_KEY: "reserve-secret" } },
    )
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const { outcome } = yield* sendMessage(id, "hello", { retries: 0 })
      expect(sent.map((call) => [call.url, call.headers.get("x-api-key")])).toEqual([
        ["https://team.test/api/messages", "team-secret"],
        ["https://reserve.test/messages", "reserve-secret"],
      ])
      expect(outcome?.trace.map(({ detail }) => detail).filter((detail) => detail.includes(" attempt "))).toEqual([
        "anthropic claude-test attempt 1 via team",
        "anthropic claude-other attempt 1 via reserve",
      ])
      expect(outcome?.reason).toBe("stop_on_response")
    }).pipe(Effect.provide(layer), Effect.provideService(FetchHttpClient.Fetch, fetch as typeof globalThis.fetch))
  })

  it.effect("reports a missing destination key without borrowing the declared key or failing other candidates", () =>
    Effect.gen(function* () {
      const secrets = newSecrets()
      const missing = yield* resolveConfig(primary, secrets)
      expect(missing.missing).toEqual(["TEAM_KEY"])
      expect(missing.config.apiKey).toBeUndefined()
      for (const key of ["", "   "]) {
        const blank = yield* resolveConfig(primary, secrets).pipe(
          Effect.provide(registry({ ...original, TEAM_KEY: key })),
        )
        expect(blank.missing).toEqual(["TEAM_KEY"])
      }
      expect(secrets.values).toContain("original-secret")
      const fallback = yield* resolveConfig(selected(anthropic, "backup", "claude-other"), secrets)
      expect(fallback.config).toMatchObject({
        apiKey: original.ANTHROPIC_API_KEY,
        baseUrl: original.ANTHROPIC_BASE_URL,
      })
      const extension = defineProvider({
        name: "custom",
        baseProvider: anthropic,
        config: { baseUrl: "https://custom.test" },
      })
      const custom = yield* resolveConfig(selected(extension), secrets)
      expect(custom.config.baseUrl).toBe("https://custom.test")
      expect((yield* routeReport)[0]).toMatchObject({
        kind: "routed",
        definition: "chosen",
        connection: "team",
        origin: "https://team.test",
        credentials: "missing",
      })
    }).pipe(Effect.provide(registry(original))),
  )

  it.effect("treats blank default keys as absent for direct and routed built-ins", () => {
    const model = selected(openaiCompatible, "other")
    const env = { ANTHROPIC_API_KEY: "   ", OPENAI_API_KEY: "   " }
    const optional: Route = { provider: "openai_compatible", model: model.value.model, via: "work" }
    return Effect.gen(function* () {
      for (const routes of [[], [optional]]) {
        const layer = registry(env, routes)
        const rows = yield* routeReport.pipe(Effect.provide(layer))
        expect(rows.map((row) => row.credentials)).toEqual(["missing", "optional"])
        const resolved = yield* resolveConfig(model, newSecrets()).pipe(Effect.provide(layer))
        expect(resolved.config.apiKey).toBeUndefined()
        expect(resolved.missing).toEqual([])
      }
    })
  })

  it.effect("reports a matched route only once when its credential cannot be read", () => {
    const config = ConfigProvider.make(([name]) =>
      name === "TEAM_KEY" ? Effect.fail(new ConfigProvider.SourceError({ message: "offline" })) : Effect.undefined,
    )
    const layer = registryLayer([primary], [], "memory", [route]).pipe(Layer.provide(ConfigProvider.layer(config)))
    return Effect.gen(function* () {
      const rows = yield* routeReport
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({
        kind: "routed",
        definition: "chosen",
        connection: "team",
        origin: "https://team.test",
        credentials: "unreadable",
      })
    }).pipe(Effect.provide(layer))
  })

  it.effect("keeps a keyless local endpoint and a second registry independent", () =>
    Effect.gen(function* () {
      const model = selected(openaiCompatible)
      const env = { OPENAI_API_KEY: "ambient-secret", OPENAI_BASE_URL: "https://original.test" }
      const local: Route = {
        provider: "openai_compatible",
        model: "claude-test",
        via: "local",
        baseUrl: "http://localhost:9000",
      }
      const resolve = (routes: readonly Route[]) =>
        resolveConfig(model, newSecrets()).pipe(Effect.provide(registry(env, routes)))
      expect(yield* routeReport.pipe(Effect.provide(registry(env, [local])))).toContainEqual({
        kind: "routed",
        definition: "other",
        provider: "openai_compatible",
        model: "claude-test",
        connection: "local",
        origin: "http://localhost:9000",
        credentials: "none",
      })
      expect((yield* resolve([local])).config).toEqual({ baseUrl: local.baseUrl })
      expect((yield* resolve([])).config).toEqual({ baseUrl: env.OPENAI_BASE_URL, apiKey: env.OPENAI_API_KEY })
    }),
  )
})
