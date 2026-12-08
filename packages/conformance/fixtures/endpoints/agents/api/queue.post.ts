import { defineThreadEndpoint } from "@standardagents/spec"

export default defineThreadEndpoint(
  async (req, state) => {
    await state.queueMessage({ role: "user", content: await req.text() })
    return new Response(null, { status: 202 })
  },
  { access: "public" },
)
