import { defineThreadEndpoint } from "@standardagents/spec"

export default defineThreadEndpoint(async (req, state) =>
  Response.json(await state.invokeTool("subagent_create", await req.json())),
)
