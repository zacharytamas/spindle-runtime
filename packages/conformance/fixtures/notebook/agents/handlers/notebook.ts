import { defineHandler } from "@standardagents/spec"

export default defineHandler({
  description: "Save a key=value note or look up a key.",
  execute: async (state, message) => {
    const [key, value] = (message.content ?? "").split("=")
    const reply =
      value === undefined
        ? await state.invokeTool("read_note", { key })
        : await state.invokeTool("write_note", { key, value })
    if (reply.status === "error" || reply.result === undefined) {
      throw new Error(reply.error ?? "Note tool returned no result")
    }
    await state.injectMessage({ role: "assistant", content: reply.result })
  },
})
