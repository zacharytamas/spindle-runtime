import type { ThreadUser } from "@standardagents/spec"
import { Effect } from "effect"
import type { SqlClient } from "effect/sql/SqlClient"
import { sha256Hex } from "#platform"
import { nowMicros } from "#runtime/store/database.ts"

// Server design note rules 8 to 10 and decision 1: API keys. A key has 256 bits of entropy, so a plain SHA-256 names it,
// and a lookup by digest needs no constant-time comparison. Only the digest is stored.

const hex = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")

// M4-3b fix round 3, F7: synchronous, so a request's caller resolves within the turn of the event loop it arrived in.
const digest = (credential: string) => Effect.sync(() => sha256Hex(credential))

// Stores a fresh key's digest under name and returns the credential, or undefined when the name is taken.
export const addKey = (sql: SqlClient, name: string) =>
  Effect.gen(function* addKey() {
    const credential = hex(crypto.getRandomValues(new Uint8Array(32)))
    const hash = yield* digest(credential)
    const rows = yield* sql`INSERT INTO api_keys (name, hash, created_at) VALUES (${name}, ${hash}, ${yield* nowMicros})
      ON CONFLICT (name) DO NOTHING RETURNING name`
    return rows.length === 1 ? credential : undefined
  })

// Whether a live key had that name. A revoked key stays revoked.
export const revokeKey = (sql: SqlClient, name: string) =>
  Effect.gen(function* revokeKey() {
    const rows = yield* sql`UPDATE api_keys SET revoked_at = ${yield* nowMicros}
      WHERE name = ${name} AND revoked_at IS NULL RETURNING name`
    return rows.length === 1
  })

// Rule 8: the caller a credential names, read on every request, so a revocation another process committed applies to
// the next request.
export const keyCaller = (sql: SqlClient, credential: string) =>
  Effect.gen(function* keyCaller() {
    const hash = yield* digest(credential)
    const [row] = yield* sql<{ name: string }>`SELECT name FROM api_keys WHERE hash = ${hash} AND revoked_at IS NULL`
    return row === undefined ? null : ({ id: `key:${row.name}`, username: row.name, role: "api" } satisfies ThreadUser)
  })
