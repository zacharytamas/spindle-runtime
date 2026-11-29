import { type Brand, Result } from "effect"

// Path rules of docs/design/thread-files.md section 3. Pure functions only: core code may not import node:path.

export type FilePath = Brand.Branded<string, "FilePath">

export const limits = { segmentBytes: 255, pathBytes: 4096 } as const
export const root = "/" as FilePath

const utf8 = new TextEncoder()
export const byteLength = (text: string) => utf8.encode(text).length

// With the u flag a surrogate range matches only a surrogate that is not half of a pair.
const loneSurrogate = /[\uD800-\uDFFF]/u

export const segmentProblem = (segment: string): string | undefined => {
  if (segment === "") return "has an empty segment"
  if (segment === "." || segment === "..") return `has the segment "${segment}", which Spindle refuses`
  if (segment.includes("\0")) return "holds NUL (U+0000)"
  if (loneSurrogate.test(segment)) return "holds a lone UTF-16 surrogate, so it is not well-formed Unicode"
  if (byteLength(segment) > limits.segmentBytes) return `has a segment longer than ${limits.segmentBytes} UTF-8 bytes`
}

export const pathProblem = (path: string): string | undefined =>
  byteLength(path) > limits.pathBytes ? `is longer than ${limits.pathBytes} UTF-8 bytes` : undefined

// `a/b` and `/a/b/` both mean `/a/b`. A refusal names the rule the path breaks.
export const toFilePath = (input: string): Result.Result<FilePath, string> => {
  if (input === "/") return Result.succeed(root)
  const body = input.slice(input.startsWith("/") ? 1 : 0, input.endsWith("/") ? -1 : undefined)
  const problem =
    body
      .split("/")
      .map(segmentProblem)
      .find((found) => found !== undefined) ?? pathProblem(`/${body}`)
  return problem === undefined
    ? Result.succeed(`/${body}` as FilePath)
    : Result.fail(`File path ${JSON.stringify(input)} ${problem}`)
}

export const parseFilePath = (input: string): FilePath =>
  Result.getOrThrowWith(toFilePath(input), (problem) => new Error(problem))

export const name = (path: FilePath) => path.slice(path.lastIndexOf("/") + 1)

export const parent = (path: FilePath) =>
  path.lastIndexOf("/") <= 0 ? root : (path.slice(0, path.lastIndexOf("/")) as FilePath)

export const child = (directory: FilePath, segment: string) =>
  (directory === root ? `/${segment}` : `${directory}/${segment}`) as FilePath

// The directories between the root and the path, outermost first.
export const ancestors = (path: FilePath): Array<FilePath> => {
  const found: Array<FilePath> = []
  for (let at = parent(path); at !== root; at = parent(at)) found.unshift(at)
  return found
}

export const isWithin = (path: string, directory: FilePath) =>
  directory === root ? path !== root : path === directory || path.startsWith(`${directory}/`)

// A token is `**/`, `**`, one of `*?{},`, a bracket expression, an escaped character, or any other character.
const globToken = /\*\*\/|\*\*|[*?{},]|\[[!^]?\]?[^\]]*\]|\\[\s\S]|[\s\S]/gu
const syntax = /[\\^$.*+?()[\]{}|/]/gu

// Rule 15: `*` and `?` stay in one segment and match a leading dot, `**` spans segments, and `[...]` and `{a,b}` work
// as in a shell. A leading `/` is optional. A bracket expression never matches the separator.
export const globMatcher = (pattern: string): RegExp => {
  let depth = 0
  const piece = (token: string): string => {
    if (token === "**/") return "(?:.*/)?"
    if (token === "**") return ".*"
    if (token === "*") return "[^/]*"
    if (token === "?") return "[^/]"
    if (token === "{") {
      depth++
      return "(?:"
    }
    if (token === "}" && depth > 0) {
      depth--
      return ")"
    }
    if (token === "," && depth > 0) return "|"
    if (token.length > 2 && token.startsWith("[")) {
      const negated = token[1] === "!" || token[1] === "^"
      const members = token.slice(negated ? 2 : 1, -1).replace(/[\\\]^[]/g, "\\$&")
      return `(?!/)[${negated ? "^" : ""}${members}]`
    }
    return (token.length === 2 && token.startsWith("\\") ? token.slice(1) : token).replace(syntax, "\\$&")
  }
  const body = (pattern.startsWith("/") ? pattern.slice(1) : pattern).replace(globToken, piece)
  if (depth > 0) throw new Error(`The glob ${JSON.stringify(pattern)} has a "{" without a closing "}"`)
  return new RegExp(`^/${body}$`, "u")
}
