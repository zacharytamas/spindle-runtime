import { assert, describe, expect, it } from "@effect/vitest"
import { defineModel } from "@standardagents/spec"
import type { FetchLike, ProviderFactoryConfig, ProviderReasoningDetail, ProviderRequest } from "@standardagents/spec"
import { Effect } from "effect"
import { anthropic } from "#runtime/index.ts"
import { validate } from "#runtime/registry/validate.ts"
import { registryOf } from "#runtime/test/spindle-driver.ts"

const baseUrl = "https://anthropic.test/v1"
const request: ProviderRequest = { model: "claude-test", messages: [{ role: "user", content: "hello" }] }
const textBlock = { type: "text", text: "answer" }
const thinking = { type: "thinking", thinking: "private thought", signature: "sig-one" }
const encrypted = { type: "redacted_thinking", data: "opaque-one" }
const canonical = [
  { type: "text", text: thinking.thinking, data: thinking.signature, format: "anthropic-claude-v1" },
  { type: "encrypted", data: encrypted.data, format: "anthropic-claude-v1" },
]
const message = {
  id: "msg_one",
  type: "message",
  role: "assistant",
  model: request.model,
  stop_reason: "end_turn",
  content: [textBlock],
  usage: { input_tokens: 7, output_tokens: 3, cache_read_input_tokens: 2 },
}
const backend = (reply: () => Response = () => Response.json(message), config: Partial<ProviderFactoryConfig> = {}) => {
  const sent: Request[] = []
  const fetch: FetchLike = async (input, init) => {
    sent.push(input instanceof Request ? new Request(input, init) : new Request(String(input), init))
    return reply()
  }
  return { sent, provider: anthropic({ apiKey: "anthropic-token", baseUrl, ...config, fetch }) }
}

