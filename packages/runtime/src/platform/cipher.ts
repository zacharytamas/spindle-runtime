import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto"

// Design note rules 31 to 33: AES-256-GCM with a fresh 96-bit nonce and a 16-byte tag, bound to its row by the
// associated data. Synchronous, because a transaction that classifies rows may not yield. Node and Bun both provide it.
// M4-3b fix round 1, F4: the associated data begins with the envelope's purpose and version, so an envelope sealed for
// one purpose never opens for another, whatever text the rest of the tuple holds.
const NONCE = 12
const TAG = 16
const aad = (purpose: ReadonlyArray<string>) => Buffer.from(JSON.stringify(purpose), "utf8")
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

export const sealFor = (key: Uint8Array, purpose: ReadonlyArray<string>, plaintext: string): string => {
  const nonce = randomBytes(NONCE)
  const cipher = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG })
  cipher.setAAD(aad(purpose))
  const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()])
  return `v1.${Buffer.concat([nonce, body, cipher.getAuthTag()]).toString("base64")}`
}

// Throws on anything that is not a canonical v1 envelope that authenticates for this purpose. The caller types the error.
export const openFor = (key: Uint8Array, purpose: ReadonlyArray<string>, envelope: string): string => {
  const text = envelope.startsWith("v1.") ? envelope.slice(3) : undefined
  const bytes = text === undefined ? undefined : Buffer.from(text, "base64")
  if (bytes === undefined || bytes.toString("base64") !== text || bytes.length < NONCE + TAG)
    throw new Error("not a v1 envelope")
  const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, NONCE), { authTagLength: TAG })
  decipher.setAAD(aad(purpose))
  decipher.setAuthTag(bytes.subarray(bytes.length - TAG))
  return utf8.decode(Buffer.concat([decipher.update(bytes.subarray(NONCE, bytes.length - TAG)), decipher.final()]))
}

// A thread_env row's value, bound to its thread and name.
export const seal = (key: Uint8Array, threadId: string, name: string, plaintext: string): string =>
  sealFor(key, ["spindle/env/v1", threadId, name], plaintext)
export const open = (key: Uint8Array, threadId: string, name: string, envelope: string): string =>
  openFor(key, ["spindle/env/v1", threadId, name], envelope)

// Follow-up items 10 and 16: a tree's classifications, bound to its root.
export const sealClassifications = (key: Uint8Array, rootId: string, plaintext: string): string =>
  sealFor(key, ["spindle/classified/v1", rootId], plaintext)
export const openClassifications = (key: Uint8Array, rootId: string, envelope: string): string =>
  openFor(key, ["spindle/classified/v1", rootId], envelope)

export const keyId = (key: Uint8Array): string =>
  createHmac("sha256", key).update("spindle/key-id/v1", "utf8").digest().subarray(0, 16).toString("hex")

// Server rule 8: an API key's digest, the lowercase hexadecimal SHA-256 of its UTF-8 text. Synchronous, so resolving the
// caller adds no event-loop task before the package runs. M4-3b fix round 3, F7: Bun 1.4.5 drops a pipelined
// connection whose first request is still pending across such a task.
export const sha256Hex = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex")
