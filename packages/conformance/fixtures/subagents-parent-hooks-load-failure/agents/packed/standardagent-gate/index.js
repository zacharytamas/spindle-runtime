const parentHooks = [
  {
    hook: "mark",
    reason: "Record the hook position on the parent.",
    stage: "before_parent",
  },
  {
    hook: "offline",
    reason: "Record the hook position on the parent.",
  },
]
export const agents = {
  unavailable: async () => {
    throw new Error("agent module failed to load")
  },
  gate: async () => ({
    name: "gate",
    exposeAsTool: true,
    toolDescription: "Record parent hook order",
    sideA: { handler: "idle" },
    sideB: { human: true },
    parentHooks,
  }),
}
export const handlers = {
  idle: async () => ({ [Symbol.for("standardagents.handler")]: true, execute: async () => {} }),
}
export const models = {}
export const prompts = {}
export const tools = {}
export const __meta = {
  packageId: "standardagent-gate",
  version: "1.0.0",
  packedAt: 1_764_028_800_000,
  entryAgents: ["gate", "unavailable"],
  parentHooks: { gate: parentHooks },
}

export const hooks = {
  mark: async () => ({
    id: "mark",
    hook: "after_thread_created",
    execute: async (state) => state.setValue("partially_installed", true),
  }),
  offline: async () => {
    throw new Error("offline hook module failed to load")
  },
}
