import { Clock, Context, Data, Effect, Layer, Schedule } from "effect"
import * as Migrator from "effect/sql/Migrator"
import { SqlClient } from "effect/sql/SqlClient"
import { processId } from "#platform"
import { database, marked, unyielding } from "#runtime/store/database.ts"
import type { Database } from "#runtime/store/database.ts"
import { FileStore, makeFileStore } from "#runtime/store/FileStore.ts"
import { InvocationRounds, makeInvocationRounds } from "#runtime/store/invocation-rounds.ts"
import * as lease from "#runtime/store/lease.ts"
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
import { sealEnvironment } from "#runtime/store/migrations/0017_sealed_env.ts"
import durableWork from "#runtime/store/migrations/0018_durable_work.ts"
import envOrigin from "#runtime/store/migrations/0019_env_origin.ts"
import apiKeys from "#runtime/store/migrations/0020_api_keys.ts"
import classified from "#runtime/store/migrations/0021_classified.ts"
import effects from "#runtime/store/migrations/0022_effects.ts"
import envRequests from "#runtime/store/migrations/0023_env_requests.ts"
import serverLease from "#runtime/store/migrations/0024_server_lease.ts"
import owners from "#runtime/store/migrations/0025_owners.ts"
import messageOrder from "#runtime/store/migrations/0026_message_order.ts"
import listing from "#runtime/store/migrations/0027_listing.ts"
import clientSend from "#runtime/store/migrations/0028_client_send.ts"
import stop from "#runtime/store/migrations/0029_stop.ts"
import deletion from "#runtime/store/migrations/0030_deletion.ts"
import deletionRoots from "#runtime/store/migrations/0031_deletion_roots.ts"
import modelCalls from "#runtime/store/migrations/0032_model_calls.ts"
import skills from "#runtime/store/migrations/0033_skills.ts"
import invocationRounds from "#runtime/store/migrations/0034_invocation_rounds.ts"
import { sealRequests } from "#runtime/store/migrations/0035_sealed_requests.ts"
import roundOwnerStarted from "#runtime/store/migrations/0036_round_owner_started.ts"
import { makeModelCallStore, ModelCallStore } from "#runtime/store/ModelCallStore.ts"
import { makeRunStore, RunStore } from "#runtime/store/RunStore.ts"
import { bindProject, checkBinding, checkProject, keyed, processKey } from "#runtime/store/sealed.ts"
import { makeSkillStore, SkillStore } from "#runtime/store/SkillStore.ts"
import { makeSubagentStore, SubagentStore } from "#runtime/store/SubagentStore.ts"
import { makeThreadStore, ThreadStore } from "#runtime/store/ThreadStore.ts"

// Fix round 2, item A: a run applies 0001 only when its transaction, which holds the write lock, found no schema, so that
// run's 0017 records the new file's scrub as done in the same commit, and its 0035 leaves that record as it is.
const migrate = Effect.suspend(() => {
  let created = false
  return Migrator.make({})({
    loader: Migrator.fromRecord({
      "0001_threads": Effect.andThen(
        threads,
        Effect.sync(() => {
          created = true
        }),
      ),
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
      "0017_sealed_env": Effect.suspend(() => sealEnvironment(created)),
      "0018_durable_work": durableWork,
      "0019_env_origin": envOrigin,
      "0020_api_keys": apiKeys,
      "0021_classified": classified,
      "0022_effects": effects,
      "0023_env_requests": envRequests,
      "0024_server_lease": serverLease,
      "0025_owners": owners,
      "0026_message_order": messageOrder,
      "0027_listing": listing,
      "0028_client_send": clientSend,
      "0029_stop": stop,
      "0030_deletion": deletion,
      "0031_deletion_roots": deletionRoots,
      "0032_model_calls": modelCalls,
      "0033_skills": skills,
      "0034_invocation_rounds": invocationRounds,
      "0035_sealed_requests": Effect.suspend(() => sealRequests(created)),
      "0036_round_owner_started": roundOwnerStarted,
    }),
    // Design note rule 34 and M5-2 fix round 1, finding 1: an older CLI reads its own record table, finds it empty, and
    // fails creating threads again.
    table: "spindle_schema_migrations",
  })
})

