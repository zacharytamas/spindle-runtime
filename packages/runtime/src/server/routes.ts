import type { Endpoint } from "#runtime/registry/endpoints.ts"
import { bestRoute, decoded, rawPath } from "#runtime/server/match.ts"
import type { Route, Segment } from "#runtime/server/match.ts"

// Client API design note rules 5 and 6, server rule 2: the runtime's routes below {prefix}/threads/{threadId}. Every one
// is authenticated (Client API section 3.1 item 1).

export type RuntimeRoute = Route & {
  readonly access: "authenticated"
  readonly runtime: "variables" | "thread" | "update" | "messages" | "send" | "message" | "file" | "stop"
}
export type StreamRoute = Route & { readonly access: "authenticated"; readonly runtime: "stream" }
export type DeleteRoute = Route & { readonly access: "authenticated"; readonly runtime: "delete" }

const access = "authenticated"

// Runtime section 7.5: the bootstrap's GET and POST of variables/[].
const VARIABLES: readonly RuntimeRoute[] = ["GET", "POST"].map((method) => ({
  method,
  pattern: [
    { kind: "static", text: "variables" },
    { kind: "param", name: "id" },
  ],
  key: `${method} /variables/[]`,
  access,
  runtime: "variables",
}))

// Client API sections 11 to 15: message reads, sends, and deletes, file reads on the raw segments after fs, and stop.
const THREAD_CLIENT: readonly RuntimeRoute[] = [
  { method: "GET", pattern: [{ kind: "static", text: "messages" }], key: "GET /messages", access, runtime: "messages" },
  { method: "POST", pattern: [{ kind: "static", text: "messages" }], key: "POST /messages", access, runtime: "send" },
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
  { method: "POST", pattern: [{ kind: "static", text: "stop" }], key: "POST /stop", access, runtime: "stop" },
]

// Client API section 8: GET {prefix}/threads/{threadId}, the thread itself, with no endpoint path.
const THREAD: RuntimeRoute = { method: "GET", pattern: [], key: "GET", access: "authenticated", runtime: "thread" }
// Client API section 9: PATCH {prefix}/threads/{threadId}.
const UPDATE: RuntimeRoute = { method: "PATCH", pattern: [], key: "PATCH", access: "authenticated", runtime: "update" }
// Client API section 10: DELETE {prefix}/threads/{threadId}.
const DELETE: DeleteRoute = { method: "DELETE", pattern: [], key: "DELETE", access, runtime: "delete" }

// Client API section 16: the stream. A GET, or a request of any method that asks for an upgrade, takes it, so a
// malformed upgrade answers 400 after rule 6's steps and never ws's own 405 (design note rule 29). Another method
// without an upgrade has no route, as on every reserved path.
const STREAM: StreamRoute = {
  method: "GET",
  pattern: [{ kind: "static", text: "stream" }],
  key: "GET /stream",
  access,
  runtime: "stream",
}

// Client API sections 4, 5, 6, and 7: the routes directly below {prefix}, outside any thread. Each is authenticated.
const CLIENT = {
  "POST auth/websocket-ticket": "ticket",
  "GET agents": "agents",
  "POST threads": "create",
  "GET threads": "list",
} as const
export type ClientRoute = (typeof CLIENT)[keyof typeof CLIENT]
export const clientRoute = (method: string, pathname: string, prefix: string): ClientRoute | undefined => {
  if (!pathname.startsWith(`${prefix}/`)) {
    return undefined
  }
  const key = `${method} ${pathname.slice(prefix.length + 1)}`
  return Object.hasOwn(CLIENT, key) ? CLIENT[key as keyof typeof CLIENT] : undefined
}

// M7 rule 17: the shared skill library, GET and POST {prefix}/admin/skills, and PATCH and DELETE {prefix}/admin/skills/{name}.
export type SkillsRoute = { readonly kind: "skills" } | { readonly kind: "skill"; readonly name: string }

