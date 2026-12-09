import { defineThreadEndpoint } from "@standardagents/spec"
import { mark, markSync, wait } from "../../../gate.ts"

export default defineThreadEndpoint(
  async (req, state, params) => {
    req.signal.addEventListener(
      "abort",
      () => {
        markSync("aborted")
      },
      { once: true },
    )
    if (params.mode === "stream") {
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array([17]))
            void wait("probe-settled")
              .then(() => state.setValue("after-return", true))
              .then(
                () => mark("settled-token", "committed"),
                () => mark("settled-token", "refused"),
              )
              .catch(() => {})
          },
          cancel() {
            return mark("cancelled")
          },
        }),
      )
    }
    const write = async () => {
      if (params.mode === "admitted") {
        return state.injectMessage({ role: "user", content: "write held in hook" })
      }
      await mark("entered")
      await wait("release")
      return state.setValue("late", true)
    }
    await write().then(
      () => mark("write-finished", "committed"),
      () => mark("write-finished", "refused"),
    )
    return new Response("late response")
  },
  { access: "public" },
)
