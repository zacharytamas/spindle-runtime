import { assert, describe, expect, it } from "@effect/vitest"
import { defineModel, defineProvider, providerEnv } from "@standardagents/spec"
import type {
  FetchLike,
  ProviderFactoryWithOptions,
  ProviderInstance,
  ProviderOverrideContext,
  ProviderRequest,
} from "@standardagents/spec"
import { ConfigProvider, Effect, Fiber, Layer } from "effect"
import { FetchHttpClient } from "effect/http"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { callModel } from "#runtime/execution/call.ts"
import type { CallContext } from "#runtime/execution/call.ts"
import { newSecrets } from "#runtime/execution/env.ts"
import {
  anthropic,
  inspectModelRequest,
  openaiCompatible,
  openrouter,
  providerIdentity,
  queryProviderCatalog,
} from "#runtime/index.ts"
import { providerFor, resolveConfig } from "#runtime/providers/config.ts"
import { registryLayer } from "#runtime/test/spindle-driver.ts"

const loaded = (provider: ProviderFactoryWithOptions, model = "test-model") => ({
  kind: "model" as const,
  qualifiedName: "chosen",
  name: "chosen",
  path: "",
  file: "memory",
  package: undefined,
  value: defineModel({ name: "chosen", provider, model }),
})
const registry = (env: Record<string, string> = {}, factory: ProviderFactoryWithOptions = openaiCompatible) =>
  registryLayer([loaded(factory)]).pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(env))))

