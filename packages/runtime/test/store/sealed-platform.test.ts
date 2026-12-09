import { describe, expect, it } from "vitest"
import * as platform from "#platform"
import {
  bytesOf,
  randomKey,
  referenceKeyId,
  referenceOpen,
  referenceOpenClassified,
  referenceSeal,
} from "#runtime/test/store/sealed-fixtures.ts"

describe("platform AES-256-GCM", () => {
  it("synchronously seals and opens the specified wire format and derives the HMAC key id", async () => {
    const key = randomKey()
    const id = 'thread"雪'
    const name = "name\u0000/"
    const plaintext = "\uFEFFthis is a fixture\u0000"
    expect(platform.seal, "platform seal").toBeTypeOf("function")
    const sealed = platform.seal(bytesOf(key), id, name, plaintext)
    expect(sealed).toBeTypeOf("string")
    await expect(referenceOpen(key, id, name, sealed)).resolves.toBe(plaintext)
    const independent = await referenceSeal(key, id, name, plaintext)
    expect(platform.open(bytesOf(key), id, name, independent)).toBe(plaintext)
    expect(platform.keyId(bytesOf(key))).toBe(await referenceKeyId(key))
  })

  // M4-3b fix round 1, F4: a tree's classifications and a thread_env row share a key and a root id. Their associated
  // data names different purposes, so an envelope of one never authenticates as the other, for any row name.
  it("separates a tree's classifications from every thread_env row by purpose", async () => {
    const key = randomKey()
    const root = 'thread"雪'
    const plaintext = JSON.stringify(["a classified value"])
    const classified = platform.sealClassifications(bytesOf(key), root, plaintext)
    await expect(referenceOpenClassified(key, root, classified)).resolves.toBe(plaintext)
    expect(platform.openClassifications(bytesOf(key), root, classified)).toBe(plaintext)
    for (const name of ["\u0000classified", "classified", "spindle/classified/v1", ""]) {
      expect(() => platform.open(bytesOf(key), root, name, classified), name).toThrow(Error)
      const row = platform.seal(bytesOf(key), root, name, plaintext)
      expect(() => platform.openClassifications(bytesOf(key), root, row), name).toThrow(Error)
    }
    expect(() => platform.openClassifications(bytesOf(key), "another root", classified)).toThrow(Error)
  })
})
