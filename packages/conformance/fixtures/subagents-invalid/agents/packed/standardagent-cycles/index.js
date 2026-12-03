const side = (subagents) => ({ prompt: "work", subagents })
const human = { human: true }

export const agents = {
  solo: async () => ({ name: "solo", sideA: side([{ agent: "solo", immediate: true }]), sideB: human }),
  first: async () => ({ name: "first", sideA: side([{ agent: "second", immediate: true }]), sideB: human }),
  second: async () => ({
    name: "second",
    sideA: human,
    sideB: side([{ agent: "first", immediate: {}, hidden: true, optional: "OFF" }]),
  }),
}
export const prompts = { work: async () => ({ name: "work", model: "local", prompt: "Work", toolDescription: "Work" }) }
export const models = {
  local: async () => ({
    name: "local",
    model: "local",
    provider: () => {
      throw new Error("Validation only")
    },
  }),
}
export const __meta = {
  packageId: "standardagent-cycles",
  version: "1.0.0",
  entryAgents: ["solo", "first"],
  packedAt: 0,
}
export const handlers = {}
export const hooks = {}
export const tools = {}