const builtins = [
  { name: "openai_compatible", factory: openaiCompatible, model: "gpt-4o" },
  { name: "anthropic", factory: anthropic, model: "claude-sonnet" },
  { name: "openrouter", factory: openrouter, model: "anthropic/claude-sonnet" },
] as const
const examples = [
  ["google", "gemini-flash"],
  ["cerebras", "llama3.1-8b"],
  ["deepinfra", "meta-llama/Llama-3.3-70B-Instruct"],
  ["cloudflare", "@cf/meta/llama"],
  ["groq", "llama-3.3-70b-versatile"],
  ["xai", "grok-3"],
] as const
const baseUrl = "https://compatible.test/v1"
const state = { threadId: "thread-seven" }
const request: ProviderRequest = { model: "test-model", messages: [{ role: "user", content: "hello" }] }
const completion = {
  choices: [{ message: { content: "reply" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
}

describe("provider discovery and extensions", () => {
  it.each(builtins)("references the $name provider directly from a model", ({ name, factory, model }) => {
    const definition = loaded(factory, model).value
    const provider = definition.provider({ apiKey: "test" })
    expect(provider).toMatchObject({
      name,
      specificationVersion: "1",
      stream: expect.any(Function),
      generate: expect.any(Function),
    })
    expect(providerIdentity(definition.provider)).toBe(name)
  })

  it.each(examples)("runs the %s example as a separately named compatible provider", async (name, model) => {
    const key = `${name.toUpperCase()}_API_KEY`
    const url = `https://${name}.test/v1`
    const extension = defineProvider({
      name,
      baseProvider: openaiCompatible,
      config: {
        apiKey: providerEnv(key, { valueType: "secret", required: true }),
        baseUrl: url,
        ...(name === "cloudflare" && { accountId: providerEnv("CF_ACCOUNT") }),
      },
    })
    const selected = loaded(extension, model)
    const sent: Request[] = []
    const fetch: FetchLike = async (input, init) => {
      sent.push(input instanceof Request ? new Request(input, init) : new Request(String(input), init))
      return Response.json(completion)
    }
    const { config } = await Effect.runPromise(
      resolveConfig(selected, newSecrets()).pipe(
        Effect.provide(
          registry({ [key]: `${name}-token`, CF_ACCOUNT: "account-seven", OPENAI_API_KEY: "base-token" }, extension),
        ),
      ),
    )
    expect(config).toMatchObject({
      apiKey: `${name}-token`,
      baseUrl: url,
      ...(name === "cloudflare" && { accountId: "account-seven" }),
    })
    assert(typeof config.apiKey === "string")
    const provider = selected.value.provider({ ...config, apiKey: config.apiKey, fetch })
    expect(provider).toMatchObject({ name, specificationVersion: "1", stream: expect.any(Function) })
    expect((await provider.generate({ ...request, model })).content).toBe("reply")
    expect(sent[0]?.url).toBe(`${url}/chat/completions`)
    expect(sent[0]?.headers.get("authorization")).toBe(`Bearer ${name}-token`)
    await expect(sent[0]?.json()).resolves.toMatchObject({ model })
    expect(providerIdentity(selected.value.provider)).toBe(name)
    expect(providerIdentity(openaiCompatible)).toBe("openai_compatible")
  })

  it("inherits the OpenAI key for a base URL override and uses an extension's own key when declared", async () => {
    const inherited = defineProvider({ name: "relay", baseProvider: openaiCompatible, config: { baseUrl } })
    const overridden = defineProvider({
      name: "other",
      baseProvider: openaiCompatible,
      config: {
        apiKey: providerEnv("OTHER_KEY", { valueType: "secret" }),
        baseUrl: providerEnv("OTHER_URL", { valueType: "url" }),
      },
    })
    const env = { OPENAI_API_KEY: "base-key", OTHER_KEY: "other-key", OTHER_URL: "https://other.test" }
    const resolve = async (factory: ProviderFactoryWithOptions) => {
      const secrets = newSecrets()
      const { config } = await Effect.runPromise(
        resolveConfig(loaded(factory), secrets).pipe(Effect.provide(registry(env, factory))),
      )
      return [config, [...secrets.values]]
    }
    await expect(resolve(inherited)).resolves.toEqual([{ apiKey: "base-key", baseUrl }, ["base-key"]])
    await expect(resolve(overridden)).resolves.toEqual([
      { apiKey: "other-key", baseUrl: "https://other.test" },
      ["other-key"],
    ])
  })

  it("resolves regions, account and deployment IDs and omits only unset header leaves", async () => {
    const factory = defineProvider({
      name: "regional",
      baseProvider: openaiCompatible,
      config: {
        regions: providerEnv("REGION"),
        accountId: providerEnv("ACCOUNT"),
        deploymentId: "blue",
        defaultHeaders: {
          "x-region": providerEnv("REGION"),
          "x-stage": "preview",
          "x-missing": providerEnv("OPTIONAL"),
        },
      },
    })
    const { config, missing } = await Effect.runPromise(
      resolveConfig(loaded(factory), newSecrets()).pipe(
        Effect.provide(registry({ REGION: "us-east-1", ACCOUNT: "acct-1" }, factory)),
      ),
    )
    expect(missing).toEqual([])
    expect(config).toMatchObject({ regions: "us-east-1", accountId: "acct-1", deploymentId: "blue" })
    expect(config.defaultHeaders).toStrictEqual({ "x-region": "us-east-1", "x-stage": "preview" })
  })

  it("composes an override through next and replaces a base result when next is omitted", async () => {
    const base = new ScriptedProvider([{ text: "base" }])
    const composed = defineProvider({
      name: "composed",
      baseProvider: base.factory,
      overrides: {
        generate: async (_context, generateBase) => {
          const result = await generateBase()
          return { ...result, content: `${result.content}+extension` }
        },
      },
    })
    const replacement = defineProvider({
      name: "replacement",
      baseProvider: base.factory,
      overrides: {
        generate: () => ({
          content: "replacement",
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
          finishReason: "stop",
        }),
      },
    })
    for (const [factory, content] of [
      [composed, "base+extension"],
      [replacement, "replacement"],
    ] as const) {
      expect((await factory({ apiKey: "" }).generate(request)).content).toBe(content)
    }
    expect(base.requests).toHaveLength(1)
  })

  it("discovers compatible models over authenticated GET, paginates and checks support synchronously", async () => {
    const sent: Request[] = []
    const provider = openaiCompatible({
      apiKey: "api-token",
      baseUrl,
      fetch: async (input, init) => {
        sent.push(input instanceof Request ? new Request(input, init) : new Request(String(input), init))
        return Response.json({ data: ["gpt-a", "other", "gpt-b"].map((id) => ({ id, object: "model" })) })
      },
    })
    expect(provider.supportsModel?.("custom-model")).toBe(true)
    expect(provider.supportsModel?.("   ")).toBe(false)
    expect(provider.getIcon?.()).toMatch(/^data:image\/svg\+xml[,;]/u)
    const models = await provider.getModels?.("GPT")
    expect(models?.map((m) => m.id)).toEqual(["gpt-a", "gpt-b"])
    expect(sent[0]).toMatchObject({ url: `${baseUrl}/models`, method: "GET" })
    expect(sent[0]?.headers.get("authorization")).toBe("Bearer api-token")
    await expect(provider.getModelsPage?.({ search: "GPT", page: 1, perPage: 1 })).resolves.toEqual({
      models: models?.slice(0, 1),
      hasNextPage: true,
    })
    await expect(provider.getModelsPage?.({ search: "GPT", page: 2, perPage: 1 })).resolves.toEqual({
      models: models?.slice(1),
      hasNextPage: false,
    })
  })

  it("inspects a compatible request with truncated image data and no authentication headers", async () => {
    const data = "QUJD".repeat(2048)
    const provider = openaiCompatible({
      apiKey: "token",
      baseUrl,
      defaultHeaders: { "Api-Key": "other", "X-Client": "spindle" },
      fetch: async () => Response.error(),
    })
    const inspected = await provider.inspectRequest?.({
      ...request,
      messages: [{ role: "user", content: [{ type: "image", data, mediaType: "image/png" }] }],
    })
    expect(inspected).toMatchObject({
      messagesPath: "messages",
      metadata: { endpoint: `${baseUrl}/chat/completions` },
      body: {
        model: request.model,
        messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: expect.any(String) } }] }],
      },
    })
    const headers = new Headers(inspected?.metadata?.headers)
    expect(headers.has("authorization")).toBe(false)
    expect(headers.has("api-key")).toBe(false)
    expect(headers.get("x-client")).toBe("spindle")
    expect(JSON.stringify(inspected)).not.toContain(data)
  })

  it("runs a generate override with the executing state and uses the transport created for it", async () => {
    const observed: unknown[] = []
    const extension = defineProvider({
      name: "generating",
      baseProvider: openaiCompatible,
      config: { baseUrl },
      createFetch: (ctx) => {
        observed.push(["fetch", ctx.state])
        return async (input) => {
          observed.push(["post", String(input)])
          return Response.json(completion)
        }
      },
      overrides: {
        generate: (ctx, next) => {
          observed.push(["generate", ctx.state, ctx.request])
          return next()
        },
      },
    })
    const setup = await Effect.runPromise(
      providerFor(loaded(extension), state as never, newSecrets()).pipe(Effect.provide(registry({}, extension))),
    )
    assert(setup.lifetime === "perRequest")
    const instance = await Effect.runPromise(setup.build)
    expect((await instance.generate(request)).content).toBe("reply")
    expect(observed).toEqual([
      ["fetch", state],
      ["generate", state, request],
      ["post", `${baseUrl}/chat/completions`],
    ])
  })

  it("passes the executing state and transport to inspection and redacts the override's output", async () => {
    const seen: unknown[] = []
    const secret = "private-value-seven"
    const transport: FetchLike = async () => Response.error()
    const factory = defineProvider({
      name: "inspected",
      baseProvider: openaiCompatible,
      createFetch: (ctx) => {
        seen.push(["fetch", ctx.state])
        return transport
      },
      overrides: {
        inspectRequest: (ctx) => {
          seen.push(["inspect", ctx.state, ctx.config.fetch, ctx.request])
          return {
            body: { note: `note:${secret}`, model: ctx.request.model },
            messagesPath: "messages",
            metadata: {
              headers: { AuThOrIzAtIoN: "auth", "X-Api-Key": "key", "API-Key": "other", "x-note": `header:${secret}` },
            },
          }
        },
      },
    })
    const result = await Effect.runPromise(
      inspectModelRequest(loaded(factory), request, state as never, newSecrets(new Set([secret]))).pipe(
        Effect.provide(registry()),
      ),
    )
    expect(seen).toEqual([
      ["fetch", state],
      ["inspect", state, transport, request],
    ])
    expect(result.body).toMatchObject({ model: request.model, note: expect.stringContaining("note:") })
    const headers = new Headers(result.metadata?.headers)
    expect([...headers.keys()]).toEqual(["x-note"])
    expect(headers.get("x-note")).toContain("header:")
    expect(JSON.stringify(result)).not.toContain(secret)
  })

  it("dispatches all six catalog methods without thread state and preserves synchronous results", async () => {
    const seen: unknown[] = []
    const seenContext = (method: string, ctx: ProviderOverrideContext, arg: unknown) => {
      seen.push([method, ctx.state, arg])
    }
    const item = { id: "chosen", name: "Chosen" }
    const query = { search: "chosen", page: 1, perPage: 1 }
    const factory = defineProvider({
      name: "catalog",
      baseProvider: openaiCompatible,
      overrides: {
        supportsModel: (ctx) => {
          seenContext("supportsModel", ctx, ctx.modelId)
          return false
        },
        getIcon: (ctx) => {
          seenContext("getIcon", ctx, ctx.modelId)
          return "icon-a"
        },
        getModels: (ctx) => {
          seenContext("getModels", ctx, ctx.filter)
          return [item]
        },
        getModelsPage: (ctx) => {
          seenContext("getModelsPage", ctx, ctx.query)
          return { models: [item], hasNextPage: true }
        },
        getModelCapabilities: (ctx) => {
          seenContext("getModelCapabilities", ctx, ctx.modelId)
          return { supportsJsonMode: true }
        },
        getTools: (ctx) => {
          seenContext("getTools", ctx, ctx.modelId)
          return {}
        },
      },
    })
    const client = await Effect.runPromise(queryProviderCatalog(factory).pipe(Effect.provide(registry())))
    expect(client.identity).toBe("catalog")
    expect(client.supportsModel("m")).toBe(false)
    expect(client.getIcon("m")).toBe("icon-a")
    await expect(Effect.runPromise(client.getModels("chosen"))).resolves.toEqual([item])
    await expect(Effect.runPromise(client.getModelsPage(query))).resolves.toEqual({ models: [item], hasNextPage: true })
    await expect(Effect.runPromise(client.getModelCapabilities("m"))).resolves.toEqual({ supportsJsonMode: true })
    await expect(Effect.runPromise(client.getTools("m"))).resolves.toEqual({})
    expect(seen).toEqual([
      ["supportsModel", undefined, "m"],
      ["getIcon", undefined, "m"],
      ["getModels", undefined, "chosen"],
      ["getModelsPage", undefined, query],
      ["getModelCapabilities", undefined, "m"],
      ["getTools", undefined, "m"],
    ])
  })

  it("builds a state-free catalog with resolved credentials and the ambient fetch", async () => {
    const sent: Request[] = []
    const contexts: unknown[] = []
    const factory: ProviderFactoryWithOptions = Object.assign(
      (...args: Parameters<ProviderFactoryWithOptions>) => {
        contexts.push(args[1])
        return openaiCompatible(...args)
      },
      { configSlots: openaiCompatible.configSlots ?? {} },
    )
    const fetch: FetchLike = async (input, init) => {
      sent.push(input instanceof Request ? new Request(input, init) : new Request(String(input), init))
      return Response.json({ data: [{ id: "m" }] })
    }
    const client = await Effect.runPromise(
      queryProviderCatalog(factory).pipe(
        Effect.provideService(FetchHttpClient.Fetch, fetch as typeof globalThis.fetch),
        Effect.provide(registry({ OPENAI_API_KEY: "catalog-key", OPENAI_BASE_URL: baseUrl })),
      ),
    )
    await expect(Effect.runPromise(client.getModels())).resolves.toMatchObject([{ id: "m" }])
    expect(contexts.length).toBeGreaterThan(0)
    expect(new Set(contexts)).toEqual(new Set([undefined]))
    expect(sent[0]?.url).toBe(`${baseUrl}/models`)
    expect(sent[0]?.headers.get("authorization")).toBe("Bearer catalog-key")
  })

  it("paginates a provider that implements only getModels for discovery", async () => {
    const items = ["other", "blue-a", "blue-b", "blue-c"].map((id) => ({ id, name: id }))
    const base = new ScriptedProvider([])
    const factory: ProviderFactoryWithOptions = () => ({
      name: "list_only",
      specificationVersion: "1",
      generate: base.generate.bind(base),
      stream: base.stream.bind(base),
      getModels: async (filter) => items.filter((m) => m.id.includes(filter?.toLowerCase() ?? "")),
    })
    const client = await Effect.runPromise(queryProviderCatalog(factory).pipe(Effect.provide(registry())))
    await expect(Effect.runPromise(client.getModelsPage({ search: "BLUE", page: 1, perPage: 2 }))).resolves.toEqual({
      models: items.slice(1, 3),
      hasNextPage: true,
    })
    await expect(Effect.runPromise(client.getModelsPage({ search: "BLUE", page: 2, perPage: 2 }))).resolves.toEqual({
      models: items.slice(3),
      hasNextPage: false,
    })
  })
})

