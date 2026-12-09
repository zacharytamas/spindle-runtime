import { defineHook } from "@standardagents/spec"

export default defineHook({
  id: "keeper_init",
  hook: "after_thread_created",
  execute: async (state) => {
    const token = "keeper-token-5d2f9e81"
    await state.setEnv("TOKEN", token, { type: "secret" })
    await state.writeFile(`/report-${token}.txt`, "keeper report", `text/x-${token}`, {
      metadata: { [`source-${token}`]: { label: `report ${token}` } },
    })
  },
})
