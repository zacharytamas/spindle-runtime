import { defineThreadEndpoint } from "@standardagents/spec"

export default defineThreadEndpoint(
  async (req, state) => {
    await state.setValue("invoked", true)
    return new URL(req.url).searchParams.has("read")
      ? Response.json({
          bytes: [...new Uint8Array(await req.arrayBuffer())],
          header: req.headers.get("x-test"),
          method: req.method,
        })
      : new Response("ok")
  },
  { access: "public" },
)
