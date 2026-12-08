import { defineThreadEndpoint } from "@standardagents/spec"

// M4-3b fix rounds 1 and 2, F8: an endpoint that returns as soon as its direct tool does. The tool's callback inherits
// the request's deadline, so the endpoint can settle at that deadline, and the deadline must still decide the status.
export default defineThreadEndpoint(async (_req, state) => new Response((await state.invokeTool("stall", {})).status), {
  access: "public",
})
