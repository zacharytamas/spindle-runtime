import { everyIndex, someIndex } from "#runtime/untrusted.ts"

// Server design note rule 4 and Endpoints section 2: one grammar for endpoint routes and incoming thread paths.

export type Segment =
  | { readonly kind: "static"; readonly text: string }
  | { readonly kind: "param"; readonly name: string }
// A catch-all is a param named "*", and only the last segment may be one.

export interface Route {
  readonly method: string
  readonly pattern: readonly Segment[]
  // The method and the pattern with every [name] written [] and the catch-all [*], such as "GET /pick/[]".
  readonly key: string
}

const METHODS = new Set(["get", "post", "put", "patch", "delete"])

const segmentOf = (text: string): Segment => {
  const param = /^\[(?<name>[^[\]/]+)\]$/u.exec(text)?.groups?.name
  return param === undefined ? { kind: "static", text } : { kind: "param", name: param }
}

const keyText = (segment: Segment) => {
  if (segment.kind === "static") {
    return segment.text
  }
  return segment.name === "*" ? "[*]" : "[]"
}

// An endpoint's file path below agents/api without its extension, or a packed key such as "status.get". The method is
// the last dot-separated part of the file name when it names one in any case, and GET otherwise (rule 17). index maps to
// its directory. Undefined when a catch-all is not the last segment or a segment is empty.
export const routeOf = (spec: string): Route | undefined => {
  const parts = spec.split("/")
  const file = parts.pop() ?? ""
  const dot = file.lastIndexOf(".")
  const suffix = dot === -1 ? "" : file.slice(dot + 1).toLowerCase()
  const method = METHODS.has(suffix) ? suffix.toUpperCase() : "GET"
  const name = METHODS.has(suffix) ? file.slice(0, dot) : file
  const texts = name === "index" ? parts : [...parts, name]
  if (someIndex(texts, (text) => text === "")) {
    return undefined
  }
  const pattern = texts.map(segmentOf)
  const catchAll = pattern.findIndex((segment) => segment.kind === "param" && segment.name === "*")
  if (catchAll !== -1 && catchAll !== pattern.length - 1) {
    return undefined
  }
  return { method, pattern, key: `${method} /${pattern.map(keyText).join("/")}` }
}

export type ThreadPath =
  | { readonly kind: "outside" }
  | { readonly kind: "invalid" }
  | { readonly kind: "thread"; readonly threadId: string; readonly segments: readonly string[] | undefined }

const decodedOnce = (segment: string) => {
  try {
    return decodeURIComponent(segment)
  } catch {
    return undefined
  }
}

// Each segment is decoded once. One that does not decode, or that decodes to a separator, is refused.
export const decoded = (segment: string, separator = /[/\\]/u) => {
  const text = decodedOnce(segment)
  return text === undefined || separator.test(text) ? undefined : text
}

