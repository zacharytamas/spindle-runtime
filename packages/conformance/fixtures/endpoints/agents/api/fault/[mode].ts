import { defineThreadEndpoint } from "@standardagents/spec"
import { mark, markSync, wait } from "../../../gate.ts"

export default defineThreadEndpoint(
  async (req, _state, params) => {
    const detail = req.headers.get("x-detail") ?? "fixture error"
    if (params.mode === "throw") {
      throw new Error(detail)
    }
    if (params.mode === "resolve" || params.mode === "reject" || params.mode === "stream") {
      req.signal.addEventListener(
        "abort",
        () => {
          markSync("aborted")
        },
        { once: true },
      )
      await mark("entered")
      await wait("release")
      await mark("settling", String(req.signal.aborted))
      if (params.mode === "reject") {
        throw new Error(detail)
      }
      // M4-3b fix round 3: a stream first produced after the request's wait ended, which marks its cancellation.
      if (params.mode === "stream") {
        return new Response(
          new ReadableStream({
            start: (controller) => controller.enqueue(new TextEncoder().encode(detail)),
            cancel: () => mark("cancelled"),
          }),
        )
      }
      return new Response(detail)
    }
    return JSON.parse("{}")
  },
  { access: "public" },
)