const skillsRoute = (method: string, pathname: string, prefix: string): AdminRoute | undefined => {
  const base = `${prefix}/admin/skills`
  if (pathname === base) {
    return method === "GET" || method === "POST" ? { kind: "skills" } : undefined
  }
  if (!pathname.startsWith(`${base}/`)) {
    return undefined
  }
  const name = decoded(pathname.slice(base.length + 1))
  if (name === undefined || name === "") {
    return { kind: "invalid" }
  }
  return method === "PATCH" || method === "DELETE" ? { kind: "skill", name } : undefined
}

// M7 rule 13: the admin cost history, GET {prefix}/admin/threads/{threadId}/model-calls. It lies outside the Client API's
// thread paths, so section 2's reservation and every thread route stay as they are. It answers the decoded thread id.
export type AdminRoute =
  | { readonly kind: "invalid" }
  | { readonly kind: "model_calls"; readonly threadId: string }
  | SkillsRoute

export const adminRoute = (
  method: string,
  pathname: string,
  prefix: string,
  target = pathname,
): AdminRoute | undefined => {
  const skills = skillsRoute(method, pathname, prefix)
  if (skills !== undefined) {
    return skills
  }
  const base = `${prefix}/admin/threads/`
  const raw = rawPath(target)
  const inspect = (path: string) => {
    const [id = "", leaf, ...rest] = path.slice(base.length).split("/")
    if (leaf !== "model-calls" || rest.length !== 0) {
      return undefined
    }
    const threadId = decoded(id)
    if (threadId === undefined || threadId === "" || threadId === "." || threadId === "..") {
      return { kind: "invalid" } as const
    }
    return { kind: "model_calls", threadId } as const
  }
  let matched: AdminRoute | undefined
  if (raw.startsWith(base)) {
    matched = inspect(raw)
  } else if (pathname.startsWith(base)) {
    matched = inspect(pathname)
  }
  if (matched === undefined) {
    return undefined
  }
  if (matched.kind === "invalid" || !pathname.startsWith(base)) {
    return { kind: "invalid" }
  }
  return method === "GET" ? matched : undefined
}

const isStatic = (segment: Segment | undefined, texts: readonly string[]) =>
  segment?.kind === "static" && texts.includes(segment.text)

// Rule 5: one predicate for validation and dispatch, where a request path is a pattern of static segments. A pattern is
// reserved when it is exactly messages, fs, stop, or stream, or lies beneath messages/ or fs/ (Client API section 2
// item 2), or is the bootstrap's method and variables/[]. stop/x and stream/x stay open to packages. A package route
// that only overlaps a reserved one, such as a catch-all or the static leaf variables/x, keeps every other path (server
// rule 2, M4-3b fix round 1, F5).
export const reserved = (method: string, pattern: readonly Segment[]) => {
  const [head, leaf] = pattern
  if (isStatic(head, ["messages", "fs"]) || (pattern.length === 1 && isStatic(head, ["stop", "stream"]))) {
    return true
  }
  const bootstrap = (method === "GET" || method === "POST") && pattern.length === 2 && isStatic(head, ["variables"])
  return bootstrap && leaf?.kind === "param" && leaf.name !== "*"
}

// Rules 5 and 6, server rule 3 (b): the route for a method and an endpoint path, or undefined for no route. A path with
// no endpoint path is the thread's own. A runtime route that matches wins before any package specificity, and any other
// reserved path matches no package route, so a package catch-all keeps only the paths outside the reservation.
export const dispatch = (
  method: string,
  segments: readonly string[] | undefined,
  endpoints: readonly Endpoint[],
  upgrade = false,
) => {
  if (segments === undefined) {
    const route = [THREAD, UPDATE, DELETE].find((candidate) => candidate.method === method)
    return route && { route, params: {} }
  }
  if (segments.length === 1 && segments[0] === "stream" && (method === "GET" || upgrade)) {
    return { route: STREAM, params: {} }
  }
  const runtime = bestRoute<Endpoint | RuntimeRoute>([...VARIABLES, ...THREAD_CLIENT], method, segments)
  if (runtime !== undefined) {
    return runtime
  }
  const path = segments.map((text): Segment => ({ kind: "static", text }))
  return reserved(method, path) ? undefined : bestRoute<Endpoint | RuntimeRoute>(endpoints, method, segments)
}
