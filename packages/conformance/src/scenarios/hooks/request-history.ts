import { defineHook } from "@standardagents/spec"
import type { LLMMessage } from "@standardagents/spec"
import { expect } from "vitest"
import { history, rolesFor, SIDES, stubTool, using } from "#conformance/scenarios/harness.ts"
import type { Scenario, Setup } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"

import { hookIds } from "#conformance/scenarios/hooks/fixtures.ts"

export const H11: Scenario = {
  name: "H11 replays the reasoning of each assistant message that survives the request hooks and of no other, and none when include is false",
  requirements: ["80b5ff9b", "b9e3d243", "6e1d2f01"],
  run: async (driver) => {
    const source = { definition: "scripted", model: "scripted-model-v1" }
    const seed = (humanOn: "a" | "b") => {
      const { human, model } = rolesFor(humanOn)
      return [
        { role: human, content: "q1" },
        {
          role: model,
          content: "a1",
          reasoning_content: "thought one",
          reasoning_details: JSON.stringify([{ type: "text", text: "detail one" }]),
          metadata: { reasoning_source: source },
        },
        { role: human, content: "q2" },
        {
          role: model,
          content: "a2",
          reasoning_content: "thought two",
          reasoning_details: JSON.stringify([{ type: "text", text: "detail two" }]),
          metadata: { reasoning_source: source },
        },
      ]
    }
    const requestOf = async (humanOn: "a" | "b", hooks: Setup["hooks"], include?: boolean) => {
      const provider = new ScriptedProvider([{ text: "done" }])
      await using(
        driver,
        {
          provider,
          humanOn,
          ...(hooks === undefined ? {} : { hooks }),
          prompt: {
            includeChat: true,
            hooks: hookIds(hooks),
            ...(include === undefined ? {} : { reasoning: { include } }),
          },
        },
        async (session, thread) => {
          await session.seed(thread, seed(humanOn))
          await session.send(thread, "q3")
        },
      )
      return provider.requests[0]
    }
    const dropFilter = defineHook({
      hook: "filter_messages",
      id: "drop_a1",
      execute: async (_state, messages) => messages.filter((m) => m.content !== "a1"),
    })
    const dropPrefilter = defineHook({
      hook: "prefilter_llm_history",
      id: "drop_a2",
      execute: async (_state, messages) => messages.filter((m) => m.content !== "a2"),
    })
    const pass = defineHook({
      hook: "prefilter_llm_history",
      id: "pass",
      execute: async (_state, messages) => messages,
    })
    const restore = defineHook({
      hook: "prefilter_llm_history",
      id: "restore",
      execute: async (state, messages) => {
        const stored = state.execution?.messageHistory.find((m) => m.content === "a2")
        return messages.map((m) =>
          m.content === "a2"
            ? {
                ...m,
                reasoning_content: stored?.reasoning_content ?? "",
                reasoning_details: JSON.parse(stored?.reasoning_details ?? "[]"),
              }
            : m,
        )
      },
    })
    const replayed = (n: string, word: string) => ({
      role: "assistant",
      content: `a${n}`,
      reasoning: `thought ${word}`,
      reasoningDetails: [{ type: "text", text: `detail ${word}` }],
    })
    const assistants = (request: Awaited<ReturnType<typeof requestOf>>) =>
      history(request).filter((m) => m.role === "assistant")
    for (const humanOn of SIDES) {
      const plain = await requestOf(humanOn, undefined)
      expect(assistants(plain)).toEqual([replayed("1", "one"), replayed("2", "two")])
      expect(await requestOf(humanOn, [pass])).toEqual(plain)
      expect(assistants(await requestOf(humanOn, [dropFilter]))).toEqual([replayed("2", "two")])
      expect(assistants(await requestOf(humanOn, [dropPrefilter]))).toEqual([replayed("1", "one")])
      const bare = [
        { role: "assistant", content: "a1" },
        { role: "assistant", content: "a2" },
      ]
      const excluded = await requestOf(humanOn, [pass], false)
      expect(assistants(excluded)).toEqual(bare)
      expect(JSON.stringify(excluded)).not.toMatch(/thought|detail/u)
      const restored = await requestOf(humanOn, [restore], false)
      expect(assistants(restored)).toEqual(bare)
      expect(JSON.stringify(restored)).not.toMatch(/thought|detail/u)
    }
  },
}

