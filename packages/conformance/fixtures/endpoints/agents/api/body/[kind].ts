import { readFile } from "node:fs/promises"
import type { Controller } from "@standardagents/spec"

// M4-3b fix round 3, F6 and F7: an authenticated controller's 1 KiB binary body, ready with and without a declared
// length or a content type, or streamed in two halves that each wait a microtask, and a short text reply to pipeline
// behind it. M4-3b fix round 4: the same body after a timer and a file read, or in two halves a timer apart, a 17 MiB
// body with its declared length, and buffered text that keeps a proxied upstream's own chunked framing.
const bytes = Uint8Array.from({ length: 1024 }, (_, i) => i & 255)
const type = { "content-type": "application/x-package" }
const microtask = () => Promise.resolve()
const pause = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 5)
  })

const halves = (wait: () => Promise<unknown>) => {
  let half = 0
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        await wait()
        controller.enqueue(bytes.subarray(half * 512, ++half * 512))
        if (half === 2) {
          controller.close()
        }
      },
    },
    { highWaterMark: 0 },
  )
}

const body: Controller = async ({ params }) => {
  if (params.kind === "declared") {
    return new Response(bytes, { headers: { ...type, "content-length": "1024" } })
  }
  if (params.kind === "ready") {
    return new Response(bytes, { headers: type })
  }
  if (params.kind === "untyped") {
    return new Response(bytes, { headers: { "content-length": "1024" } })
  }
  if (params.kind === "streamed") {
    return new Response(halves(microtask), { headers: type })
  }
  if (params.kind === "paced") {
    return new Response(halves(pause), { headers: type })
  }
  if (params.kind === "waited") {
    await pause()
    await readFile(new URL(import.meta.url))
    return new Response(bytes, { headers: { ...type, "content-length": "1024" } })
  }
  if (params.kind === "large") {
    const large = new Uint8Array(17 * 1024 * 1024).fill(7)
    return new Response(large, { headers: { ...type, "content-length": String(large.byteLength) } })
  }
  if (params.kind === "proxied") {
    return new Response("hello world", { headers: { "content-type": "text/plain", "transfer-encoding": "chunked" } })
  }
  return "ready"
}

export default body
