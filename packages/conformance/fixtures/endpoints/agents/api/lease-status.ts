import { defineThreadEndpoint } from "@standardagents/spec"

export default defineThreadEndpoint(async (_request, state) => Response.json(await state.status()), {
  access: "public",
})
