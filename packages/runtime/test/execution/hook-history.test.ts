import { defineHook } from "@standardagents/spec"
import { expect, test } from "vitest"
import { history, runTurn } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { isRequestHistory } from "#runtime/execution/llm-history.ts"
import { spindleDriver } from "#runtime/test/spindle-driver.ts"

test.each(["messages", "attachments"] as const)("discards filter_messages edits with sparse %s", async (sparse) => {
  const provider = new ScriptedProvider([{ text: "done" }])
  const filter = defineHook({
    id: "sparse",
    hook: "filter_messages",
    execute: async (_state, messages) => {
      const edited = messages.map((message) => ({ ...message, content: "edited" }))
      if (sparse === "messages") {
        edited.length += 1
      } else {
        for (const message of edited) {
          message.attachments = new Array(1)
        }
      }
      return edited
    },
  })
  const outcome = await runTurn(spindleDriver, { provider, hooks: [filter], prompt: { hooks: ["sparse"] } }, "go")
  expect(outcome?.reason).toBe("stop_on_response")
  expect(history(provider.requests[0])).toStrictEqual([{ role: "user", content: "go" }])
})

test("dispatches the request when a hidden tool call has a malformed name", async () => {
  const provider = new ScriptedProvider([{ text: "done" }])
  const filter = defineHook({
    id: "hidden_call",
    hook: "filter_messages",
    execute: async (_state, messages) =>
      messages.map((message) => ({
        ...message,
        role: "user" as const,
        tool_calls: '[{"id":"hidden","function":{"na\\u006de":{"toString":0},"arguments":"{}"}}]',
      })),
  })
  const outcome = await runTurn(spindleDriver, { provider, hooks: [filter], prompt: { hooks: ["hidden_call"] } }, "go")
  expect(outcome?.reason).toBe("stop_on_response")
  expect(provider.requests[0]?.messages.at(-1)).toStrictEqual({ role: "user", content: "go" })
})

test("keeps shared call metadata shared inside a prefilter and isolates its failed edits from dispatch", async () => {
  const shared = { text: "original" }
  const filter = defineHook({
    hook: "filter_messages",
    id: "calls",
    execute: async (_state, messages) => [
      ...messages,
      ...["a", "b"].flatMap((id) => [
        {
          id,
          role: "assistant" as const,
          content: null,
          created_at: 0,
          tool_calls: JSON.stringify([{ id, function: { name: "call", arguments: "{}" } }]),
          metadata: { tool_call_extra: { [id]: shared } },
        },
        { id: `${id}-result`, role: "tool" as const, content: "ok", created_at: 0, name: "call", tool_call_id: id },
      ]),
    ],
  })
  const seen: string[] = []
  const edit = defineHook({
    hook: "prefilter_llm_history",
    id: "edit",
    execute: async (_state, messages) => {
      const calls = messages.flatMap((message) => (Array.isArray(message.tool_calls) ? message.tool_calls : []))
      calls[0].extra_content.text = "edited"
      seen.push(calls[1].extra_content.text)
      throw new Error("discard edits")
    },
  })
  const provider = new ScriptedProvider([{ text: "done" }])
  await runTurn(spindleDriver, { provider, hooks: [filter, edit], prompt: { hooks: ["calls", "edit"] } }, "go")
  expect(seen).toStrictEqual(["edited"])
  expect(
    provider.requests[0]?.messages.flatMap((m) =>
      m.role === "assistant" ? (m.toolCalls?.map((c) => c.extraContent?.text) ?? []) : [],
    ),
  ).toStrictEqual(["original", "original"])
})

for (const defect of ["orphan", "hidden peer", "split"] as const) {
  test(`rejects filter_messages history with a pairing defect (${defect})`, async () => {
    const provider = new ScriptedProvider([{ text: "unexpected" }])
    const filter = defineHook({
      id: "break_group",
      hook: "filter_messages",
      execute: async (_state, messages) => {
        const result = { id: "result", role: "tool" as const, tool_call_id: "call", content: "ok", created_at: 0 }
        if (defect === "orphan") {
          return [...messages, result]
        }
        const holder = {
          id: "holder",
          role: "assistant" as const,
          content: null,
          created_at: 0,
          tool_calls: JSON.stringify([{ id: "call", function: { name: "tool", arguments: "{}" } }]),
        }
        if (defect === "hidden peer") {
          return [...messages, { ...holder, role: "user" as const }, result]
        }
        return [...messages, holder, { id: "split", role: "user" as const, content: "between", created_at: 0 }, result]
      },
    })
    const outcome = await runTurn(spindleDriver, { provider, hooks: [filter], prompt: { hooks: [filter.id] } }, "go")
    expect(outcome?.reason).toBe("fatal_error")
    expect(provider.requests).toHaveLength(0)
  })
}

test("rejects prefilter history with invalid JSON in a tool call's arguments", () => {
  const call = { id: "one", function: { name: "echo", arguments: "{" } }
  expect(isRequestHistory([{ role: "assistant", tool_calls: [call] }])).toBe(false)
})

test("omits non-JSON tool metadata from a provider call", async () => {
  const filter = defineHook({
    hook: "filter_messages",
    id: "metadata",
    execute: async (_state, messages) => [
      ...messages,
      {
        id: "a",
        role: "assistant" as const,
        content: null,
        created_at: 0,
        tool_calls: JSON.stringify([{ id: "one", function: { name: "sample", arguments: "{}" } }]),
        metadata: { tool_call_extra: { one: { labels: new Set(["sample"]) } } },
      },
      { id: "b", role: "tool" as const, tool_call_id: "one", content: "ok", created_at: 0 },
    ],
  })
  const provider = new ScriptedProvider([{ text: "done" }])
  const outcome = await runTurn(spindleDriver, { provider, hooks: [filter], prompt: { hooks: [filter.id] } }, "go")
  expect(outcome?.reason).toBe("stop_on_response")
  expect(
    provider.requests[0]?.messages.flatMap((m) => (m.role === "assistant" ? (m.toolCalls ?? []) : [])),
  ).toStrictEqual([{ id: "one", name: "sample", arguments: {} }])
})

test("projects content parts and reasoning details onto their provider types without configured secrets", async () => {
  const filter = defineHook({
    hook: "prefilter_llm_history",
    id: "project",
    execute: async (_state, messages) => [
      ...messages,
      {
        role: "user",
        content: [
          {
            type: "image_url",
            annotation: "local",
            image_url: { url: "https://example.org/image", detail: "auto", annotation: "local" },
          },
          { type: "image", data: "AA==", mediaType: "image/png", annotation: "local" },
          { type: "file", data: "AA==", mediaType: "application/pdf", filename: "sample.pdf", annotation: "local" },
        ],
      },
      {
        role: "assistant",
        content: "reply",
        reasoning_details: [{ type: "text", id: "r1", data: "signature", annotation: "local" }],
      },
    ],
  })
  const provider = new ScriptedProvider([{ text: "done" }])
  const outcome = await runTurn(spindleDriver, { provider, hooks: [filter], prompt: { hooks: [filter.id] } }, "go")
  expect(outcome?.reason).toBe("stop_on_response")
  expect(provider.requests[0]?.messages.slice(-2)).toStrictEqual([
    {
      role: "user",
      content: [
        { type: "image_url", image_url: { url: "https://example.org/image", detail: "auto" } },
        { type: "image", data: "AA==", mediaType: "image/png" },
        { type: "file", data: "AA==", mediaType: "application/pdf", filename: "sample.pdf" },
      ],
    },
    { role: "assistant", content: "reply", reasoningDetails: [{ type: "text", id: "r1", data: "signature" }] },
  ])
})
