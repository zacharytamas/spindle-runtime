export const agents = {}
export const handlers = {}
export const prompts = {}
export const models = {}
export const hooks = {}

export const tools = {
  exports_dot_string: async () => ({
    description: "A tool that shows which entry file Spindle imported",
    execute: async () => ({ status: "success", result: "" }),
  }),
}

export const __meta = {
  packageId: "standardagent-exports-dot-string",
  version: "1.0.0",
  entryAgents: [],
  packedAt: 1_764_028_800_000,
}
