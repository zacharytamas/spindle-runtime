import { describe, expect, it } from "@effect/vitest"
import { Result } from "effect"
import { toJson, toPlainObject } from "#runtime/store/json.ts"
import type { JsonObject } from "#runtime/store/json.ts"

describe("toPlainObject", () => {
  it("copies a plain JSON object into inert data and omits undefined members", () => {
    const nested = { count: 1 }
    const input = { customer: "alice", nested, skipped: undefined, tags: ["a", null, true] }
    const parsed = toPlainObject(input)
    expect.assert(Result.isSuccess(parsed))
    const value: JsonObject = parsed.success
    expect(value).toStrictEqual({ customer: "alice", nested: { count: 1 }, tags: ["a", null, true] })
    nested.count = 99
    expect(value.nested).toStrictEqual({ count: 1 })
  })

  it("rejects non-object JSON values", () => {
    expect(toPlainObject(["not-an-object"])).toStrictEqual(Result.fail({ path: "$", found: "an array" }))
    expect(toPlainObject(null)).toStrictEqual(Result.fail({ path: "$", found: "null" }))
    expect(toPlainObject("text")).toStrictEqual(Result.fail({ path: "$", found: "a string" }))
    expect(toPlainObject(true)).toStrictEqual(Result.fail({ path: "$", found: "a boolean" }))
    expect(toPlainObject(42)).toStrictEqual(Result.fail({ path: "$", found: "a number" }))
  })

  it("rejects non-JSON values and non-plain objects", () => {
    expect(toPlainObject({ when: new Map() })).toStrictEqual(Result.fail({ path: "$.when", found: "a Map object" }))
    expect(toPlainObject({ score: Number.NaN })).toStrictEqual(Result.fail({ path: "$.score", found: "NaN" }))
  })
})

describe("bounded JSON encoding", () => {
  it("counts UTF-8 bytes, escapes, punctuation and repeated references at the exact limit", () => {
    const item = { value: "é\n", flags: [true, null, 0.5] }
    const payload = { items: [item, item], empty: {} }
    const text = JSON.stringify(payload)
    const maxBytes = new TextEncoder().encode(text).byteLength
    expect(toJson(payload, { strict: true, maxBytes })).toBe(text)
    expect(toJson(payload, { strict: true, maxBytes: maxBytes - 1 })).toMatchObject({ path: "$" })
    expect(toJson(payload, { strict: true, maxBytes: 12 })).toMatchObject({ path: "$" })
  })
})
