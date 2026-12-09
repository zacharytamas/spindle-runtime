import { Result } from "effect"
import type { Brand } from "effect"

// Path rules of docs/design/thread-files.md section 3. Pure functions only: core code may not import node:path.

export type FilePath = Brand.Branded<string, "FilePath">

export const limits = { segmentBytes: 255, pathBytes: 4096 } as const
export const root = "/" as FilePath

const utf8 = new TextEncoder()
export const byteLength = (text: string) => utf8.encode(text).length

// With the u flag a surrogate range matches only a surrogate that is not half of a pair.
const loneSurrogate = /[\uD800-\uDFFF]/u

export const segmentProblem = (segment: string): string | undefined => {
  if (segment === "") {
    return "has an empty segment"
  }
  if (segment === "." || segment === "..") {
    return `has the segment "${segment}", which Spindle refuses`
  }
  if (segment.includes("\0")) {
    return "holds NUL (U+0000)"
  }
  if (loneSurrogate.test(segment)) {
    return "holds a lone UTF-16 surrogate, so it is not well-formed Unicode"
  }
  if (byteLength(segment) > limits.segmentBytes) {
    return `has a segment longer than ${limits.segmentBytes} UTF-8 bytes`
  }
}

// `a/b` and `/a/b/` both mean `/a/b`. A refusal names the rule the path breaks.
export const toFilePath = (input: string): Result.Result<FilePath, string> => {
  if (input === "/") {
    return Result.succeed(root)
  }
  const path = `/${input.slice(input.startsWith("/") ? 1 : 0, input.endsWith("/") ? -1 : undefined)}`
  const problem =
    path
      .slice(1)
      .split("/")
      .map(segmentProblem)
      .find((found) => found !== undefined) ??
    (byteLength(path) > limits.pathBytes ? `is longer than ${limits.pathBytes} UTF-8 bytes` : undefined)
  return problem === undefined
    ? Result.succeed(path as FilePath)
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
export const ancestors = (path: FilePath): FilePath[] => {
  const found: FilePath[] = []
  for (let at = parent(path); at !== root; at = parent(at)) {
    found.unshift(at)
  }
  return found
}

export const isWithin = (path: string, directory: FilePath) =>
  directory === root ? path !== root : path === directory || path.startsWith(`${directory}/`)

// The POSIX character classes in the POSIX locale, written as members of a regular expression class.
const posixClasses = {
  alpha: "A-Za-z",
  digit: "0-9",
  alnum: "0-9A-Za-z",
  upper: "A-Z",
  lower: "a-z",
  space: " \\t\\n\\v\\f\\r",
  punct: "!-\\/:-@\\[-`{-~",
  xdigit: "0-9A-Fa-f",
}
const classNames = Object.keys(posixClasses).join("|")
// A token is `**/`, `**`, one of `*?{},`, a bracket expression, an escaped code point, or any other code point. Inside a
// bracket expression a backslash escapes the next code point too, so `\]` does not close it. A `]` right after `[`,
// `[!`, or `[^` is a member, and the lookaheads stop a backtrack that would make it the close, so `[!]` is literal.
const bracket = String.raw`\[(?:[!^]|(?![!^]))(?:\]|(?!\]))(?:\[:(?:${classNames}):\]|\\[\s\S]|[^\]\\])*\]`
const globToken = new RegExp(String.raw`\*\*\/|\*\*|[*?{},]|${bracket}|\\[\s\S]|[\s\S]`, "gu")
const bracketMember = new RegExp(String.raw`\[:(${classNames}):\]|\\([\s\S])|[\]^[]`, "gu")
const classSyntax = /[-\\\]^[]/u
const syntax = /[\\^$.*+?()[\]{}|/]/gu

const piece = (token: string): string => {
  if (token === "**/") {
    return "(?:[\\s\\S]*/)?"
  }
  if (token === "**") {
    return "[\\s\\S]*"
  }
  if (token === "*") {
    return "[^/]*"
  }
  if (token === "?") {
    return "[^/]"
  }
  if (token.length > 2 && token.startsWith("[")) {
    const negated = token[1] === "!" || token[1] === "^"
    const members = token
      .slice(negated ? 2 : 1, -1)
      .replaceAll(
        bracketMember,
        (found, className: keyof typeof posixClasses | undefined, escaped: string | undefined) =>
          className === undefined ? (escaped ?? found).replace(classSyntax, "\\$&") : posixClasses[className],
      )
    return `(?!/)[${negated ? "^" : ""}${members}]`
  }
  return (token.length > 1 && token.startsWith("\\") ? token.slice(1) : token).replaceAll(syntax, "\\$&")
}

// As in a shell, a brace pair alternates only when it closes and holds a comma at its own level. Every other brace and
// comma is literal. Returns the expression for each token index that an alternation turns into syntax.
const alternations = (tokens: readonly string[]) => {
  const found = new Map<number, string>()
  const open: { at: number; commas: number[] }[] = []
  for (const [at, token] of tokens.entries()) {
    if (token === "{") {
      open.push({ at, commas: [] })
    }
    if (token === ",") {
      open.at(-1)?.commas.push(at)
    }
    const group = token === "}" ? open.pop() : undefined
    if (group === undefined || group.commas.length === 0) {
      continue
    }
    found.set(group.at, "(?:").set(at, ")")
    for (const comma of group.commas) {
      found.set(comma, "|")
    }
  }
  return found
}

// Rule 15: `*` and `?` stay in one segment and match a leading dot, `**` spans segments, and `[...]` and `{a,b}` work
// as in a shell. A leading `/` is optional. A bracket expression never matches the separator.
export const globMatcher = (pattern: string): RegExp => {
  const tokens = (pattern.startsWith("/") ? pattern.slice(1) : pattern).match(globToken) ?? []
  const syntaxAt = alternations(tokens)
  return new RegExp(`^/${tokens.map((token, at) => syntaxAt.get(at) ?? piece(token)).join("")}$`, "u")
}
