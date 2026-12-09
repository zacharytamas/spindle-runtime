import { Effect } from "effect"
import * as Migrator from "effect/sql/Migrator"
import { SqlClient } from "effect/sql/SqlClient"
import threads from "#runtime/store/migrations/0001_threads.ts"
import revisions from "#runtime/store/migrations/0002_revision.ts"
import claims from "#runtime/store/migrations/0003_claims.ts"
import admission from "#runtime/store/migrations/0004_message_admission.ts"
import resultPrompt from "#runtime/store/migrations/0005_result_prompt.ts"
import waitingSenders from "#runtime/store/migrations/0006_waiting_senders.ts"
import sessionTurns from "#runtime/store/migrations/0007_session_turns.ts"
import handlerDelivery from "#runtime/store/migrations/0008_handler_delivery.ts"
import queueAgent from "#runtime/store/migrations/0009_queue_agent.ts"
import threadEnv from "#runtime/store/migrations/0010_thread_env.ts"
import handoffEntry from "#runtime/store/migrations/0011_handoff_entry.ts"
import files from "#runtime/store/migrations/0012_files.ts"
import subagents from "#runtime/store/migrations/0013_subagents.ts"
import subagentWaits from "#runtime/store/migrations/0014_subagent_waits.ts"
import envTransfer from "#runtime/store/migrations/0015_env_transfer.ts"
import waitWaiters from "#runtime/store/migrations/0016_wait_waiters.ts"
import { sealEnvironment } from "#runtime/store/migrations/0017_sealed_env.ts"
import durableWork from "#runtime/store/migrations/0018_durable_work.ts"
import envOrigin from "#runtime/store/migrations/0019_env_origin.ts"
import apiKeys from "#runtime/store/migrations/0020_api_keys.ts"
import classified from "#runtime/store/migrations/0021_classified.ts"
import effects from "#runtime/store/migrations/0022_effects.ts"
import envRequests from "#runtime/store/migrations/0023_env_requests.ts"

// Freeze the record move and the migrator that every command of the CLI at 99d79652, the last before the server lease,
// runs when it opens a file. 0001 runs first on an empty record, so 0017's scrub flag never decides a test here.
export const openPreLease = Effect.gen(function* () {
  const sql = yield* SqlClient
  yield* sql.withTransaction(
    Effect.gen(function* () {
      const tables = yield* sql<{ name: string }>`SELECT name FROM sqlite_schema
        WHERE type = 'table' AND name IN ('effect_sql_migrations', 'spindle_migrations')`
      if (tables.length === 1 && tables[0]?.name === "effect_sql_migrations") {
        yield* sql`ALTER TABLE effect_sql_migrations RENAME TO spindle_migrations`
      }
    }),
  )
  return yield* Migrator.make({})({
    loader: Migrator.fromRecord({
      "0001_threads": threads,
      "0002_revision": revisions,
      "0003_claims": claims,
      "0004_message_admission": admission,
      "0005_result_prompt": resultPrompt,
      "0006_waiting_senders": waitingSenders,
      "0007_session_turns": sessionTurns,
      "0008_handler_delivery": handlerDelivery,
      "0009_queue_agent": queueAgent,
      "0010_thread_env": threadEnv,
      "0011_handoff_entry": handoffEntry,
      "0012_files": files,
      "0013_subagents": subagents,
      "0014_subagent_waits": subagentWaits,
      "0015_env_transfer": envTransfer,
      "0016_wait_waiters": waitWaiters,
      "0017_sealed_env": sealEnvironment(false),
      "0018_durable_work": durableWork,
      "0019_env_origin": envOrigin,
      "0020_api_keys": apiKeys,
      "0021_classified": classified,
      "0022_effects": effects,
      "0023_env_requests": envRequests,
    }),
    table: "spindle_migrations",
  })
})