const frame = (type: string, fields: Record<string, unknown> = {}) =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`
const start = frame("message_start", {
  message: {
    ...message,
    content: [],
    stop_reason: null,
    usage: { input_tokens: 7, output_tokens: 0, cache_read_input_tokens: 2 },
  },
})
const block = (index: number, content: Record<string, unknown>, ...deltas: Record<string, unknown>[]) =>
  frame("content_block_start", { index, content_block: content }) +
  deltas.map((delta) => frame("content_block_delta", { index, delta })).join("") +
  frame("content_block_stop", { index })
const end = (stopReason: string) =>
  frame("message_delta", { delta: { stop_reason: stopReason }, usage: { output_tokens: 3 } }) + frame("message_stop")
const sse = (body: string) => new Response(body, { headers: { "content-type": "text/event-stream" } })
const followup = (details: ProviderReasoningDetail[] | undefined): ProviderRequest => ({
  ...request,
  messages: [
    ...request.messages,
    { role: "assistant", content: "answer", reasoningDetails: details ?? [] },
    { role: "user", content: "continue" },
  ],
})
const model = (providerOptions: unknown) =>
  defineModel({ name: "claude", model: request.model, provider: anthropic, providerOptions: providerOptions as never })

describe("Anthropic Messages", () => {
  it("declares the Anthropic key and configurable endpoint and deadline", () => {
    expect(anthropic.configSlots).toMatchObject({
      apiKey: { type: "secret", required: true, defaultEnv: "ANTHROPIC_API_KEY" },
      baseUrl: { type: "url", default: "https://api.anthropic.com/v1", defaultEnv: "ANTHROPIC_BASE_URL" },
      timeout: { type: "number" },
    })
    expect(anthropic.configSlots?.baseUrl?.required).not.toBe(true)
    expect(anthropic.configSlots?.timeout?.required).not.toBe(true)
  })

  it("validates thinking and sampling options when the model is defined", () => {
    const valid = { top_k: 4, thinking: { type: "enabled", budget_tokens: 1024 }, betas: ["beta-a"] }
    expect(model(valid).providerOptions).toEqual(valid)
    expect(() => model({ top_k: "four" })).toThrow(/providerOptions.*top_k/u)
    expect(() => model({ thinking: { type: "unrecognized" } })).toThrow(/providerOptions.*thinking/u)
  })

  it.each([false, 0, "", null])("rejects the bypassed falsy options %j during registry validation", async (value) => {
    const registry = registryOf({ agents: [], prompts: [], models: [model(value)], tools: {} })
    const { issues } = await Effect.runPromise(validate.pipe(Effect.provide(registry)))
    expect(issues).toContainEqual(
      expect.objectContaining({ code: "model_provider_options_invalid", path: "providerOptions", severity: "error" }),
    )
  })

  it("posts with the API key, API version, requested betas and custom headers", async () => {
    const { provider, sent } = backend(undefined, { defaultHeaders: { "x-team": "blue" } })
    await provider.generate({ ...request, providerOptions: { betas: ["beta-one", "beta-two"] } })
    expect(sent).toHaveLength(1)
    const [post] = sent
    assert(post)
    expect([post?.method, post?.url]).toEqual(["POST", `${baseUrl}/messages`])
    expect(Object.fromEntries(post.headers)).toMatchObject({
      "anthropic-version": "2023-06-01",
      "x-api-key": "anthropic-token",
      "x-team": "blue",
      "content-type": "application/json",
    })
    expect(post.headers.get("anthropic-beta")?.split(/,\s*/u)).toEqual(["beta-one", "beta-two"])
    expect(post.headers.has("authorization")).toBe(false)
    await expect(post.json()).resolves.toMatchObject({ model: request.model, max_tokens: 4096 })
    const custom = backend(undefined, { defaultHeaders: { authorization: "Bearer relay-key" } })
    await custom.provider.generate(request)
    expect(custom.sent[0]?.headers.get("authorization")).toBe("Bearer relay-key")
    expect(custom.sent[0]?.headers.has("anthropic-beta")).toBe(false)
  })

  it("extracts system text and merges an errored tool result, images and PDF into one user turn", async () => {
    const { provider, sent } = backend()
    await provider.generate({
      ...request,
      maxOutputTokens: 55,
      messages: [
        { role: "system", content: "Be brief" },
        ...request.messages,
        { role: "assistant", toolCalls: [{ id: "tool_a", name: "lookup", arguments: { q: "pdf" } }] },
        { role: "tool", toolCallId: "tool_a", toolName: "lookup", content: { type: "error", error: "unavailable" } },
        {
          role: "user",
          content: [
            { type: "image", mediaType: "image/png", data: "data:image/png;base64,YWJj" },
            {
              type: "file",
              mediaType: "application/pdf",
              data: "data:application/pdf;base64,ZGVm",
              filename: "file.pdf",
            },
          ],
        },
      ],
    })
    const body = await sent[0]?.json()
    expect(body).toMatchObject({
      system: "Be brief",
      max_tokens: 55,
      messages: [
        { role: "user" },
        { role: "assistant", content: [{ type: "tool_use", id: "tool_a", name: "lookup", input: { q: "pdf" } }] },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "tool_a", is_error: true },
            { type: "image", source: { type: "base64", media_type: "image/png", data: "YWJj" } },
            { type: "document", source: { type: "base64", media_type: "application/pdf", data: "ZGVm" } },
          ],
        },
      ],
    })
    expect(JSON.stringify(body)).toContain("unavailable")
  })

  it("maps enabled thinking, raises the default output ceiling and honors a disabled level", async () => {
    const { provider, sent } = backend()
    const levels = { 0: null, 100: "enabled" }
    for (const reasoning of [
      { level: 100, levels, maxTokens: 5000 },
      { level: 100, levels },
      { level: 0, levels, maxTokens: 5000 },
    ]) {
      await provider.generate({ ...request, reasoning })
    }
    const [budget, defaulted, disabled] = await Promise.all(sent.map((post) => post.json()))
    expect(budget).toHaveProperty("thinking", { type: "enabled", budget_tokens: 5000 })
    assert(typeof budget === "object" && budget !== null && "max_tokens" in budget)
    expect(budget.max_tokens).toBeGreaterThanOrEqual(5001)
    expect(defaulted).toMatchObject({ max_tokens: 4096, thinking: { type: "enabled", budget_tokens: 1024 } })
    expect(disabled).not.toHaveProperty("thinking")
  })

  it("clamps thinking budgets to the 1024 minimum and raises explicit maxOutputTokens above the budget", async () => {
    const { provider, sent } = backend()
    const levels = { 0: null, 100: "enabled" }
    for (const [maxOutputTokens, reasoning] of [
      [200, { level: 100, levels, maxTokens: 512 }],
      [2000, { level: 100, levels, maxTokens: 3000 }],
      [500, { level: 100, levels }],
    ] as const) {
      await provider.generate({ ...request, maxOutputTokens, reasoning })
    }
    const [floored, raised, defaulted] = await Promise.all(sent.map((post) => post.json()))
    expect(floored).toMatchObject({ max_tokens: 1025, thinking: { type: "enabled", budget_tokens: 1024 } })
    expect(raised).toMatchObject({ max_tokens: 3001, thinking: { type: "enabled", budget_tokens: 3000 } })
    expect(defaulted).toMatchObject({ max_tokens: 1025, thinking: { type: "enabled", budget_tokens: 1024 } })
  })

  it.each([
    ["end_turn", "stop"],
    ["stop_sequence", "stop"],
    ["max_tokens", "length"],
    ["tool_use", "tool_calls"],
    ["refusal", "content_filter"],
  ])("maps native stop reason %s and cached usage", async (reason, finishReason) => {
    const { provider } = backend(() => Response.json({ ...message, stop_reason: reason }))
    const result = await provider.generate(request)
    expect(result).toMatchObject({ content: "answer", finishReason, usage: { completionTokens: 3, cachedTokens: 2 } })
    expect(result.usage.promptTokens).toBeGreaterThanOrEqual(7)
    expect(result.usage.totalTokens).toBe(result.usage.promptTokens + 3)
    expect(result.metadata?.responseId ?? result.metadata?.requestId).toBe(message.id)
  })

  it("round trips signed and encrypted reasoning from generate to the next native request", async () => {
    const { provider, sent } = backend(() => Response.json({ ...message, content: [thinking, encrypted, textBlock] }))
    const result = await provider.generate(request)
    expect(result.reasoningDetails).toMatchObject(canonical)
    await provider.generate(followup(result.reasoningDetails))
    const body = await sent[1]?.json()
    expect(body).toHaveProperty(
      "messages.1",
      expect.objectContaining({ role: "assistant", content: [thinking, encrypted, textBlock] }),
    )
  })

  it("assembles thinking and signature deltas, echoes encrypted blocks and reconstructs local tool arguments", async () => {
    const events =
      start +
      block(
        0,
        { type: "thinking", thinking: "" },
        { type: "thinking_delta", thinking: "private " },
        { type: "thinking_delta", thinking: "thought" },
        { type: "signature_delta", signature: "sig-" },
        { type: "signature_delta", signature: "one" },
      ) +
      block(1, encrypted) +
      block(2, { type: "text", text: "" }, { type: "text_delta", text: "answer" }) +
      block(
        3,
        { type: "tool_use", id: "tool_a", name: "lookup", input: {} },
        { type: "input_json_delta", partial_json: '{"q":' },
        { type: "input_json_delta", partial_json: '"pdf"}' },
      ) +
      end("tool_use")
    const stream = backend(() => sse(events))
    const chunks = await Array.fromAsync(await stream.provider.stream(request))
    expect(chunks.flatMap((c) => (c.type === "reasoning-delta" ? [c.delta] : [])).join("")).toBe(thinking.thinking)
    expect(chunks.flatMap((c) => (c.type === "content-delta" ? [c.delta] : [])).join("")).toBe("answer")
    expect(chunks).toContainEqual(expect.objectContaining({ type: "tool-call-start", id: "tool_a", name: "lookup" }))
    expect(
      chunks.flatMap((c) => (c.type === "tool-call-delta" && c.id === "tool_a" ? [c.argumentsDelta] : [])).join(""),
    ).toBe('{"q":"pdf"}')
    expect(chunks).toContainEqual(
      expect.objectContaining({ type: "tool-call-done", id: "tool_a", arguments: { q: "pdf" } }),
    )
    const finish = chunks.find((c) => c.type === "finish")
    expect(finish).toMatchObject({
      finishReason: "tool_calls",
      reasoningDetails: canonical,
      usage: { completionTokens: 3, cachedTokens: 2 },
    })
    const next = backend()
    await next.provider.generate(followup(finish?.reasoningDetails))
    await expect(next.sent[0]?.json()).resolves.toHaveProperty(
      "messages.1",
      expect.objectContaining({
        role: "assistant",
        content: [thinking, encrypted, textBlock],
      }),
    )
  })

  it("advertises server search and sends local and server-executed tools in their native forms", async () => {
    const { provider, sent } = backend(() =>
      Response.json({
        ...message,
        stop_reason: "tool_use",
        content: [{ type: "tool_use", id: "lookup_a", name: "lookup", input: { q: "one" } }],
      }),
    )
    const tools = await provider.getTools?.(request.model)
    expect(tools).toMatchObject({
      web_search: { executionMode: "provider", executionProvider: "anthropic" },
    })
    const parameters = { type: "object", properties: { q: { type: "string" } } }
    const result = await provider.generate({
      ...request,
      tools: [
        { type: "function", function: { name: "lookup", description: "local search", parameters } },
        {
          type: "function",
          executionMode: "provider",
          executionProvider: "anthropic",
          function: { name: "web_search", description: "search the web" },
        },
      ],
    })
    await expect(sent[0]?.json()).resolves.toHaveProperty("tools", [
      { name: "lookup", description: "local search", input_schema: parameters },
      { type: "web_search_20250305", name: "web_search" },
    ])
    expect(result.toolCalls).toMatchObject([{ id: "lookup_a", name: "lookup", arguments: { q: "one" } }])
  })

  it("keeps native search results out of local calls and emits both search completion events", async () => {
    const use = { type: "server_tool_use", id: "srv_one", name: "web_search", input: { query: "weather" } }
    const result = {
      type: "web_search_tool_result",
      tool_use_id: use.id,
      content: [
        { type: "web_search_result", title: "Forecast", url: "https://weather.test", encrypted_content: "opaque" },
      ],
    }
    const json = backend(() => Response.json({ ...message, content: [use, result, textBlock] }))
    const completion = await json.provider.generate(request)
    expect(completion.providerTools).toContainEqual(
      expect.objectContaining({ id: use.id, name: use.name, status: "completed" }),
    )
    expect(completion.toolCalls ?? []).toEqual([])
    const stream = backend(() => sse(start + block(0, use) + block(1, result) + end("end_turn")))
    const chunks = await Array.fromAsync(await stream.provider.stream(request))
    expect(chunks.filter((c) => c.type === "tool-call-start")).toEqual([])
    expect(chunks.find((c) => c.type === "web-search-done")).toMatchObject({
      result: { id: use.id, status: "completed" },
    })
    expect(chunks.find((c) => c.type === "provider-tool-done")).toMatchObject({
      tool: { id: use.id, name: use.name, status: "completed" },
    })
  })

  it("surfaces a typed SSE error at EOF without a final blank line", async () => {
    const { provider } = backend(() =>
      sse(start + frame("error", { error: { type: "overloaded_error", message: "backend busy" } }).trimEnd()),
    )
    const chunks = await Array.fromAsync(await provider.stream(request))
    expect(chunks.at(-1)).toMatchObject({
      type: "error",
      error: expect.stringContaining("backend busy"),
      code: "server_error",
    })
    expect(chunks.find((c) => c.type === "finish")).toBeUndefined()
  })

  it("authenticates model discovery, filters the list and returns its last page", async () => {
    const data = ["claude-a", "other", "claude-b"].map((id) => ({
      id,
      display_name: id.toUpperCase(),
      type: "model",
      created_at: "2025-05-01T00:00:00Z",
    }))
    const { provider, sent } = backend(() => Response.json({ data, has_more: false }))
    const models = await provider.getModels?.("CLAUDE")
    expect(models).toMatchObject([
      { id: "claude-a", name: "CLAUDE-A" },
      { id: "claude-b", name: "CLAUDE-B" },
    ])
    expect(sent[0]).toMatchObject({ method: "GET", url: `${baseUrl}/models` })
    expect(Object.fromEntries(new Headers(sent[0]?.headers))).toMatchObject({
      "x-api-key": "anthropic-token",
      "anthropic-version": "2023-06-01",
    })
    await expect(provider.getModelsPage?.({ search: "claude", page: 1, perPage: 1 })).resolves.toEqual({
      models: models?.slice(0, 1),
      hasNextPage: true,
    })
    await expect(provider.getModelsPage?.({ search: "claude", page: 2, perPage: 1 })).resolves.toEqual({
      models: models?.slice(1),
      hasNextPage: false,
    })
  })

  it("advertises Claude IDs and an SVG icon synchronously", () => {
    const { provider } = backend()
    expect(provider.supportsModel?.("CLAUDE-SONNET")).toBe(true)
    expect(provider.supportsModel?.("other/claude-a")).toBe(false)
    expect(provider.getIcon?.(request.model)).toMatch(/^data:image\/svg\+xml[,;]/u)
  })

  it("inspects native image data with abbreviated base64 and no authentication headers", async () => {
    const data = "QUJD".repeat(2048)
    const { provider, sent } = backend(undefined, { defaultHeaders: { Authorization: "Bearer relay" } })
    const result = await provider.inspectRequest?.({
      ...request,
      messages: [{ role: "user", content: [{ type: "image", data, mediaType: "image/png" }] }],
    })
    expect(result).toMatchObject({
      messagesPath: "messages",
      body: {
        messages: [
          { role: "user", content: [{ type: "image", source: { type: "base64", data: expect.any(String) } }] },
        ],
      },
      metadata: { endpoint: `${baseUrl}/messages` },
    })
    const headers = new Headers(result?.metadata?.headers)
    expect(headers.has("authorization")).toBe(false)
    expect(headers.has("x-api-key")).toBe(false)
    expect(headers.get("anthropic-version")).toBe("2023-06-01")
    expect(JSON.stringify(result)).not.toContain(data)
    expect(sent).toHaveLength(0)
  })
})
