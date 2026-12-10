import { assert, describe, expect, it } from "@effect/vitest"
import { defineModel } from "@standardagents/spec"
import type { FetchLike, ProviderFactoryConfig, ProviderRequest, ResponseSummary } from "@standardagents/spec"
import { Effect } from "effect"
import { openrouter } from "#runtime/index.ts"
import { validate } from "#runtime/registry/validate.ts"
import { registryOf } from "#runtime/test/spindle-driver.ts"

const baseUrl = "https://router.test/api/v1"
const request: ProviderRequest = { model: "anthropic/claude-test", messages: [{ role: "user", content: "hello" }] }
const wireUsage = { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 }
const generated = {
  id: "gen-one",
  provider: "upstream-lab",
  choices: [{ message: { content: "hello back" }, finish_reason: "stop" }],
  usage: wireUsage,
}

const backend = (reply: () => Response, config: Partial<ProviderFactoryConfig> = {}) => {
  const sent: Request[] = []
  const fetch: FetchLike = async (input, init) => {
    sent.push(input instanceof Request ? new Request(input, init) : new Request(String(input), init))
    return reply()
  }
  return { sent, provider: openrouter({ apiKey: "router-token", baseUrl, ...config, fetch }) }
}
const model = (providerOptions: unknown) =>
  defineModel({ name: "router", model: request.model, provider: openrouter, providerOptions: providerOptions as never })

