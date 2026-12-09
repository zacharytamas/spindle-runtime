import { describe, expect, it } from "@effect/vitest"
import { microseconds, milliseconds, wholeSeconds } from "#runtime/server/time.ts"

describe("edge time converters", () => {
  it("floors stored microseconds to whole seconds, keeps microseconds, and floors to milliseconds", () => {
    const stored = 1_726_123_456_987_654
    expect(wholeSeconds(stored)).toBe(1_726_123_456)
    expect(microseconds(stored)).toBe(stored)
    expect(milliseconds(stored)).toBe(1_726_123_456_987)
    expect([wholeSeconds(999_999), milliseconds(999), wholeSeconds(0)]).toEqual([0, 0, 0])
  })
})
