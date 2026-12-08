import { defineThreadEndpoint } from "@standardagents/spec"
import { mark, wait } from "../../gate.ts"

export default defineThreadEndpoint(
  async (req, state) => {
    const id = await req.text()
    if (new URL(req.url).searchParams.has("wait")) {
      await mark("cancel-ready")
      await wait("cancel-go")
    }
    return Response.json(await state.removeScheduledEffect(id))
  },
  { access: "public" },
)
