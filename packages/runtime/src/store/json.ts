import { Result } from "effect"
import { describeCause } from "#runtime/untrusted.ts"

export type JsonPrimitive = string | number | boolean | null
export type JsonValue = JsonPrimitive | readonly JsonValue[] | JsonObject
// oxlint-disable-next-line spindle/consistent-type-definitions -- Predicate.isObject narrows a JsonValue to JsonObject only through the implicit symbol and number index signatures an interface lacks.
export type JsonObject = { readonly [key: string]: JsonValue }

export const parseJson = (text: string | undefined): JsonValue | undefined => {
  try {
    return text === undefined ? undefined : JSON.parse(text)
  } catch {
    return undefined
  }
}

export interface NotJson {
  readonly path: string
  readonly found: string
}

const maxJsonDepth = 1000

class Found implements NotJson {
  readonly path: string
  readonly found: string
  constructor(path: string, found: string) {
    this.path = path
    this.found = found
  }
}

const read = <A>(path: string, get: () => A): A => {
  try {
    return get()
  } catch (error) {
    throw new Found(path, `a property that threw ${describeCause(error, "a value that has no string form")}`)
  }
}

// Builds the text from the same reads that validate it, so a value that changes between the check and
// the write cannot reach the database. JSON.stringify would drop or rewrite the values rejected here.
// Strict calls reject undefined members, unsafe integers and keys JSON would silently drop.
export const toJson = (
  root: unknown,
  options?: { readonly strict?: boolean; readonly maxBytes?: number },
): string | NotJson => {
  // Bound expansion of shared references during the walk. The final UTF-8 byte count can only be larger.
  const limit = options?.maxBytes ?? Infinity
  let remaining = limit
  const charge = (length: number) => {
    remaining -= length
    if (remaining < 0) {
      throw new Found("$", "an oversized JSON value")
    }
  }
  const token = (text: string) => {
    charge(text.length)
    return text
  }
  const ancestors = new Set<object>()
  const write = (value: unknown, path: string): string => {
    switch (typeof value) {
      case "string": {
        return token(JSON.stringify(value))
      }
      case "boolean": {
        return token(String(value))
      }
      case "number": {
        if (options?.strict && Number.isInteger(value) && !Number.isSafeInteger(value)) {
          throw new Found(path, "an unsafe integer")
        }
        if (Number.isFinite(value)) {
          return token(JSON.stringify(value))
        }
        throw new Found(path, String(value))
      }
      case "bigint": {
        throw new Found(path, "a BigInt")
      }
      case "object": {
        if (value === null) {
          return token("null")
        }
        if (ancestors.has(value)) {
          throw new Found(path, "a circular reference")
        }
        if (ancestors.size === maxJsonDepth) {
          throw new Found(path, `nesting deeper than ${maxJsonDepth} levels`)
        }
        ancestors.add(value)
        const text = Array.isArray(value) ? array(value, path) : object(value, path)
        ancestors.delete(value)
        return text
      }
      default: {
        throw new Found(path, value === undefined ? "undefined" : `a ${typeof value}`)
      }
    }
  }
  const array = (value: readonly unknown[], path: string) => {
    const items: string[] = []
    const length = read(path, () => value.length)
    charge(2 + Math.max(0, length - 1))
    if (options?.strict && read(path, () => Reflect.ownKeys(value).length) !== length + 1) {
      throw new Found(path, "an array with holes or extra properties")
    }
    for (let index = 0; index < length; index++) {
      items.push(
        write(
          read(path, () => value[index]),
          `${path}[${index}]`,
        ),
      )
    }
    return `[${items.join(",")}]`
  }
  const object = (value: object, path: string) => {
    // A plain object has no prototype or one that has none itself, in whichever realm made it.
    // Anything else, such as a Date or a class instance, can serialize to a value that differs from its members.
    const prototype = read(path, () => Object.getPrototypeOf(value))
    if (prototype !== null && read(path, () => Object.getPrototypeOf(prototype)) !== null) {
      throw new Found(path, `a ${read(path, () => prototype.constructor?.name) ?? "non-plain"} object`)
    }
    const entries = read(path, () => Object.entries(value))
    if (options?.strict && read(path, () => Reflect.ownKeys(value).length) !== entries.length) {
      throw new Found(path, "non-JSON properties")
    }
    const ownToJson = entries.find(([key]) => key === "toJSON")
    if (typeof (ownToJson ? ownToJson[1] : read(path, () => (value as { toJSON?: unknown }).toJSON)) === "function") {
      throw new Found(path, "an object with a toJSON method")
    }
    charge(2)
    const members: string[] = []
    for (const [key, member] of entries) {
      if (options?.strict || member !== undefined) {
        const name = JSON.stringify(key)
        charge(name.length + (members.length === 0 ? 1 : 2))
        members.push(`${name}:${write(member, `${path}.${key}`)}`)
      }
    }
    return `{${members.join(",")}}`
  }
  try {
    const text = write(root, "$")
    if (options?.maxBytes !== undefined && new TextEncoder().encode(text).byteLength > limit) {
      return { path: "$", found: "an oversized JSON value" }
    }
    return text
  } catch (error) {
    if (error instanceof Found) {
      return { path: error.path, found: error.found }
    }
    throw error
  }
}

const nonObjectKind = (text: string): string => {
  if (text.startsWith("[")) {
    return "an array"
  }
  if (text === "null") {
    return "null"
  }
  if (text.startsWith('"')) {
    return "a string"
  }
  if (text === "true" || text === "false") {
    return "a boolean"
  }
  return "a number"
}

// The one boundary where a value from user code becomes inert data. toJson reads each property once and describes a
// throw with describeCause, and every later step, a policy check included, reads only the parsed copy.
export const toPlain = (value: unknown): Result.Result<JsonValue, NotJson> => {
  const text = toJson(value)
  return typeof text === "string" ? Result.succeed(JSON.parse(text)) : Result.fail(text)
}

export const toPlainObject = (value: unknown): Result.Result<JsonObject, NotJson> => {
  const text = toJson(value)
  if (typeof text !== "string") {
    return Result.fail(text)
  }
  if (!text.startsWith("{")) {
    return Result.fail({ path: "$", found: nonObjectKind(text) })
  }
  return Result.succeed(JSON.parse(text))
}
