import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { sealRequestField } from "#runtime/store/sealed.ts"

// Renaming the columns prevents an older writer from reintroducing plaintext after the upgrade.
// Even an empty table can have earlier inputs in free pages or the WAL. Only a new file can skip the scrub.
export const sealRequests = (created: boolean) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient
    yield* sql`ALTER TABLE env_requests RENAME COLUMN input_json TO sealed_input`
    yield* sql`ALTER TABLE env_requests RENAME COLUMN validated_json TO sealed_validated`
    yield* sql`UPDATE env_requests SET sealed_input = '', sealed_validated = '', sealed_values = NULL
      WHERE status <> 'pending'`
    // Keep only one request in memory at a time, including when the arguments are large.
    let after: string | undefined
    while (true) {
      const [row] = yield* sql<{ id: string; sealed_input: string; sealed_validated: string }>`
        SELECT id, sealed_input, sealed_validated FROM env_requests
        WHERE status = 'pending' AND ${after === undefined ? sql`id >= ''` : sql`id > ${after}`} ORDER BY id LIMIT 1`
      if (row === undefined) {
        break
      }
      yield* sql`UPDATE env_requests SET
        sealed_input = ${sealRequestField(sql, row.id, "input", row.sealed_input)},
        sealed_validated = ${sealRequestField(sql, row.id, "validated", row.sealed_validated)}
        WHERE id = ${row.id}`
      after = row.id
    }
    if (!created) {
      yield* sql`UPDATE binding SET scrubbed = 0`
    }
  })
