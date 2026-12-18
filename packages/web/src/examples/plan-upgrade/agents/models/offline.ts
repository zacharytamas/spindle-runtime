import { appendFileSync } from "node:fs"
import { defineModel } from "@standardagents/spec"
import type { ProviderMessage, ProviderStreamChunk } from "@standardagents/spec"
import { z } from "zod"
import { planInput } from "../prompts/plan.ts"

const batch = z.object({
  answers: z.array(z.object({ id: z.enum(["target", "compatibility"]), answer: z.string() })),
})

const nextCall = (messages: ProviderMessage[]) => {
  const inputs = messages.flatMap((message) =>
    message.role === "user" && typeof message.content === "string" ? [message.content] : [],
  )
  const [initial, ...batches] = inputs
  if (!initial) {
    throw new Error("Expected the initial upgrade request.")
  }
  const plan = planInput.parse(JSON.parse(initial))
  for (const text of batches) {
    for (const { id, answer } of batch.parse(JSON.parse(text)).answers) {
      plan[id] = answer
    }
  }
  if (!plan.target) {
    return {
      name: "ask_caller",
      args: { id: "target", prompt: "Which Node version does CI run?", progress: `Reviewing ${plan.package}` },
    }
  }
  if (!plan.compatibility) {
    return {
      name: "ask_caller",
      args: { id: "compatibility", prompt: "Which older versions must still work?" },
    }
  }
  return { name: "finish_plan", args: plan }
}

const respond = async function* (messages: ProviderMessage[]): AsyncGenerator<ProviderStreamChunk> {
  const { name, args } = nextCall(messages)
  const id = `call-${messages.length}`
  yield { type: "tool-call-start", id, name }
  yield { type: "tool-call-done", id, arguments: args }
  yield { type: "finish", finishReason: "tool_calls", usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } }
}

export default defineModel({
  name: "offline",
  model: "offline",
  provider: () => ({
    name: "local",
    specificationVersion: "1",
    async generate() {
      throw new Error("This example uses streaming.")
    },
    async stream({ messages }) {
      if (process.env.PLAN_UPGRADE_TRACE) {
        appendFileSync(process.env.PLAN_UPGRADE_TRACE, "x")
      }
      return respond(messages)
    },
  }),
})
