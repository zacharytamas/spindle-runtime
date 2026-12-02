import { defineHook } from "@standardagents/spec"
export default defineHook({
  id: "keeper_init",
  hook: "after_thread_created",
  execute: async (state) => {
    await state.setEnv("TOKEN", "keeper-token-5d2f9e81", { type: "secret" })
  },
})
