import { Effect, Result } from "effect"
import { Base64 } from "effect/encoding"
import { SqlClient } from "effect/sql/SqlClient"
import { expect } from "vitest"
import { SqliteLive } from "#platform"
import { openDatabase } from "#runtime/cli/shared.ts"
import type { Configuration } from "#runtime/execution/config-snapshot.ts"
import { external } from "#runtime/store/model.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"

export const direct = "SPINDLE_ENCRYPTION_KEY"
export const fromFile = "SPINDLE_ENCRYPTION_KEY_FILE"
export const base64 = (bytes: Uint8Array) => Base64.encode(bytes)
export const bytesOf = (text: string) => Result.getOrThrow(Base64.decode(text))
export const randomKey = (length = 32) => base64(crypto.getRandomValues(new Uint8Array(length)))
export const settings = (raw?: string, file?: string): Configuration["settings"] =>
  new Map([
    [direct, Result.succeed(raw)],
    [fromFile, Result.succeed(file)],
  ])
export const opened = (filename: string, key: string) => openDatabase(filename, settings(key))
export const raw = <A, E>(filename: string, statement: (sql: SqlClient) => Effect.Effect<A, E>) =>
  SqlClient.use(statement).pipe(Effect.provide(SqliteLive({ filename })))

export const seedSealed = (value: string, name = "TOKEN") =>
  ThreadStore.use((store) =>
    Effect.gen(function* () {
      const { id } = yield* store.createThread({ agentId: "assistant" })
      yield* store.setEnv(id, name, value, "secret", external)
      return id
    }),
  )

export const rawRows = (sql: SqlClient) =>
  sql<{ thread_id: string; name: string; payload: string; type: string; transfer: number }>`
    SELECT thread_id, name, sealed AS payload, type, transfer FROM thread_env ORDER BY thread_id, name`

const utf8 = new TextEncoder()
const aad = (id: string, name: string) => utf8.encode(JSON.stringify(["spindle/env/v1", id, name]))
// M4-3b fix round 1, F4: a tree's classifications, bound to their own purpose and the root.
const classifiedAad = (root: string) => utf8.encode(JSON.stringify(["spindle/classified/v1", root]))
const aesKey = (key: string) => crypto.subtle.importKey("raw", bytesOf(key), "AES-GCM", false, ["encrypt", "decrypt"])

// These use Web Crypto as an independent wire-format oracle for both platform adapters.
export const referenceSeal = async (key: string, id: string, name: string, value: string) => {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const body = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: aad(id, name), tagLength: 128 },
    await aesKey(key),
    utf8.encode(value),
  )
  return `v1.${base64(new Uint8Array([...iv, ...new Uint8Array(body)]))}`
}
const openWith = async (key: string, additionalData: Uint8Array<ArrayBuffer>, payload: string) => {
  expect(payload, "stored AES-GCM envelope").toMatch(/^v1\./u)
  const body = bytesOf(payload.slice(3))
  expect(base64(body)).toBe(payload.slice(3))
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: body.slice(0, 12), additionalData, tagLength: 128 },
    await aesKey(key),
    body.slice(12),
  )
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(plaintext)
}
export const referenceOpen = async (key: string, id: string, name: string, payload: string) =>
  openWith(key, aad(id, name), payload)

export const referenceOpenClassified = async (key: string, root: string, payload: string) =>
  openWith(key, classifiedAad(root), payload)

export const referenceKeyId = async (key: string) => {
  const mac = await crypto.subtle.importKey("raw", bytesOf(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  const digest = await crypto.subtle.sign("HMAC", mac, utf8.encode("spindle/key-id/v1"))
  return Array.from(new Uint8Array(digest, 0, 16), (b) => b.toString(16).padStart(2, "0")).join("")
}
