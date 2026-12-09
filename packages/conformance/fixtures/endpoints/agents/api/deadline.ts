import { defineThreadEndpoint } from "@standardagents/spec"
import { mark, markSync, wait } from "../../gate.ts"

// M4-3b fix round 1, F7: a body whose first byte is sent at once and whose rest waits for the test's release.
export default defineThreadEndpoint(
  (req) => {
    req.signal.addEventListener(
      "abort",
      () => {
        markSync("aborted")
      },
      { once: true },
    )
    const encoder = new TextEncoder()
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode("A"))
          void wait("release").then(
            () => {
              try {
                controller.enqueue(encoder.encode("B"))
                controller.close()
              } catch {}
            },
            () => {},
          )
        },
        cancel() {
          return mark("cancelled")
        },
      }),
    )
  },
  { access: "public" },
)
