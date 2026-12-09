import { defineThreadEndpoint } from "@standardagents/spec"

export default defineThreadEndpoint(
  async (req) =>
    new Response(await req.arrayBuffer(), {
      status: 422,
      headers: { "content-type": "application/x-fixture", "x-package": "receipt" },
    }),
  { access: "public" },
)
