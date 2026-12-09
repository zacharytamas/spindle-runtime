import type { Endpoint } from "#runtime/registry/endpoints.ts"
import { bestRoute, type Route, type Segment } from "#runtime/server/match.ts"

// Client API design note rules 5 and 6, server rule 2: the runtime's routes below {prefix}/threads/{threadId}. Every one
// is authenticated (Client API section 3.1 item 1).

export type RuntimeRoute = Route & {
  readonly access: "authenticated"
  readonly runtime: "variables" | "thread" | "messages" | "message" | "file"
}

const access = "authenticated"

// Runtime section 7.5: the bootstrap's GET and POST of variables/[].
const VARIABLES: ReadonlyArray<RuntimeRoute> = ["GET", "POST"].map((method) => ({
  method,
  pattern: [
    { kind: "static", text: "variables" },
    { kind: "param", name: "id" },
  ],
  key: `${method} /variables/[]`,
  access,
  runtime: "variables",
}))

// Client API sections 11, 13, and 14: message reads and deletes, and file reads on the raw segments after fs.
const CLIENT: ReadonlyArray<RuntimeRoute> = [
  { method: "GET", pattern: [{ kind: "static", text: "messages" }], key: "GET /messages", access, runtime: "messages" },
  {
    method: "DELETE",
    pattern: [
      { kind: "static", text: "messages" },
      { kind: "param", name: "messageId" },
    ],
    key: "DELETE /messages/[]",
    access,
    runtime: "message",
  },
  {
    method: "GET",
    pattern: [
      { kind: "static", text: "fs" },
      { kind: "param", name: "*" },
    ],
    key: "GET /fs/[*]",
    access,
    runtime: "file",
  },
]

// Client API section 8: GET {prefix}/threads/{threadId}, the thread itself, with no endpoint path.
const THREAD: RuntimeRoute = { method: "GET", pattern: [], key: "GET", access: "authenticated", runtime: "thread" }

const isStatic = (segment: Segment | undefined, texts: ReadonlyArray<string>) =>
  segment?.kind === "static" && texts.includes(segment.text)

// Rule 5: one predicate for validation and dispatch, where a request path is a pattern of static segments. A pattern is
// reserved when it is exactly messages, fs, stop, or stream, or lies beneath messages/ or fs/ (Client API section 2
// item 2), or is the bootstrap's method and variables/[]. stop/x and stream/x stay open to packages. A package route
// that only overlaps a reserved one, such as a catch-all or the static leaf variables/x, keeps every other path (server
// rule 2, M4-3b fix round 1, F5).
export const reserved = (method: string, pattern: ReadonlyArray<Segment>) => {
  const [head, leaf] = pattern
  if (isStatic(head, ["messages", "fs"]) || (pattern.length === 1 && isStatic(head, ["stop", "stream"]))) return true
  const bootstrap = (method === "GET" || method === "POST") && pattern.length === 2 && isStatic(head, ["variables"])
  return bootstrap && leaf?.kind === "param" && leaf.name !== "*"
}

// Rules 5 and 6, server rule 3 (b): the route for a method and an endpoint path, or undefined for no route. A path with
// no endpoint path is the thread's own. A runtime route that matches wins before any package specificity, and any other
// reserved path matches no package route, so a package catch-all keeps only the paths outside the reservation.
export const dispatch = (
  method: string,
  segments: ReadonlyArray<string> | undefined,
  endpoints: ReadonlyArray<Endpoint>,
) => {
  if (segments === undefined) return method === "GET" ? { route: THREAD, params: {} } : undefined
  const runtime = bestRoute<Endpoint | RuntimeRoute>([...VARIABLES, ...CLIENT], method, segments)
  if (runtime !== undefined) return runtime
  const path = segments.map((text): Segment => ({ kind: "static", text }))
  return reserved(method, path) ? undefined : bestRoute<Endpoint | RuntimeRoute>(endpoints, method, segments)
}
