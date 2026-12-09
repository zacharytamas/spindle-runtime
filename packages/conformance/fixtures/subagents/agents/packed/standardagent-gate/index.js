const parentHooks = [
  {
    hook: "gate_before",
    reason: "Record the hook position on the parent.",
    stage: "before_parent",
  },
  {
    hook: "gate_after",
    reason: "Record the hook position on the parent.",
    stage: "after_parent",
  },
  {
    hook: "gate_default",
    reason: "Record the hook position on the parent.",
  },
  {
    hook: "gate_birth",
    reason: "Record the hook position on the parent.",
    stage: "before_parent",
  },
]
export const agents = {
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
  entryAgents: ["gate"],
  parentHooks: { gate: parentHooks },
}

const record = async (state, id, position, source) => {
  const log = (await state.getValue("parent_hook_trace")) ?? []
  await state.setValue("parent_hook_trace", [...log, { id, position, source }])
}
const messageHook = (id) => async () => ({
  id,
  hook: "before_create_message",
  execute: async (state, message, { source }) => {
    await record(state, id, "before_create_message", source)
    return message
  },
})
export const hooks = {
  gate_before: messageHook("gate_before"),
  gate_after: messageHook("gate_after"),
  gate_default: messageHook("gate_default"),
  gate_birth: async () => ({
    id: "gate_birth",
    hook: "after_thread_created",
    execute: (state, { source }) => record(state, "gate_birth", "after_thread_created", source),
  }),
}
