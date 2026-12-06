import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto"

// Design note rules 31 to 33: AES-256-GCM with a fresh 96-bit nonce and a 16-byte tag, bound to its row by the
// associated data. Synchronous, because a transaction that classifies rows may not yield. Node and Bun both provide it.
const NONCE = 12
const TAG = 16
const aad = (threadId: string, name: string) => Buffer.from(JSON.stringify(["spindle/env/v1", threadId, name]), "utf8")
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

export const seal = (key: Uint8Array, threadId: string, name: string, plaintext: string): string => {
  const nonce = randomBytes(NONCE)
  const cipher = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG })
  cipher.setAAD(aad(threadId, name))
  const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()])
  return `v1.${Buffer.concat([nonce, body, cipher.getAuthTag()]).toString("base64")}`
}

// Throws on anything that is not a canonical v1 envelope that authenticates in this row. The caller types the error.
export const open = (key: Uint8Array, threadId: string, name: string, envelope: string): string => {
  const text = envelope.startsWith("v1.") ? envelope.slice(3) : undefined
  const bytes = text === undefined ? undefined : Buffer.from(text, "base64")
  if (bytes === undefined || bytes.toString("base64") !== text || bytes.length < NONCE + TAG)
    throw new Error("not a v1 envelope")
  const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, NONCE), { authTagLength: TAG })
  decipher.setAAD(aad(threadId, name))
  decipher.setAuthTag(bytes.subarray(bytes.length - TAG))
  return utf8.decode(Buffer.concat([decipher.update(bytes.subarray(NONCE, bytes.length - TAG)), decipher.final()]))
}

export const keyId = (key: Uint8Array): string =>
  createHmac("sha256", key).update("spindle/key-id/v1", "utf8").digest().subarray(0, 16).toString("hex")
