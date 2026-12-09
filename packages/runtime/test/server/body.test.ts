import { describe, expect, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { jsonBody, queryCount } from "#runtime/server/body.ts"

const decode = jsonBody(Schema.Struct({ tags: Schema.Array(Schema.String) }))
const bytes = (text: string) => new TextEncoder().encode(text)

describe("request body decoder", () => {
  it.effect("decodes UTF-8 JSON by its schema and ignores unknown members", () =>
    Effect.gen(function* () {
      expect(yield* decode(bytes('{"tags":["a","é"],"future":{"x":1}}'))).toEqual({ tags: ["a", "é"] })
    }),
  )

  it.effect("refuses malformed UTF-8, invalid JSON, and a schema mismatch with InvalidBody", () =>
    Effect.gen(function* () {
      const malformed = new Uint8Array([...bytes('{"tags":["'), 0xff, ...bytes('"]}')])
      for (const wire of [malformed, bytes('{"tags":'), bytes('{"tags":[1]}'), bytes("[]"), bytes("")]) {
        expect((yield* Effect.flip(decode(wire)))._tag).toBe("InvalidBody")
      }
    }),
  )
})

describe("query count parser", () => {
  it.effect("accepts only decimal safe integers", () =>
    Effect.gen(function* () {
      for (const [text, count] of [
        ["0", 0],
        ["42", 42],
        ["007", 7],
        ["9007199254740991", Number.MAX_SAFE_INTEGER],
      ] as const) {
        expect(yield* queryCount(text)).toBe(count)
      }
      for (const text of ["", "-1", "+1", "1.5", "1e3", "0x10", " 1", "1 ", "9007199254740992", "Infinity"]) {
        expect((yield* Effect.flip(queryCount(text)))._tag, text).toBe("InvalidBody")
      }
    }),
  )
})
