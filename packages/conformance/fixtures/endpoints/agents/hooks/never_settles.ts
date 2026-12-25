import { defineHook } from "@standardagents/spec"

export default defineHook({
  id: "never_settles",
  hook: "after_thread_created",
  execute: () => new Promise<void>(() => {}),
})