// The undecoded path of a raw request target, origin-form or absolute-form, without its query or fragment.
export const rawPath = (target: string) =>
  target.replace(/^[a-z][a-z\d+.-]*:\/\/[^/?#]*/iu, "").split(/[?#]/u, 1)[0] ?? ""

// The undecoded segments of a raw request target after {prefix}/threads/{id}/, or undefined when its path does not
// start with {prefix}/threads/.
const rawRest = (target: string, prefix: string) => {
  const path = rawPath(target)
  const base = `${prefix}/threads/`
  return path.startsWith(base) ? path.slice(base.length).split("/").slice(1) : undefined
}

const CLIENT_HEADS = new Set(["messages", "fs"])

// Client API design note rule 20 and M5-5 fix round 1, F1, F2, and F4: below messages and fs the raw target decides,
// because the WHATWG parse resolves . and .. and reads \ as /. A message id keeps any character, so it may hold / or \
// or be . or .., and one trailing empty segment is dropped. A file path keeps \ and refuses an empty, . or .. segment,
// except that fs and fs/ name the root directory.
const clientPath = (threadId: string, raw: readonly string[] | undefined): ThreadPath => {
  const [head = "", ...tail] = raw ?? []
  const name = decoded(head)
  if (name === undefined || !CLIENT_HEADS.has(name)) {
    return { kind: "invalid" }
  }
  const file = name === "fs"
  if (file ? tail.length === 1 && tail[0] === "" : tail.at(-1) === "") {
    tail.pop()
  }
  const segments = tail.map((segment) => (file ? decoded(segment, /\//u) : decodedOnce(segment)))
  const good = (segment: string | undefined): segment is string =>
    segment !== undefined && segment !== "" && !(file && /^\.\.?$/u.test(segment))
  if (!everyIndex(segments, good)) {
    return { kind: "invalid" }
  }
  return { kind: "thread", threadId, segments: [name, ...segments] }
}

const rawFor = (method: string, head: string | undefined) =>
  head === "fs" || (method === "DELETE" && head === "messages")

// Rule 4: the pathname of the WHATWG parse, below {prefix}/threads/. The first segment is the thread id. Nothing after
// it is M5's thread read (segments undefined), and "{id}/" is the endpoint path "/". An empty segment is refused, except
// one trailing empty segment, which is dropped. A raw fs path (even one that normalizes to the bare thread URL) and a
// DELETE messages path use clientPath before normalization.
export const threadPath = (pathname: string, prefix: string, target = pathname, method = ""): ThreadPath => {
  const base = `${prefix}/threads/`
  if (!pathname.startsWith(base)) {
    return { kind: "outside" }
  }
  const [id = "", ...rest] = pathname.slice(base.length).split("/")
  const threadId = decoded(id)
  if (threadId === undefined || threadId === "") {
    return { kind: "invalid" }
  }
  const raw = rawRest(target, prefix)
  const rawHead = decodedOnce(raw?.[0] ?? "") ?? ""
  if (rawFor(method, rest[0]) || rawFor(method, rawHead)) {
    return clientPath(threadId, raw)
  }
  if (rest.length === 0) {
    return { kind: "thread", threadId, segments: undefined }
  }
  if (rest.at(-1) === "") {
    rest.pop()
  }
  const segments = rest.map((segment) => (segment === "" ? undefined : decoded(segment)))
  if (!everyIndex(segments, (segment) => segment !== undefined)) {
    return { kind: "invalid" }
  }
  return { kind: "thread", threadId, segments }
}

// Rank of each pattern segment for precedence: a static segment beats [], which beats [*] (Endpoints section 2).
const rank = (segment: Segment) => {
  if (segment.kind === "static") {
    return 0
  }
  return segment.name === "*" ? 2 : 1
}

const capture = (pattern: readonly Segment[], segments: readonly string[]) => {
  const params: Record<string, string> = {}
  for (const [index, segment] of pattern.entries()) {
    if (segment.kind === "param" && segment.name === "*") {
      params["*"] = segments.slice(index).join("/")
      return params
    }
    const value = segments[index]
    if (value === undefined || (segment.kind === "static" && segment.text !== value)) {
      return undefined
    }
    if (segment.kind === "param") {
      params[segment.name] = value
    }
  }
  return pattern.length === segments.length ? params : undefined
}

// Compares segment ranks left to right, and a pattern that ended first wins. Keys are unique, so one route is best.
const better = (a: readonly Segment[], b: readonly Segment[]) => {
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const left = a[index] === undefined ? -1 : rank(a[index] as Segment)
    const right = b[index] === undefined ? -1 : rank(b[index] as Segment)
    if (left !== right) {
      return left < right
    }
  }
  return false
}

export const bestRoute = <R extends Route>(routes: readonly R[], method: string, segments: readonly string[]) => {
  let best: { route: R; params: Record<string, string> } | undefined
  for (const route of routes) {
    if (route.method !== method) {
      continue
    }
    const params = capture(route.pattern, segments)
    if (params !== undefined && (best === undefined || better(route.pattern, best.route.pattern))) {
      best = { route, params }
    }
  }
  return best
}
