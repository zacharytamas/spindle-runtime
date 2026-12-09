import type { Stream } from "effect"
import { Headers, HttpServerResponse } from "effect/http"

// Rule 12 and M4-3b fix round 1, F6: a package's Response passes through with the fields it holds. Effect's fromWeb and
// its header constructors key Set-Cookie by cookie name or join repeated values, and give a body with no content type
// application/octet-stream, so the runtime builds the server response itself. The listener's adapter writes this
// record, where each Set-Cookie field is one entry of an array. Effect's toWeb copies it into a Web Headers, which reads
// the iterator first: one pair per field, so each Set-Cookie stays its own line. Any other repeated field is the one
// combined value that the package's Headers holds.
const fieldsOf = (headers: globalThis.Headers): Headers.Headers => {
  const pairs = [...headers]
  const record: Record<string, string | readonly string[]> = Object.fromEntries(pairs)
  const cookies = headers.getSetCookie()
  if (cookies.length > 0) {
    record["set-cookie"] = cookies
  }
  Object.defineProperty(record, Symbol.iterator, { value: () => pairs[Symbol.iterator]() })
  // shortcut: an array value is outside Effect's Headers type, upgrade when Effect's Headers holds repeated fields.
  return Headers.fromRecordUnsafe(record as Record<string, string>)
}

// The adapter and toWeb send exactly these fields, so the stream body's default content type is never sent, and the
// package's own framing fields are the only ones: a declared length frames the body, and without one it goes chunked.
export const passThrough = (response: Response, body: Stream.Stream<Uint8Array, unknown> | undefined) => {
  const options = { status: response.status, statusText: response.statusText }
  const sent = body === undefined ? HttpServerResponse.empty(options) : HttpServerResponse.stream(body, options)
  return Object.assign(sent, { headers: fieldsOf(response.headers) })
}
