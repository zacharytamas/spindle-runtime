import { defineHook } from "@standardagents/spec"

export default defineHook({
  id: "visibility",
  hook: "before_create_message",
  execute: async (_state, draft) => ({
    ...draft,
    silent: draft.content === "quiet",
    status: draft.content === "unsettled" ? "pending" : draft.status,
  }),
})
