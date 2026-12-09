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

// Rule 10: maps a 1-based line and 0-based column of the erased JavaScript back to the TypeScript the caller wrote.
const original = (mappings: string, line: number, column: number) => {
  const state = [0, 0, 0, 0]
  let found: { line: number; column: number } | undefined
  const lines = mappings.split(";")
  for (const [index, text] of lines.entries()) {
    state[0] = 0
    for (const segment of text.split(",").filter(Boolean)) {
      const fields = decodeSegment(segment)
      for (const [at, delta] of fields.slice(0, 4).entries()) {
        state[at] = (state[at] ?? 0) + delta
      }
      const [generated = 0, , sourceLine = 0, sourceColumn = 0] = state
      if (index === line - 1 && fields.length >= 4 && generated <= column) {
        found = { line: sourceLine + 1, column: sourceColumn + column - generated }
      }
    }
    if (index === line - 1) {
      return found
    }
  }
  return undefined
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
    return { code, mappings: typeof mappings === "string" ? mappings : "" }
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
  const erased = language === "typescript" ? erase(source, filename) : { code: source, mappings: undefined }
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
    const mapped = at && erased.mappings !== undefined ? original(erased.mappings, at.line, at.column) : at
    return syntaxError(message, filename, mapped)
  }
}