describe("OpenRouter", () => {
  it("declares the connection slots and optional header sources", () => {
    expect(openrouter.configSlots).toMatchObject({
      apiKey: { type: "secret", defaultEnv: "OPENROUTER_API_KEY", required: true },
      baseUrl: { type: "url", default: "https://openrouter.ai/api/v1", defaultEnv: "OPENROUTER_BASE_URL" },
      timeout: { type: "number" },
      httpReferer: { type: "url", defaultEnv: "OPENROUTER_HTTP_REFERER" },
      appTitle: { type: "text", defaultEnv: "OPENROUTER_APP_TITLE" },
    })
    for (const slot of ["baseUrl", "timeout", "httpReferer", "appTitle"]) {
      expect(openrouter.configSlots?.[slot]?.required).not.toBe(true)
    }
  })

  it("validates routing options when the model is defined", () => {
    const valid = { provider: { order: ["Anthropic"], only: ["Anthropic"], allow_fallbacks: false } }
    expect(model(valid).providerOptions).toEqual(valid)
    expect(() => model({ provider: { only: "not-an-array" } })).toThrow(/providerOptions.*only/u)
    expect(() => model({ provider: { allow_fallbacks: "yes" } })).toThrow(/providerOptions.*allow_fallbacks/u)
  })

  it.each([false, 0, "", null])("rejects the bypassed falsy options %j during registry validation", async (value) => {
    const registry = registryOf({ agents: [], prompts: [], models: [model(value)], tools: {} })
    const { issues } = await Effect.runPromise(validate.pipe(Effect.provide(registry)))
    expect(issues).toContainEqual(
      expect.objectContaining({ code: "model_provider_options_invalid", path: "providerOptions", severity: "error" }),
    )
  })

  it("sends attribution headers, user, routing and a mapped reasoning budget on a completion", async () => {
    const { provider, sent } = backend(() => Response.json(generated), {
      httpReferer: "https://spindle.test",
      appTitle: "Spindle",
      defaultHeaders: { "x-team": "team-a" },
    })
    const result = await provider.generate({
      ...request,
      user: "thread-7",
      providerOptions: { provider: { only: ["Anthropic"] } },
      reasoning: { level: 77, levels: { 0: null, 75: "medium" }, maxTokens: 256, exclude: true },
    })
    expect(sent).toHaveLength(1)
    const [post] = sent
    assert(post)
    expect([post?.method, post?.url]).toEqual(["POST", `${baseUrl}/chat/completions`])
    expect(Object.fromEntries(post.headers)).toMatchObject({
      authorization: "Bearer router-token",
      "http-referer": "https://spindle.test",
      "x-title": "Spindle",
      "x-team": "team-a",
    })
    await expect(post.json()).resolves.toMatchObject({
      user: "thread-7",
      model: request.model,
      messages: request.messages,
      provider: { only: ["Anthropic"] },
      reasoning: { effort: "medium", max_tokens: 256, exclude: true },
    })
    expect(result).toMatchObject({ content: "hello back", finishReason: "stop", usage: { provider: "upstream-lab" } })
    expect(result.metadata?.responseId ?? result.metadata?.requestId).toBe("gen-one")
  })

  it("omits reasoning when its level maps to null even with a token budget", async () => {
    const { provider, sent } = backend(() => Response.json(generated))
    await provider.generate({ ...request, reasoning: { level: 0, levels: { 0: null }, maxTokens: 500 } })
    await expect(sent[0]?.json()).resolves.not.toHaveProperty("reasoning")
  })

  it.each([
    { prompt: "0.000002", completion: 0.000008, input_cache_read: "0.000001" },
    { inputPerMillion: 2, outputPerMillion: 8, cachedInputPerMillion: 1 },
  ])("preserves billed cost and normalizes unit prices from %j", async (pricing) => {
    const { provider } = backend(() => Response.json({ ...generated, usage: { ...wireUsage, pricing, cost: 0.125 } }))
    expect((await provider.generate(request)).usage).toMatchObject({
      promptTokens: 5,
      completionTokens: 2,
      totalTokens: 7,
      provider: "upstream-lab",
      cost: 0.125,
      pricing: { inputPerMillion: 2, outputPerMillion: 8, cachedInputPerMillion: 1 },
    })
  })

  it("reads adjacent JSON data lines and late usage following an SSE id", async () => {
    const body = [
      "id: gen-sse",
      'data: {"choices":[{"delta":{"content":"hel"}}]}',
      'data: {"choices":[{"delta":{"content":"lo"},"finish_reason":"stop"}]}',
      'data: {"choices":[],"provider":"upstream-lab","usage":{"prompt_tokens":5,"completion_tokens":2,"total_tokens":7,"cost":0.25,"pricing":{"prompt":"0.000002","completion":0.000008}}}',
      "data: [DONE]",
      "",
    ].join("\n")
    const { provider, sent } = backend(() => new Response(body, { headers: { "content-type": "text/event-stream" } }))
    const chunks = await Array.fromAsync(await provider.stream(request))
    await expect(sent[0]?.json()).resolves.toMatchObject({ stream: true })
    expect(chunks.flatMap((c) => (c.type === "content-delta" ? [c.delta] : [])).join("")).toBe("hello")
    expect(chunks.at(-1)).toMatchObject({
      type: "finish",
      finishReason: "stop",
      usage: {
        promptTokens: 5,
        completionTokens: 2,
        cost: 0.25,
        provider: "upstream-lab",
        pricing: { inputPerMillion: 2, outputPerMillion: 8 },
      },
    })
  })

  it("finishes at the DONE line while the HTTP body remains open", async () => {
    let delivered = false
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (delivered) {
            controller.error(new Error("read past the DONE line"))
            return
          }
          delivered = true
          controller.enqueue(
            new TextEncoder().encode(
              'data: {"choices":[{"delta":{"content":"done"},"finish_reason":"stop"}]}\ndata: [DONE]\n',
            ),
          )
        },
      },
      { highWaterMark: 0 },
    )
    const { provider } = backend(() => new Response(stream, { headers: { "content-type": "text/event-stream" } }))
    const chunks = await Array.fromAsync(await provider.stream(request))
    expect(chunks.at(-1)).toMatchObject({ type: "finish", finishReason: "stop" })
  })

  it.each([
    [401, "auth_error"],
    [429, "rate_limit"],
  ] as const)("classifies HTTP %i and preserves its retry delay", async (status, code) => {
    const { provider } = backend(() =>
      Response.json({ error: { message: "denied" } }, { status, headers: { "retry-after": "3" } }),
    )
    await expect(provider.generate(request)).rejects.toMatchObject({
      code,
      statusCode: status,
      ...(status === 429 && { retryAfter: 3 }),
    })
  })

  it("classifies an aborted transport deadline as a retryable timeout", async () => {
    const fetch: FetchLike = (_input, init) =>
      new Promise((_resolve, reject) => {
        const signal = init?.signal
        if (!signal || signal.aborted) {
          reject(signal?.reason ?? new Error("missing deadline signal"))
        } else {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true })
        }
      })
    const provider = openrouter({ apiKey: "key", baseUrl, timeout: 10, fetch })
    await expect(provider.generate(request)).rejects.toMatchObject({ code: "timeout", isRetryable: true })
  })

  it("looks up an encoded generation ID, mirrors total cost and skips absent IDs", async () => {
    const summary: ResponseSummary = {
      model: request.model,
      usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3 },
      finishReason: "stop",
    }
    const { provider, sent } = backend(() => Response.json({ data: { total_cost: 0.3, provider_name: "Anthropic" } }))
    await expect(provider.getResponseMetadata?.(summary)).resolves.toBeNull()
    expect(sent).toHaveLength(0)
    await expect(provider.getResponseMetadata?.({ ...summary, responseId: "gen/1&x=2" })).resolves.toMatchObject({
      total_cost: 0.3,
      generation_cost: 0.3,
      provider_name: "Anthropic",
    })
    expect(sent.map((r) => [r.method, r.url])).toEqual([["GET", `${baseUrl}/generation?id=gen%2F1%26x%3D2`]])
    const missing = backend(() => new Response(null, { status: 404 }))
    await expect(missing.provider.getResponseMetadata?.({ ...summary, responseId: "missing" })).resolves.toBeNull()
  })

  it("lists priced models, filters before paging and looks up capabilities", async () => {
    const first = {
      id: "anthropic/claude-a",
      name: "Claude A",
      canonical_slug: "anthropic/claude-a",
      description: "first",
      context_length: 8000,
      pricing: { prompt: "0.000002", completion: "0.000008", input_cache_read: "0.000001" },
      architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
      supported_parameters: ["tools"],
    }
    const { provider, sent } = backend(() =>
      Response.json({
        data: [first, { id: "other/b", name: "Other" }, { id: "anthropic/claude-c", name: "Claude C" }],
      }),
    )
    const models = await provider.getModels?.("CLAUDE")
    expect(models?.map((m) => m.id)).toEqual([first.id, "anthropic/claude-c"])
    expect(models?.[0]).toMatchObject({
      id: first.id,
      name: first.name,
      description: "first",
      contextLength: 8000,
      slug: first.canonical_slug,
      iconId: "anthropic",
      inputPrice: 2,
      outputPrice: 8,
      cachedPrice: 1,
    })
    const caps = await provider.getModelCapabilities?.(first.id)
    expect(caps?.supportsImages ?? caps?.vision).toBe(true)
    expect(caps?.supportsToolCalls ?? caps?.functionCalling).toBe(true)
    expect(caps).toEqual(models?.[0]?.capabilities)
    await expect(provider.getModelCapabilities?.("missing")).resolves.toBeNull()
    await expect(provider.getModelsPage?.({ page: 1, perPage: 1, search: "CLAUDE" })).resolves.toEqual({
      models: models?.slice(0, 1),
      hasNextPage: true,
    })
    await expect(provider.getModelsPage?.({ page: 2, perPage: 1, search: "CLAUDE" })).resolves.toEqual({
      models: models?.slice(1),
      hasNextPage: false,
    })
    expect(sent[0]).toMatchObject({ method: "GET", url: `${baseUrl}/models` })
  })

  it("recognizes model IDs synchronously and distinguishes lab icons from the router fallback", () => {
    const { provider } = backend(() => Response.error())
    expect(provider.supportsModel?.("anthropic/claude-a:free")).toBe(true)
    expect(provider.supportsModel?.("  ")).toBe(false)
    const fallback = provider.getIcon?.()
    const lab = provider.getIcon?.(request.model)
    expect(fallback).toMatch(/^data:image\/svg\+xml[,;]/u)
    expect(lab).toMatch(/^data:image\/svg\+xml[,;]/u)
    expect(lab).not.toBe(fallback)
    expect(provider.getIcon?.("unlisted/model")).toBe(fallback)
  })

  it("inspects the native image message with abbreviated data and public headers", async () => {
    const data = "QUJD".repeat(2048)
    const { provider, sent } = backend(() => Response.error(), { defaultHeaders: { "x-team": "review" } })
    const inspection = await provider.inspectRequest?.({
      ...request,
      messages: [{ role: "user", content: [{ type: "image", mediaType: "image/png", data }] }],
    })
    expect(inspection).toMatchObject({
      messagesPath: "messages",
      body: { messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: expect.any(String) } }] }] },
      metadata: { endpoint: `${baseUrl}/chat/completions` },
    })
    const headers = new Headers(inspection?.metadata?.headers)
    expect(headers.has("authorization")).toBe(false)
    expect(headers.get("x-team")).toBe("review")
    expect(JSON.stringify(inspection)).not.toContain(data)
    expect(sent).toHaveLength(0)
  })

  it("preserves provider attribution across stream events and scales small prices without 6-decimal rounding", async () => {
    const streamBody = [
      'data: {"choices":[{"delta":{"content":"hi"}}],"provider":"lab-A"}',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":4,"completion_tokens":2,"total_tokens":6,"pricing":{"prompt":"0.0000001234567","completion":"1e-13"}}}',
      "data: [DONE]",
      "",
    ].join("\n")
    const streamed = backend(() => new Response(streamBody, { headers: { "content-type": "text/event-stream" } }))
    const chunks = await Array.fromAsync(await streamed.provider.stream(request))
    expect(chunks.at(-1)).toMatchObject({
      type: "finish",
      usage: {
        provider: "lab-A",
        pricing: { inputPerMillion: 0.1234567, outputPerMillion: 1e-7 },
      },
    })

    const listed = backend(() =>
      Response.json({
        data: [
          {
            id: "openai/micro",
            name: "Micro",
            pricing: { prompt: "0.0000001234567", completion: "1e-13" },
          },
        ],
      }),
    )
    const models = await listed.provider.getModels?.()
    expect(models?.[0]).toMatchObject({ inputPrice: 0.1234567, outputPrice: 1e-7 })

    const emptyTrailingProviderBody = [
      'data: {"choices":[{"delta":{"content":"hi"}}],"provider":"lab-A"}',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"provider":"","usage":{"prompt_tokens":4,"completion_tokens":2,"total_tokens":6}}',
      "data: [DONE]",
      "",
    ].join("\n")
    const emptyTrailingProvider = backend(
      () => new Response(emptyTrailingProviderBody, { headers: { "content-type": "text/event-stream" } }),
    )
    const emptyTrailingChunks = await Array.fromAsync(await emptyTrailingProvider.provider.stream(request))
    expect(emptyTrailingChunks.at(-1)).toMatchObject({
      type: "finish",
      usage: { provider: "lab-A" },
    })
  })

  it("omits non-positive reasoning.maxTokens and treats empty responseId as absent metadata", async () => {
    const { provider, sent } = backend(() => Response.json(generated))
    await provider.generate({ ...request, reasoning: { maxTokens: 0 } })
    await provider.generate({ ...request, reasoning: { level: 75, levels: { 75: "low" }, maxTokens: -5 } })
    const [zeroBody, negativeBody] = await Promise.all(sent.map((r) => r.json()))
    expect(zeroBody).not.toHaveProperty("reasoning")
    expect(negativeBody).toMatchObject({ reasoning: { effort: "low" } })
    expect(negativeBody).not.toHaveProperty("reasoning.max_tokens")

    const summary: ResponseSummary = {
      model: request.model,
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      finishReason: "stop",
      responseId: "",
    }
    const meta = backend(() => Response.json({ data: { total_cost: 0.5 } }))
    await expect(meta.provider.getResponseMetadata?.(summary)).resolves.toBeNull()
    await expect(meta.provider.getResponseMetadata?.({ ...summary, responseId: "   " })).resolves.toBeNull()
    expect(meta.sent).toHaveLength(0)
  })
})
