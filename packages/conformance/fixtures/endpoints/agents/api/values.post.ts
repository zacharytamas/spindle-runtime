import { defineThreadEndpoint } from "@standardagents/spec"

export default defineThreadEndpoint(
  async (req, state) => {
    const prior = await state.getValue("current")
    await state.setValue("current", await req.text())
    await state.injectMessage({ role: "user", content: "snapshot current value" })
    const result = await state.invokeTool("exchange", {})
    return Response.json({
      execution: state.execution,
      id: state.threadId,
      prior,
      hook: await state.getValue("hook-saw"),
      result: result.result,
      after: await state.getValue("current"),
    })
  },
  { access: "public" },
)
