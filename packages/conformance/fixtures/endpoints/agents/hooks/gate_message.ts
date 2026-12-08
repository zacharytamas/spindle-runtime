import { defineHook } from "@standardagents/spec"
import { mark, wait } from "../../gate.ts"

export default defineHook({
  hook: "before_create_message",
  id: "gate_message",
  execute: async (state, draft) => {
    if (draft.content === "snapshot current value") {
      await state.setValue("hook-saw", await state.getValue("current"))
    }
    if (draft.content === "write held in hook") {
      await mark("admitted")
      await wait("release")
      await mark("hook-returning")
    }
    // M4-3b fix round 2, F3: Hooks section 4.1 stores the record the hook returns, so a hook may choose its id.
    if (draft.content?.startsWith("choose id ")) {
      return { ...draft, id: draft.content.slice("choose id ".length) }
    }
    return draft
  },
})