export const H11b: Scenario = {
  name: "H11b sends every field of the array prefilter_llm_history returns that a provider message can hold",
  requirements: ["dfde10dc", "5cf7c4b6"],
  run: async (driver) => {
    const requestWith = async (returned: LLMMessage[]) => {
      const provider = new ScriptedProvider([{ text: "done" }])
      const hooks = [
        defineHook({
          hook: "prefilter_llm_history",
          id: "final_array",
          execute: async (_state, messages) => [...messages, ...returned],
        }),
      ]
      let logs = ""
      await using(driver, { provider, hooks, prompt: { hooks: ["final_array"] } }, async (session, thread) => {
        await session.send(thread, "go")
        logs = session.logs().join("\n")
      })
      return { history: history(provider.requests[0]), logs }
    }
    const image = { type: "image", data: "aGk=", mediaType: "image/png" }
    const kept = await requestWith([
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "x1",
            type: "function",
            function: { name: "noop", arguments: '{"a":1}' },
            extra_content: { sig: "s" },
          },
        ],
        reasoning_content: "why",
        reasoning_details: [{ type: "text", text: "detail" }],
      },
      { role: "tool", tool_call_id: "x1", name: "noop", content: [{ type: "text", text: "wrapped" }] },
      { role: "user", content: [{ type: "text", text: "look" }, image] },
    ])
    expect(kept.history).toEqual([
      { role: "user", content: "go" },
      {
        role: "assistant",
        content: null,
        toolCalls: [{ id: "x1", name: "noop", arguments: { a: 1 }, extraContent: { sig: "s" } }],
        reasoning: "why",
        reasoningDetails: [{ type: "text", text: "detail" }],
      },
      // Rule 29 of the thread files note joins a result's text parts before the final check.
      { role: "tool", toolCallId: "x1", toolName: "noop", content: "wrapped" },
      { role: "user", content: [{ type: "text", text: "look" }, image] },
    ])
    const failed = await requestWith([
      { role: "assistant", content: null, tool_calls: [{ id: "x4", function: { name: "noop", arguments: "{}" } }] },
      {
        role: "tool",
        tool_call_id: "x4",
        name: "noop",
        tool_status: "error",
        content: [
          { type: "text", text: "e" },
          { type: "text", text: "f" },
        ],
      },
    ])
    expect(failed.history.at(-1)).toEqual({
      role: "tool",
      toolCallId: "x4",
      toolName: "noop",
      content: { type: "error", error: "e\nf" },
    })
    for (const odd of [
      { role: "assistant", content: [{ type: "text", text: "caption" }, image] },
      { role: "system", content: [{ type: "text", text: "rules" }] },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "x2", function: { name: "noop", arguments: "not json" } }],
      },
      { role: "user", content: [{ type: "image", data: 7 }] },
      { role: "tool", tool_call_id: "x3", name: "noop", content: { type: "text", text: "an object" } },
    ] as LLMMessage[]) {
      const refused = await requestWith([odd])
      expect(refused.history).toEqual([{ role: "user", content: "go" }])
      expect(refused.logs).toContain("Hook final_array (prefilter_llm_history")
    }
  },
}

export const H11c: Scenario = {
  name: "H11c keeps each renamed caller paired with its result when two calls reuse an id",
  requirements: ["41278e5e", "d2ff2793"],
  run: async (driver) => {
    const rename = defineHook({
      hook: "filter_messages",
      id: "rename",
      execute: async (_state, messages) =>
        messages.map((message) => (message.tool_calls ? { ...message, id: `${message.id}-renamed` } : message)),
    })
    const call = (name: string) => ({ id: "dup", name, arguments: {} })
    const provider = new ScriptedProvider([
      { toolCalls: [call("first")] },
      { toolCalls: [call("second")] },
      { text: "done" },
    ])
    const tools = { first: stubTool("First", "one"), second: stubTool("Second", "two") }
    await using(
      driver,
      { provider, tools, hooks: [rename], prompt: { hooks: ["rename"] } },
      async (session, thread) => {
        await session.send(thread, "go")
        expect(history(provider.requests[2])).toEqual([
          { role: "user", content: "go" },
          { role: "assistant", content: null, toolCalls: [call("first")] },
          { role: "tool", toolCallId: "dup", toolName: "first", content: "one" },
          { role: "assistant", content: null, toolCalls: [call("second")] },
          { role: "tool", toolCallId: "dup", toolName: "second", content: "two" },
        ])
      },
    )
  },
}