const event = (type: string, fields: Record<string, unknown>) =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`
const streamReply = (factory: ProviderFactoryWithOptions, id: string | undefined, content: string, sseId = false) => {
  const prefix = sseId && id !== undefined ? `id: ${id}\n` : ""
  const jsonId = sseId ? undefined : id
  const body =
    factory === anthropic
      ? event("message_start", {
          message: {
            id: jsonId,
            type: "message",
            role: "assistant",
            model: "claude-test",
            content: [],
            usage: { input_tokens: 2, output_tokens: 0 },
          },
        }) +
        event("content_block_start", { index: 0, content_block: { type: "text", text: "" } }) +
        event("content_block_delta", { index: 0, delta: { type: "text_delta", text: content } }) +
        event("content_block_stop", { index: 0 }) +
        event("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } }) +
        event("message_stop", {})
      : `${[
          { id: jsonId, choices: [{ delta: { content } }] },
          { choices: [{ delta: {}, finish_reason: "stop" }], usage: completion.usage },
        ]
          .map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`)
          .join("")}data: [DONE]\n\n`
  return new Response(prefix + body, { headers: { "content-type": "text/event-stream" } })
}

const runCall = (provider: CallContext["provider"], model: string, options: Pick<CallContext, "draft" | "retries">) =>
  Effect.gen(function* () {
    const context: CallContext = {
      provider,
      step: 1,
      calls: [],
      pending: [],
      record: () => Effect.void,
      stopped: () => false,
      waitForStop: Effect.never,
      toolChoice: undefined,
      ...options,
    }
    const result = yield* callModel(context, { ...request, model })
    yield* Fiber.joinAll(context.pending)
    return { text: result?.content, calls: context.calls }
  })

