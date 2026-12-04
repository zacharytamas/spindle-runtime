import { defineHook } from "@standardagents/spec"
import { recordParentHook } from "../../parent-hook-trace.ts"

export default defineHook({
  hook: "after_thread_created",
  id: "record_birth",
  execute: (state, { source }) => recordParentHook(state, "record_birth", "after_thread_created", source),
})
