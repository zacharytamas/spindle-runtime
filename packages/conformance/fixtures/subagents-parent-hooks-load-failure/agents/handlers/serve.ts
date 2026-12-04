import { defineHandler } from "@standardagents/spec"

export default defineHandler({
  execute: async (state) => {
    await state.setValue("handler_ran", true)
  },
})
