import { Clock, Effect, Result } from "effect"
import { Base64 } from "effect/encoding"
import { SqlClient } from "effect/sql/SqlClient"
import { processKey, sealRequestField } from "#runtime/store/sealed.ts"
import { body } from "#runtime/test/server/app.ts"

// Independent input for the reader, boot and cleanup tests. The producer tests run against migrations alone.
export const payload = (topic = "  original topic  ") => ({
  agent: "work",
  name: "original name",
  arguments: { topic },
})
export const dayMicros = 86_400_000_000
export const seedPending = Effect.fn(function* (parent: string, owner: string | null = null) {
  const sql = yield* SqlClient
  const id = crypto.randomUUID()
  const now = (yield* Clock.currentTimeMillis) * 1000
  const row = {
    id,
    parent_id: parent,
    owner_agent: "bootstrap_parent",
    owner_flow: owner,
    side: "a",
    relationship: "work",
    target: "bootstrap_worker",
    scope_json: JSON.stringify({
      handoff: null,
      prompt: null,
      tool: null,
      edges: [{ path: ["work"], side: "a", names: ["BOOT_VALUE"] }],
    }),
    sealed_input: sealRequestField(sql, id, "input", JSON.stringify(payload())),
    sealed_validated: sealRequestField(sql, id, "validated", JSON.stringify({ topic: "original topic" })),
    status: "pending",
    created_at: now,
    expires_at: now + dayMicros,
    sealed_values: null,
  }
  yield* sql`INSERT INTO env_requests ${sql.insert(row)}`
  return row
})

export const requestStatus = (id: string) =>
  SqlClient.use(
    (sql) => sql<{ status: string; sealed_values: string | null }>`
    SELECT status, sealed_values FROM env_requests WHERE id=${id}`,
  )

export const children = (id: string) =>
  SqlClient.use(
    (sql) => sql<{ id: string }>`
  SELECT id FROM threads WHERE parent_id=${id} ORDER BY rowid`,
  )

export const posted = (headers: Record<string, string>, values: Record<string, unknown>) => ({
  method: "POST",
  headers: { ...headers, "content-type": "application/json" },
  body: JSON.stringify({ values }),
})
export const conflict = body("env_request_conflict", "Variable request can no longer be completed.")
export const gone = body("env_request_expired", "Variable request expired.")
export const invalidValues = body("invalid_variables", "Invalid variable values.")

// The v1 frame shared with thread_env is nonce || ciphertext || GCM tag. Its purpose and request id differ.
export const requestCipher = async (id: string, raw: Uint8Array) => {
  const key = await crypto.subtle.importKey("raw", Uint8Array.from(raw), "AES-GCM", false, ["encrypt", "decrypt"])
  const additionalData = new TextEncoder().encode(JSON.stringify(["spindle/env-request/v1", id]))
  return {
    seal: async (values: Record<string, string>) => {
      const iv = crypto.getRandomValues(new Uint8Array(12))
      const bytes = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData },
        key,
        new TextEncoder().encode(JSON.stringify(values)),
      )
      return `v1.${Base64.encode(Uint8Array.of(...iv, ...new Uint8Array(bytes)))}`
    },
    open: async (sealed: string) => {
      if (!sealed.startsWith("v1.")) {
        throw new Error("Missing v1 request envelope")
      }
      const bytes = Result.getOrThrow(Base64.decode(sealed.slice(3)))
      const plain = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: bytes.slice(0, 12), additionalData },
        key,
        bytes.slice(12),
      )
      return JSON.parse(new TextDecoder().decode(plain))
    },
  }
}

// A pending request whose envelope a transaction staged and left, sealed with the in-memory store's key.
export const staged = Effect.fn(function* (id: string, owner: string | null = null, value = crypto.randomUUID()) {
  const row = yield* seedPending(id, owner)
  const envelope = yield* Effect.promise(async () =>
    (await requestCipher(row.id, processKey)).seal({ BOOT_VALUE: value }),
  )
  yield* SqlClient.use((sql) => sql`UPDATE env_requests SET sealed_values=${envelope} WHERE id=${row.id}`)
  return { ...row, envelope }
})
