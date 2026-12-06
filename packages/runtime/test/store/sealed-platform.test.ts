import { describe, expect, it } from "vitest"
import * as platform from "#platform"
import {
  bytesOf,
  randomKey,
  referenceKeyId,
  referenceOpen,
  referenceSeal,
} from "#runtime/test/store/sealed-fixtures.ts"

describe("platform AES-256-GCM", () => {
  it("synchronously seals and opens the specified wire format and derives the HMAC key id", async () => {
    const key = randomKey()
    const id = 'thread"雪',
      name = "name\u0000/",
      plaintext = "\uFEFFthis is a fixture\u0000"
    expect(typeof platform.seal, "platform seal").toBe("function")
    const sealed = platform.seal(bytesOf(key), id, name, plaintext)
    expect(typeof sealed).toBe("string")
    expect(await referenceOpen(key, id, name, sealed)).toBe(plaintext)
    const independent = await referenceSeal(key, id, name, plaintext)
    expect(platform.open(bytesOf(key), id, name, independent)).toBe(plaintext)
    expect(platform.keyId(bytesOf(key))).toBe(await referenceKeyId(key))
  })
})
