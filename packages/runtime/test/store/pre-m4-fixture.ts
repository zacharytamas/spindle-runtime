import * as Migrator from "effect/sql/Migrator"
import type { SqlClient } from "effect/sql/SqlClient"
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

// Freeze the migration list used by the CLI at 65e410d2, whose files hold plain text.
export const openPreM4 = Migrator.make({})({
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
  }),
  table: "spindle_schema_migrations",
})

// ThreadStore.getEnv and the setEnv upsert at 65e410d2, on a connection kept open across activation.
export const oldEnvironment = (sql: SqlClient, id: string, name: string) => ({
  read: sql`SELECT
    CASE WHEN instr(CAST(name AS BLOB), x'00') > 0 THEN CAST(name AS BLOB) ELSE name END AS name,
    CASE WHEN instr(CAST(value AS BLOB), x'00') > 0 THEN CAST(value AS BLOB) ELSE value END AS value,
    type, transfer FROM thread_env WHERE thread_id=${id} AND name=${name}`,
  write: (value: string) => sql`INSERT INTO thread_env (thread_id,name,value,type)
    VALUES (${id},${name},${value},'secret') ON CONFLICT (thread_id,name) DO UPDATE
    SET value=excluded.value, type=coalesce(${null},thread_env.type) RETURNING type,transfer`,
})
