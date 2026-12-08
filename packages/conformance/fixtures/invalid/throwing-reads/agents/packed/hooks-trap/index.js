const parentHooks = [{ hook: "share_context", reason: "Shows the relay context to the parent." }]

export const agents = {
  relay: async () => ({
    name: "relay",
    exposeAsTool: true,
    toolDescription: "Relays messages",
    sideA: { handler: "relay_pipe" },
    sideB: { human: true },
    parentHooks,
  }),
}

export const handlers = {
  relay_pipe: async () => ({ [Symbol.for("standardagents.handler")]: true, execute: async () => {} }),
}

export const prompts = {}
export const tools = {}
export const models = {}

export const hooks = {
  share_context: async () => ({
    hook: "filter_messages",
    id: "share_context",
    execute: async (_state, messages) => messages,
  }),
}

export const __meta = {
  packageId: "standardagent-hooks-trap",
  version: "1.0.0",
  entryAgents: ["relay"],
  packedAt: 1_764_028_800_000,
  get parentHooks() {
    throw new Error("The parentHooks getter of __meta throws")
  },
}
