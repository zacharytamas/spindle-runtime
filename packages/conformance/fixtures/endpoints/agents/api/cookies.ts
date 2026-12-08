import { defineThreadEndpoint } from "@standardagents/spec"

// M4-3b fix round 1, F6: two cookies of one name with different paths, a repeated field, and no content type.
export default defineThreadEndpoint(
  () => {
    const headers = new Headers()
    headers.append("set-cookie", "ui=dark; Path=/")
    headers.append("set-cookie", "ui=compact; Path=/settings")
    headers.append("x-multi", "a")
    headers.append("x-multi", "b")
    return new Response(new Uint8Array([1]), { headers })
  },
  { access: "public" },
)
