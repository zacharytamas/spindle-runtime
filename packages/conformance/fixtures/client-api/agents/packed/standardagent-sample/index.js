import { defineAgent, defineHandler, defineThreadEndpoint } from "@standardagents/spec"

export const __meta = { packageId: "sample", version: "1.0.0", entryAgents: ["labeled"], packedAt: 0 }
export const agents = {
  labeled: async () =>
    defineAgent({
      name: "labeled",
      title: "fixture-label",
      description: "Description with fixture-label",
      icon: "fixture-label",
      sideA: { human: true },
      sideB: { handler: "echo" },
    }),
}
export const handlers = {
  echo: async () =>
    defineHandler({
      description: "Record input",
      execute: async (state, message) => {
        await state.setValue("last", message.content)
      },
    }),
}
export const hooks = {}
export const tools = {}
export const prompts = {}
export const models = {}

const route = (name) => async () => defineThreadEndpoint(() => Response.json(name), { access: "public" })
export const threadEndpoints = {
  "stop/x": route("stop child"),
  "stream/x": route("stream child"),
  "[*].post": route("catch-all"),
  "[*].put": route("catch-all"),
}
