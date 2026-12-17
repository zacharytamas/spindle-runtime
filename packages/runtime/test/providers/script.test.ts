import type { ProviderStreamChunk } from "@standardagents/spec"
import { Effect, Exit } from "effect"
import { describe, expect, it, test } from "vitest"
import { decodeScript, scriptedProvider } from "#runtime/providers/script.ts"

const request = { model: "m", messages: [] }

describe("scriptedProvider", () => {
  it.each(["statusCode", "retryAfter"])("rejects an overflowing JSON number in %s", async (field) => {
    const text = `{"responses":[{"error":{"message":"busy","${field}":1e400}}]}`
    expect(Exit.isFailure(await Effect.runPromiseExit(decodeScript(text)))).toBe(true)
  })

  it("returns from generate the text, calls, finish, and usage that stream yields for the same response", async () => {
    const chunks: ProviderStreamChunk[] = [
      { type: "content-delta", delta: "Looking." },
      { type: "tool-call-start", id: "c1", name: "lookup" },
      { type: "tool-call-done", id: "c1", arguments: { q: "rain" } },
      { type: "finish", finishReason: "tool_calls", usage: { promptTokens: 6, completionTokens: 3, totalTokens: 9 } },
    ]
    const provider = scriptedProvider({ responses: [{ chunks }], repeat: true })
    const streamed: ProviderStreamChunk[] = []
    for await (const chunk of await provider.stream(request)) {
      streamed.push(chunk)
    }
    expect(streamed).toStrictEqual(chunks)
    await expect(provider.generate(request)).resolves.toStrictEqual({
      content: "Looking.",
      toolCalls: [{ id: "c1", name: "lookup", arguments: { q: "rain" } }],
      finishReason: "tool_calls",
      usage: { promptTokens: 6, completionTokens: 3, totalTokens: 9 },
    })
  })

  it("honors reasoning.exclude for scripted text and explicit chunks without changing a repeat", async () => {
    const usage = { promptTokens: 2, completionTokens: 1, totalTokens: 3 }
    const reasoningDetails = [{ type: "text", text: "private" }]
    const content = { type: "content-delta", delta: "shown" }
    const finish = { type: "finish", finishReason: "stop", usage }
    const chunks = [
      { type: "reasoning-delta", delta: "private" },
      { type: "reasoning-done" },
      content,
      { ...finish, reasoningDetails },
    ]
    const excluding = { ...request, reasoning: { exclude: true } }
    for (const response of [{ text: "shown", reasoning: "private" }, { chunks }]) {
      const provider = scriptedProvider({ responses: [response], repeat: true })
      const streamed = []
      for await (const chunk of await provider.stream(excluding)) {
        streamed.push(chunk)
      }
      const expected = response.chunks ? usage : { promptTokens: 0, completionTokens: 0, totalTokens: 0 }
      expect(streamed).toStrictEqual([content, { ...finish, usage: expected }])
      await expect(provider.generate(excluding)).resolves.toStrictEqual({
        content: "shown",
        finishReason: "stop",
        usage: expected,
      })
      const repeated = await provider.generate(request)
      expect(repeated.reasoning).toBe("private")
      expect(repeated.reasoningDetails).toStrictEqual(response.chunks ? reasoningDetails : undefined)
    }
  })

  it("fails generate, like stream, for a response that has no finish chunk or that ends in an error chunk", async () => {
    const provider = scriptedProvider({
      responses: [
        { chunks: [{ type: "content-delta", delta: "half" }] },
        { chunks: [{ type: "error", error: "overloaded", code: "rate_limit" }] },
      ],
    })
    const failures = [
      await provider.generate(request).catch((error) => error),
      await provider.generate(request).catch((error) => error),
    ]
    expect(failures.map((error) => [error.constructor.name, error.code, error.isRetryable])).toStrictEqual([
      ["ProviderError", "server_error", true],
      ["ProviderError", "rate_limit", true],
    ])
  })
})

test("section 13 routes stream and generate by model with independent repeat, shared call ids and a model-specific exhaustion error", async () => {
  const call = (name: string) => ({ toolCalls: [{ name, arguments: {} }] })
  const script = await Effect.runPromise(
    decodeScript(
      JSON.stringify({
        responses: [call("fallback")],
        byModel: {
          lead: { responses: [call("parent")] },
          researcher: { responses: [call("child")], repeat: true },
        },
      }),
    ),
  )
  const provider = scriptedProvider(script)
  const first = await provider.generate({ ...request, model: "lead" })
  expect(first.toolCalls?.[0]?.name).toBe("parent")
  const chunks = []
  for await (const chunk of await provider.stream({ ...request, model: "researcher" })) {
    chunks.push(chunk)
  }
  const start = chunks.find((c) => c.type === "tool-call-start")
  expect(start?.name).toBe("child")
  const again = await provider.generate({ ...request, model: "researcher" })
  expect(again.toolCalls?.[0]?.name).toBe("child")
  const fallback = await provider.generate({ ...request, model: "other" })
  expect(fallback.toolCalls?.[0]?.name).toBe("fallback")
  expect(
    new Set([first.toolCalls?.[0]?.id, start?.id, again.toolCalls?.[0]?.id, fallback.toolCalls?.[0]?.id]).size,
  ).toBe(4)
  await expect(provider.generate({ ...request, model: "lead" })).rejects.toThrow(
    "The script has no response left for request 2 of model lead",
  )
})