// Rule 34: before migrating, the record of a database an older CLI migrated moves. M5-2 fix round 1, finding 1: it moves
// again from spindle_migrations, so a CLI from before the server lease cannot open a file this one opened, and cannot
// run, serve, or recover beside a server. A record that an older CLI left empty after failing on a moved database stays
// where it is. Of two older records, spindle_migrations is the newer one.
const moveRecord = (sql: SqlClient) =>
  Effect.gen(function* () {
    const tables = yield* sql<{ name: string }>`SELECT name FROM sqlite_schema WHERE type = 'table'
      AND name IN ('effect_sql_migrations', 'spindle_migrations', 'spindle_schema_migrations')`
    const names = new Set(tables.map((table) => table.name))
    const older = ["spindle_migrations", "effect_sql_migrations"].find((name) => names.has(name))
    if (older && !names.has("spindle_schema_migrations")) {
      yield* sql`ALTER TABLE ${sql(older)} RENAME TO spindle_schema_migrations`
    }
  })

type ServeAdmissionValue = ReturnType<typeof lease.ServeAdmission.defaultValue>

// M4-8 & M4-26: the move, the migrator's CREATE TABLE IF NOT EXISTS of its record, its migrations, the post-migration
// key/project checks, and (under ServeAdmission) holder/lease admission and project binding all commit in one BEGIN
// IMMEDIATE write transaction, so no other open runs between them and any refusal or failed migration rolls back cleanly
// before walMode or scrub runs. The migrator's own transaction nests as a savepoint.
const admitAndMigrate = (
  sql: SqlClient,
  serving: boolean,
  projectRoot: string | undefined,
  serveAdmission: ServeAdmissionValue,
) => {
  const work = sql.withTransaction(
    Effect.gen(function* () {
      if (serving) {
        yield* lease.refuseServeIfPresent(sql)
      }
      yield* moveRecord(sql)
      yield* migrate
      yield* checkBinding(sql, "after")
      yield* checkProject(sql, projectRoot)
      if (serveAdmission !== undefined) {
        yield* sql`INSERT INTO holders ${sql.insert({ ...serveAdmission.holder })}`
        yield* lease.writeLease(sql, serveAdmission.holder)
        if (projectRoot !== undefined) {
          yield* bindProject(sql, projectRoot)
        }
      }
    }),
  )
  if (serveAdmission === undefined) {
    return work
  }
  let released = false
  const release = Effect.suspend(() => {
    if (released || !(serveAdmission.shouldRelease?.() ?? true)) {
      return Effect.void
    }
    released = true
    return lease.releaseHolder(sql, serveAdmission.holder)
  })
  return Effect.acquireRelease(
    Effect.gen(function* () {
      yield* work
      if (serveAdmission.holder.pid === processId) {
        lease.localHolders.add(serveAdmission.holder.id)
      }
      serveAdmission.onAcquired(release)
    }).pipe(unyielding),
    () => release,
  )
}

// Rule 35 and audit fix round 1, finding 1: 0017 and 0035 seal rows in place. Plain text can remain in free page
// space and in WAL frames. VACUUM rebuilds the file from the live rows, and a TRUNCATE checkpoint empties the WAL.
// binding.scrubbed records that both finished, so an open after a crash between migration and cleanup runs it
// again. Recheck 1: a reader that holds a transaction past the busy timeout leaves the checkpoint unfinished, so the
// open refuses rather than report success with legacy bytes on disk, and the next open scrubs again.
class ScrubUnfinished extends Data.TaggedError("ScrubUnfinished") {
  override get message() {
    return "another connection holds a read transaction on the database, so Spindle could not finish removing the plain text that encryption replaced. Close that connection and run the command again."
  }
}

// Fix round 2, item A: 0017 commits a file its own migrator run created as scrubbed, so a peer that reads during that
// file's first open does not make it refuse. Each upgrade to 0017 or 0035 scrubs even empty tables.
const scrub = (sql: SqlClient) =>
  Effect.gen(function* () {
    const [binding] = yield* sql<{ scrubbed: number }>`SELECT scrubbed FROM binding`
    if (binding?.scrubbed !== 0) {
      return
    }
    yield* sql`VACUUM`
    const [checkpoint] = yield* sql<{ busy: number }>`PRAGMA wal_checkpoint(TRUNCATE)`
    if (checkpoint?.busy !== 0) {
      return yield* new ScrubUnfinished()
    }
    yield* sql`UPDATE binding SET scrubbed = 1`
  })

