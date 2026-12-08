import { Clock, Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { processKey } from "#runtime/store/sealed.ts"
import { body } from "#runtime/test/server/app.ts"

// Independent input for the reader, boot and cleanup tests. The producer tests run against migrations alone.
const pendingSchema = `CREATE TABLE IF NOT EXISTS env_requests (
  id TEXT PRIMARY KEY, parent_id TEXT NOT NULL, owner_agent TEXT NOT NULL, owner_flow TEXT,
  side TEXT NOT NULL, relationship TEXT NOT NULL, target TEXT NOT NULL, scope_json TEXT NOT NULL,
  input_json TEXT NOT NULL, validated_json TEXT NOT NULL,
  status TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, sealed_values TEXT
)`

export const payload = (topic = "  original topic  ") => ({
  agent: "work",
  name: "original name",
  arguments: { topic },
})
export const dayMicros = 86_400_000_000
const pendingRow = (parent: string, now: number, owner: string | null = null) => ({
  id: crypto.randomUUID(),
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
  input_json: JSON.stringify(payload()),
  validated_json: JSON.stringify({ topic: "original topic" }),
  status: "pending",
  created_at: now,
  expires_at: now + dayMicros,
  sealed_values: null,
})

export const seedPending = Effect.fn(function* seedPending(parent: string, owner: string | null = null) {
  const sql = yield* SqlClient
  yield* sql.unsafe(pendingSchema)
  const row = pendingRow(parent, (yield* Clock.currentTimeMillis) * 1000, owner)
  yield* sql`INSERT INTO env_requests ${sql.insert(row)}`
  return row
})

export const requestStatus = (id: string) =>
  SqlClient.use(
    (sql) => sql<{ status: string; sealed_values: string | null }>`
    SELECT status, sealed_values FROM env_requests WHERE id=${id}`
  )

export const children = (id: string) =>
  SqlClient.use(
    (sql) => sql<{ id: string }>`
  SELECT id FROM threads WHERE parent_id=${id} ORDER BY rowid`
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
        new TextEncoder().encode(JSON.stringify(values))
      )
      return `v1.${btoa(String.fromCharCode(...iv, ...new Uint8Array(bytes)))}`
    },
    open: async (sealed: string) => {
      if (!sealed.startsWith("v1.")) {
        throw new Error("Missing v1 request envelope")
      }
      const bytes = Uint8Array.from(atob(sealed.slice(3)), (c) => c.charCodeAt(0))
      const plain = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: bytes.slice(0, 12), additionalData },
        key,
        bytes.slice(12)
      )
      return JSON.parse(new TextDecoder().decode(plain))
    },
  }
}

// A pending request whose envelope a transaction staged and left, sealed with the in-memory store's key.
export const staged = Effect.fn(function* staged(id: string, owner: string | null = null, value = crypto.randomUUID()) {
  const row = yield* seedPending(id, owner)
  const envelope = yield* Effect.promise(async () =>
    (await requestCipher(row.id, processKey)).seal({ BOOT_VALUE: value })
  )
  yield* SqlClient.use((sql) => sql`UPDATE env_requests SET sealed_values=${envelope} WHERE id=${row.id}`)
  return { ...row, envelope }
})
