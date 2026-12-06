import { Context, Effect, Layer } from "effect"
import * as Migrator from "effect/sql/Migrator"
import { SqlClient } from "effect/sql/SqlClient"
import { database, marked } from "#runtime/store/database.ts"
import { FileStore, makeFileStore } from "#runtime/store/FileStore.ts"
import { MessageStore, makeMessageStore } from "#runtime/store/MessageStore.ts"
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
import { makeRunStore, RunStore } from "#runtime/store/RunStore.ts"
import { makeSubagentStore, SubagentStore } from "#runtime/store/SubagentStore.ts"
import { makeThreadStore, ThreadStore } from "#runtime/store/ThreadStore.ts"

const migrate = Migrator.make({})({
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
})

export type Stores = ThreadStore | MessageStore | RunStore | FileStore | SubagentStore

export const layer = Layer.effectContext(
  Effect.gen(function* () {
    const sql = yield* SqlClient
    // Both pragmas are per connection, and both SQLite clients hold one connection.
    yield* sql`PRAGMA foreign_keys = ON`
    yield* sql`PRAGMA synchronous = FULL`
    yield* migrate

    const db = database(marked(sql))
    return Context.make(ThreadStore, makeThreadStore(db)).pipe(
      Context.add(MessageStore, makeMessageStore(db)),
      Context.add(RunStore, makeRunStore(db)),
      Context.add(FileStore, makeFileStore(db)),
      Context.add(SubagentStore, makeSubagentStore(db)),
    )
  }),
)
