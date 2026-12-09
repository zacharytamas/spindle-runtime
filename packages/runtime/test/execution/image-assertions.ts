import { expect } from "@effect/vitest"
import type { ScriptedProvider } from "#conformance/ScriptedProvider.ts"

const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null

// Accept both the package request (camelCase) and the JSON received by fetch (snake_case).
export const groupsAreContiguous = (messages: unknown) => {
  expect.assert(Array.isArray(messages), "expected a messages array")
  const pending = new Set<string>()
  for (const message of messages) {
    expect.assert(record(message))
    if (message.role === "tool") {
      const id = message.toolCallId ?? message.tool_call_id
      expect.assert(typeof id === "string" && pending.delete(id), `unexpected tool result ${id}`)
      if (Array.isArray(message.content)) {
        expect(message.content.map((part) => part.type)).not.toContain("image")
        expect(message.content.map((part) => part.type)).not.toContain("image_url")
      }
      continue
    }
    expect([...pending], "missing result before the next message").toEqual([])
    if (message.role === "assistant") {
      const calls = message.toolCalls ?? message.tool_calls ?? []
      expect.assert(Array.isArray(calls))
      for (const call of calls) {
        expect.assert(typeof call.id === "string" && call.id.length > 0 && !pending.has(call.id))
        pending.add(call.id)
      }
    }
  }
  expect([...pending], "missing result at end of request").toEqual([])
}

export const lastHistory = (provider: ScriptedProvider) => {
  for (const request of provider.requests) {
    groupsAreContiguous(request.messages)
  }
  const last = provider.requests.at(-1)
  expect.assert(last, "expected a provider request")
  return last.messages.slice(1)
}
