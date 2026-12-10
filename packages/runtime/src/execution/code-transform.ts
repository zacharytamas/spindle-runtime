import type { CodeExecutionError } from "@standardagents/spec"
import { parse } from "acorn"
import { transformSync } from "amaro"
import { Predicate } from "effect"
import { describeCause } from "#runtime/untrusted.ts"

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
const VLQ_SHIFT = 5
const VLQ_CONTINUE = 32
const ACORN_LOCATION = / \(\d+:\d+\)$/u

// One source map v3 segment field list: generated column, source index, source line, source column, and name.
const decodeSegment = (segment: string) => {
  const fields: number[] = []
  let value = 0
  let shift = 0
  for (const char of segment) {
    const digit = BASE64.indexOf(char)
    value += (digit % VLQ_CONTINUE) * 2 ** shift
    if (digit >= VLQ_CONTINUE) {
      shift += VLQ_SHIFT
      continue
    }
    fields.push(value % 2 === 1 ? -Math.floor(value / 2) : Math.floor(value / 2))
    value = 0
    shift = 0
  }
  return fields
}

const BLANK = /\s/u

// The column in the original line that the generated text from a segment to the error reaches. Amaro may rewrite the
// whitespace between tokens, so only non-blank characters are matched, and a mismatch keeps the segment's column.
const walk = (source: string, from: number, between: string) => {
  let at = from
  const skipBlanks = () => {
    while (at < source.length && BLANK.test(source.charAt(at))) {
      at++
    }
  }
  for (const char of between) {
    if (BLANK.test(char)) {
      continue
    }
    skipBlanks()
    if (!source.startsWith(char, at)) {
      return from
    }
    at += char.length
  }
  skipBlanks()
  return at
}

// Rule 10: maps a 1-based line and 0-based column of the erased JavaScript back to the TypeScript the caller wrote.
const original = (erased: { code: string; mappings: string; source: string }, line: number, column: number) => {
  const state = [0, 0, 0, 0]
  let found: { line: number; column: number; generated: number } | undefined
  for (const [index, text] of erased.mappings.split(";").entries()) {
    state[0] = 0
    for (const segment of text.split(",").filter(Boolean)) {
      const fields = decodeSegment(segment)
      for (const [at, delta] of fields.slice(0, 4).entries()) {
        state[at] = (state[at] ?? 0) + delta
      }
      const [generated = 0, , sourceLine = 0, sourceColumn = 0] = state
      if (index === line - 1 && fields.length >= 4 && generated <= column) {
        found = { line: sourceLine + 1, column: sourceColumn, generated }
      }
    }
    if (index === line - 1) {
      break
    }
  }
  if (found === undefined) {
    return undefined
  }
  const between = (erased.code.split("\n")[line - 1] ?? "").slice(found.generated, column)
  const sourceLine = erased.source.split("\n")[found.line - 1] ?? ""
  return { line: found.line, column: walk(sourceLine, found.column, between) }
}

const syntaxError = (message: string, filename: string, at?: { line: number; column: number }): CodeExecutionError => ({
  name: "SyntaxError",
  message,
  filename,
  ...(at && { line: at.line, column: at.column + 1 }),
})

// amaro throws a plain object with the location of a TypeScript syntax error, its column 0-based.
const erase = (source: string, filename: string) => {
  try {
    const { code, map } = transformSync(source, { mode: "transform", sourceMap: true, filename })
    const parsed: unknown = map === undefined ? undefined : JSON.parse(map)
    const mappings = Predicate.isObject(parsed) ? Reflect.get(parsed, "mappings") : undefined
    return { code, source, mappings: typeof mappings === "string" ? mappings : "" }
  } catch (error) {
    const read = (key: string): unknown => (Predicate.isObject(error) ? Reflect.get(error, key) : undefined)
    const line = read("startLine")
    const column = read("startColumn")
    const message = read("message")
    return syntaxError(
      typeof message === "string" ? message : "Invalid TypeScript syntax",
      filename,
      typeof line === "number" && typeof column === "number" ? { line, column } : undefined,
    )
  }
}

// Rules 10 and 11: erases TypeScript and parses the result as one ES module, so a syntax error settles as a link error
// at the line and column of the source the caller passed.
export const prepareSource = (
  source: string,
  language: "typescript" | "javascript",
  filename: string,
): { readonly code: string } | CodeExecutionError => {
  const erased = language === "typescript" ? erase(source, filename) : { code: source }
  if (!("code" in erased)) {
    return erased
  }
  try {
    parse(erased.code, { ecmaVersion: "latest", sourceType: "module", locations: true })
    return { code: erased.code }
  } catch (error) {
    const loc: unknown = Predicate.isObject(error) ? Reflect.get(error, "loc") : undefined
    const line = Predicate.isObject(loc) ? Reflect.get(loc, "line") : undefined
    const column = Predicate.isObject(loc) ? Reflect.get(loc, "column") : undefined
    const at = typeof line === "number" && typeof column === "number" ? { line, column } : undefined
    const message = describeCause(error, "Invalid JavaScript syntax").replace(ACORN_LOCATION, "")
    const mapped = at && "source" in erased ? (original(erased, at.line, at.column) ?? at) : at
    return syntaxError(message, filename, mapped)
  }
}