// Audit finding 10: a command opens its file without changing the journal mode and switches to WAL only once the key
// and project checks admit the open, so a refused open writes nothing. SQLite can report the switch busy without
// waiting, so it is retried. Fix round 2, item D: as the drivers bound their own switch, the retries and each try's
// native busy wait share one monotonic deadline, the connection's busy timeout. Quality review, finding 4: the timeout is
// restored however the switch ends, so a caller that supplied the connection keeps its own.
const walMode = (sql: SqlClient) =>
  Effect.gen(function* () {
    const [{ timeout } = { timeout: 5000 }] = yield* sql<{ timeout: number }>`PRAGMA busy_timeout`
    const deadline = (yield* Clock.monotonicTimeNanos) + BigInt(timeout) * 1_000_000n
    const remaining = Effect.map(Clock.monotonicTimeNanos, (now) => Math.max(0, Number((deadline - now) / 1_000_000n)))
    yield* remaining.pipe(
      Effect.flatMap((millis) => sql.unsafe(`PRAGMA busy_timeout = ${millis}`)),
      Effect.andThen(sql`PRAGMA journal_mode = WAL`),
      Effect.retry({
        while: (error) => error.reason._tag === "LockTimeoutError" && Effect.map(remaining, (millis) => millis > 0),
        schedule: Schedule.spaced("10 millis"),
      }),
      Effect.ensuring(Effect.ignore(sql.unsafe(`PRAGMA busy_timeout = ${timeout}`))),
    )
  })

export type Stores = ThreadStore | MessageStore | RunStore | FileStore | SubagentStore | ModelCallStore | SkillStore

const stores = (db: Database) =>
  Context.make(ThreadStore, makeThreadStore(db)).pipe(
    Context.add(MessageStore, makeMessageStore(db)),
    Context.add(RunStore, makeRunStore(db)),
    Context.add(FileStore, makeFileStore(db)),
    Context.add(SubagentStore, makeSubagentStore(db)),
    Context.add(ModelCallStore, makeModelCallStore(db)),
    Context.add(SkillStore, makeSkillStore(db)),
    Context.add(InvocationRounds, makeInvocationRounds(db)),
  )

// Audit finding 9: records the project root of a file that has none. A command runs it once its project has loaded, so
// a project that fails to load binds nothing. A database opened without a root binds nothing.
export class ProjectBinding extends Context.Service<
  ProjectBinding,
  { readonly bind: Effect.Effect<void, Effect.Error<ReturnType<typeof bindProject>>> }
>()("spindle/ProjectBinding") {}

// Design note rules 33 and 34: the stores of a database sealed with key. A bound file refuses another key before any
// statement writes, and binding is compared again after migrating, so of two first opens that race on the migrator's
// transaction, the one that waited refuses. Server rule 23: a command that loads a project checks its root before and
// after migrating, and binds it through ProjectBinding.
export const sealedLayer = (key: Uint8Array, projectRoot?: string) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const sql = keyed(yield* SqlClient, key)
      // Both pragmas are per connection, and both SQLite clients hold one connection.
      yield* sql`PRAGMA foreign_keys = ON`
      yield* sql`PRAGMA synchronous = FULL`
      yield* checkBinding(sql, "before")
      yield* checkProject(sql, projectRoot)
      const serveAdmission = yield* lease.ServeAdmission
      const serving = (yield* lease.Serving) || serveAdmission !== undefined
      // M4-26: a serve another process's work refuses writes nothing to the file. Checking before admitAndMigrate
      // skips acquiring a write lock on an already-held DB, and rechecking inside admitAndMigrate's BEGIN IMMEDIATE
      // closes the race across migration, key/project checks, holder/lease admission, and project binding.
      if (serving) {
        yield* lease.refuseServeIfPresent(sql)
      }
      yield* admitAndMigrate(sql, serving, projectRoot, serveAdmission)
      yield* walMode(sql)
      yield* scrub(sql)
      const bind = projectRoot === undefined ? Effect.void : bindProject(sql, projectRoot)
      return Context.add(stores(database(keyed(marked(sql), key))), ProjectBinding, { bind })
    }),
  )

// A database opened without settings, as a :memory: database is, seals with the process's own key (rule 33).
export const layer = sealedLayer(processKey)

/** @internal */
export type { ScrubUnfinished }
