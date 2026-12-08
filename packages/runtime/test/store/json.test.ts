import { describe, expect, it } from "@effect/vitest"
import { Result } from "effect"
import { toPlainObject } from "#runtime/store/json.ts"
import type { JsonObject } from "#runtime/store/json.ts"

describe("toPlainObject", () => {
  it("copies a plain JSON object into inert data and omits undefined members", () => {
    const nested = { count: 1 }
    const input = { customer: "alice", nested, skipped: undefined, tags: ["a", null, true] }
    const parsed = toPlainObject(input)
    expect(Result.isSuccess(parsed)).toBe(true)
    if (Result.isSuccess(parsed)) {
      const value: JsonObject = parsed.success
      expect(value).toStrictEqual({ customer: "alice", nested: { count: 1 }, tags: ["a", null, true] })
      nested.count = 99
      expect(value.nested).toStrictEqual({ count: 1 })
    }
  })

  it("rejects non-object JSON values", () => {
    expect(toPlainObject(["not-an-object"])).toStrictEqual(Result.fail({ path: "$", found: "an array" }))
    expect(toPlainObject(null)).toStrictEqual(Result.fail({ path: "$", found: "null" }))
    expect(toPlainObject("text")).toStrictEqual(Result.fail({ path: "$", found: "a string" }))
    expect(toPlainObject(true)).toStrictEqual(Result.fail({ path: "$", found: "a boolean" }))
    expect(toPlainObject(42)).toStrictEqual(Result.fail({ path: "$", found: "a number" }))
  })

  it("rejects non-JSON values and non-plain objects", () => {
    const mapFailure = toPlainObject({ when: new Map() })
    expect(Result.isFailure(mapFailure)).toBe(true)
    if (Result.isFailure(mapFailure)) {
      expect(mapFailure.failure).toStrictEqual({ path: "$.when", found: "a Map object" })
    }

    const nanFailure = toPlainObject({ score: Number.NaN })
    expect(Result.isFailure(nanFailure)).toBe(true)
    if (Result.isFailure(nanFailure)) {
      expect(nanFailure.failure).toStrictEqual({ path: "$.score", found: "NaN" })
    }
  })
})
