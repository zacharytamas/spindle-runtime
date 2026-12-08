import { defineThreadEndpoint } from "@standardagents/spec"

// M4-3b fix round 2, F6: a package's correct, explicit length beside its own media type, date and two same-name cookies.
export default defineThreadEndpoint(
  () =>
    new Response(new Uint8Array([1]), {
      headers: [
        ["content-length", "1"],
        ["content-type", "application/x-package"],
        ["date", "Thu, 01 Jan 1970 00:00:00 GMT"],
        ["set-cookie", "ui=dark; Path=/"],
        ["set-cookie", "ui=compact; Path=/settings"],
      ],
    }),
  { access: "public" },
)
