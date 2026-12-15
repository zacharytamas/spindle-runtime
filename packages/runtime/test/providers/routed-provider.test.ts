import { assert, describe, expect, it } from "@effect/vitest"
import { defineModel, defineProvider } from "@standardagents/spec"
import type { FetchLike, ProviderFactory, ProviderRequest } from "@standardagents/spec"
import { ConfigProvider, Effect, Layer } from "effect"
import { FetchHttpClient } from "effect/http"
import { routeReport } from "#runtime/cli/route-report.ts"
import { takeSnapshot } from "#runtime/execution/config-snapshot.ts"
import { newSecrets } from "#runtime/execution/env.ts"
import { anthropic, openaiCompatible } from "#runtime/index.ts"
import { providerFor, resolveConfig } from "#runtime/providers/config.ts"
import { routeKey } from "#runtime/providers/connection.ts"
import type { Route } from "#runtime/providers/routes.ts"
import { registryLayer } from "#runtime/test/spindle-driver.ts"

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
        return Response.json({
          id: "msg",
          type: "message",
          role: "assistant",
          stop_reason: "end_turn",
          content: [{ type: "text", text: "reply" }],
          usage: { input_tokens: 1, output_tokens: 2 },
        })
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

  it.effect("reports a missing destination key without borrowing the declared key or failing other candidates", () =>
    Effect.gen(function* () {
      const secrets = newSecrets()
      const missing = yield* resolveConfig(primary, secrets)
      expect(missing.missing).toEqual(["TEAM_KEY"])
      expect(missing.config.apiKey).toBeUndefined()
      const blank = yield* resolveConfig(primary, secrets).pipe(Effect.provide(registry({ ...original, TEAM_KEY: "" })))
      expect(blank.missing).toEqual(["TEAM_KEY"])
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
        wireModel: "claude-test",
        connection: "local",
        origin: "http://localhost:9000",
        credentials: "none",
      })
      expect((yield* resolve([local])).config).toEqual({ baseUrl: local.baseUrl })
      expect((yield* resolve([])).config).toEqual({ baseUrl: env.OPENAI_BASE_URL, apiKey: env.OPENAI_API_KEY })
    }),
  )
})

const haiku = selected(anthropic, "haiku", "claude-haiku-4-5")
const gateway: Route = {
  provider: "anthropic",
  model: haiku.value.model,
  via: "router",
  remoteModel: "anthropic/claude-haiku-4.5",
  baseUrl: "https://openrouter.ai/api/v1",
  apiKeyEnv: "OPENROUTER_API_KEY",
}

it.effect("inspects and sends the same Messages body using only OpenRouter bearer auth", () =>
  Effect.gen(function* () {
    const sent: Request[] = []
    const fetch: FetchLike = async (input, init) => {
      sent.push(input instanceof Request ? new Request(input, init) : new Request(String(input), init))
      return Response.json({
        id: "msg",
        type: "message",
        role: "assistant",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "done" }],
        usage: { input_tokens: 7, output_tokens: 3 },
      })
    }
    const setup = yield* providerFor(haiku, {} as never, newSecrets()).pipe(
      Effect.provideService(FetchHttpClient.Fetch, fetch as typeof globalThis.fetch),
    )
    assert(setup.lifetime === "shared")
    const { provider } = setup
    const request: ProviderRequest = {
      model: haiku.value.model,
      messages: [
        { role: "user", content: "look up" },
        { role: "assistant", toolCalls: [{ id: "t", name: "lookup", arguments: { q: "pdf" } }] },
        { role: "tool", toolCallId: "t", toolName: "lookup", content: "found" },
      ],
    }
    yield* Effect.promise(async () => {
      const inspected = await provider.inspectRequest?.(request)
      expect(inspected).toMatchObject({
        metadata: { endpoint: "https://openrouter.ai/api/v1/messages" },
        body: {
          model: gateway.remoteModel,
          messages: [
            { role: "user" },
            { role: "assistant" },
            { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "found" }] },
          ],
        },
      })
      expect(JSON.stringify(inspected)).not.toContain("secret")
      await expect(provider.generate(request)).resolves.toMatchObject({
        content: "done",
        usage: { completionTokens: 3 },
      })
      expect(request.model).toBe("claude-haiku-4-5")
      expect(sent).toHaveLength(1)
      const [call] = sent
      expect.assert(call)
      expect(call.url).toBe("https://openrouter.ai/api/v1/messages")
      expect(call.headers.get("authorization")).toBe("Bearer router-secret")
      expect(call.headers.has("x-api-key")).toBe(false)
      expect(call.redirect).toBe("error")
      await expect(call.json()).resolves.toEqual(inspected?.body)
    })
  }).pipe(Effect.provide(registry({ ...original, OPENROUTER_API_KEY: "router-secret" }, [gateway]))),
)

it.effect("keeps the matching wire ID when the destination credential cannot be read", () => {
  const config = ConfigProvider.make(([name]) =>
    name === "OPENROUTER_API_KEY"
      ? Effect.fail(new ConfigProvider.SourceError({ message: "offline" }))
      : Effect.undefined,
  )
  const layer = registryLayer([haiku], [], "memory", [gateway]).pipe(Layer.provide(ConfigProvider.layer(config)))
  return Effect.gen(function* () {
    expect(yield* routeReport).toEqual([
      {
        kind: "routed",
        definition: "haiku",
        provider: "anthropic",
        model: haiku.value.model,
        connection: "router",
        origin: "https://openrouter.ai",
        credentials: "unreadable",
        wireModel: gateway.remoteModel,
      },
    ])
  }).pipe(Effect.provide(layer))
})