describe("stream response IDs at the call boundary", () => {
  it.each(builtins)(
    "uses the exact $name attempt instance for stream and metadata across a retry",
    async ({ name, factory, model }) => {
      const transports: FetchLike[] = []
      const states: unknown[] = []
      const streams: ProviderInstance[] = []

      const extension = defineProvider({
        name: `scoped_${name}`,
        baseProvider: factory,
        config: { apiKey: "test" },
        createFetch: (ctx) => {
          const attempt = transports.length + 1
          const fetch: FetchLike = async () =>
            streamReply(factory, `id-${attempt}`, attempt === 1 ? "" : "accepted", attempt === 2)
          states.push(ctx.state)
          transports.push(fetch)
          return fetch
        },
        overrides: {
          stream: (ctx, next) => {
            states.push(ctx.state)
            streams.push(ctx.baseProvider)
            return next()
          },
          getResponseMetadata: (ctx) => {
            states.push(ctx.state)

            return {
              id: ctx.summary.responseId,
              transport: ctx.config.fetch && transports.indexOf(ctx.config.fetch) + 1,
              instance: streams.indexOf(ctx.baseProvider) + 1,
              model: ctx.summary.model,
              reason: ctx.summary.finishReason,
              usage: ctx.summary.usage,
            }
          },
        },
      })
      const configured = await Effect.runPromise(
        providerFor(loaded(extension, model), state as never, newSecrets()).pipe(
          Effect.provide(registry({}, extension)),
        ),
      )
      assert(configured.lifetime === "perRequest")
      const result = await Effect.runPromise(runCall(configured.build, model, { retries: 1 }))
      expect(result.text).toBe("accepted")
      expect(result.calls.map((call) => call.metadata)).toEqual(
        [1, 2].map((attempt) => ({
          id: `id-${attempt}`,
          transport: attempt,
          instance: attempt,
          model,
          reason: "stop",
          usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
        })),
      )
      expect(transports).toHaveLength(2)
      expect(states).toEqual(Array.from({ length: 6 }, () => state))
      expect(new Set(streams).size).toBe(2)
    },
  )

  it.each(builtins)("isolates overlapping $name streams on one provider instance", async ({ factory, model }) => {
    let requests = 0
    const extension = defineProvider({
      name: "shared",
      baseProvider: factory,
      overrides: {
        getResponseMetadata: ({ summary }) => ({ id: summary.responseId }),
      },
    })
    const provider = Effect.succeed(
      extension({
        apiKey: "key",
        fetch: async () => {
          requests += 1
          return streamReply(factory, `id-${requests}`, requests === 1 ? "outer" : "inner")
        },
      }),
    )
    const inner: unknown[] = []
    // Suspend the first consumer after it reads its ID and text. Finish the second call before resuming the first.
    const draft = Effect.succeed({
      id: "outer-draft",
      flush: Effect.void,
      fail: Effect.void,
      storing: () => Effect.void,
      stored: () => undefined,
      delta: () =>
        Effect.gen(function* () {
          const result = yield* runCall(provider, model, { retries: 0 }).pipe(Effect.orDie)
          inner.push([result.text, result.calls[0]?.metadata])
        }),
    })
    const outer = await Effect.runPromise(runCall(provider, model, { retries: 0, draft }))
    expect(inner).toEqual([["inner", { id: "id-2" }]])
    expect([outer.text, outer.calls[0]?.metadata]).toEqual(["outer", { id: "id-1" }])
    expect(requests).toBe(2)
  })

  it.each(builtins)(
    "clears a rejected attempt's ID before an ID-less retry on the shared $name instance",
    async ({ factory, model }) => {
      let count = 0
      const extension = defineProvider({
        name: "retry",
        baseProvider: factory,
        overrides: {
          getResponseMetadata: ({ summary }) => ({ id: summary.responseId ?? null }),
        },
      })
      const provider = extension({
        apiKey: "test",
        fetch: async () => {
          count += 1
          return count === 1 ? streamReply(factory, "rejected-id", "") : streamReply(factory, undefined, "accepted")
        },
      })
      const result = await Effect.runPromise(runCall(Effect.succeed(provider), model, { retries: 1 }))
      expect(result.text).toBe("accepted")
      expect(result.calls.map((c) => c.metadata)).toEqual([{ id: "rejected-id" }, { id: null }])
      expect(result.calls[0]?.rejected).toBeTruthy()
    },
  )

  it("completes a third-party stream with no carrier and passes undefined to metadata", async () => {
    const ids: (string | undefined)[] = []
    const provider = new ScriptedProvider([{ text: "third-party" }], {
      getResponseMetadata: async (summary) => {
        ids.push(summary.responseId)
        return { source: "third-party" }
      },
    })
    const result = await Effect.runPromise(runCall(Effect.succeed(provider), request.model, { retries: 0 }))
    expect(result.text).toBe("third-party")
    expect(result.calls[0]?.metadata).toEqual({ source: "third-party" })
    expect(ids).toStrictEqual([undefined])
  })
})
