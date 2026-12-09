import { Effect } from "effect"
import * as Migrator from "effect/sql/Migrator"
import { SqlClient } from "effect/sql/SqlClient"
import lease from "#runtime/store/migrations/0024_server_lease.ts"
import owners from "#runtime/store/migrations/0025_owners.ts"
import messageOrder from "#runtime/store/migrations/0026_message_order.ts"
import listing from "#runtime/store/migrations/0027_listing.ts"
import clientSend from "#runtime/store/migrations/0028_client_send.ts"
import { openPreLease } from "#runtime/test/store/pre-lease-fixture.ts"

export const openSchema28 = Effect.gen(function* () {
  const sql = yield* SqlClient
  yield* openPreLease
  yield* sql`ALTER TABLE spindle_migrations RENAME TO spindle_schema_migrations`
  yield* Migrator.make({})({
    table: "spindle_schema_migrations",
    loader: Migrator.fromRecord({
      "0024_server_lease": lease,
      "0025_owners": owners,
      "0026_message_order": messageOrder,
      "0027_listing": listing,
      "0028_client_send": clientSend,
    }),
  })
})
