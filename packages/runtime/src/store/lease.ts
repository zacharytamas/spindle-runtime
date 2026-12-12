import { Context, Data, Effect } from "effect"
import { BeginTransaction } from "effect/sql/SqlClient"
import type { SqlClient } from "effect/sql/SqlClient"
import { processAlive, processId } from "#platform"
import { nowMicros, unyielding } from "#runtime/store/database.ts"
import type { Holder } from "#runtime/store/model.ts"

// Client API design note rules 1 to 3: the serving process's lease on its database. Every check here runs inside its
// caller's write transaction, so the check and the write that follows commit together. unsettledRuns and leftBehind only
// read.

// Rule 1: set by serve while it builds its supervisor, so that supervisor's holder takes the lease.
export const Serving = Context.Reference<boolean>("spindle/Serving", { defaultValue: () => false })

interface ServeAdmissionRequest {
  readonly holder: Holder
  readonly shouldRelease?: () => boolean
  readonly onAcquired: (release: Effect.Effect<void>) => void
}

// M4-26: set by serve when opening its database so migration, key/project checks, holder/lease admission, and
// project binding commit in one BEGIN IMMEDIATE transaction with no post-migration refusal window.
export const ServeAdmission = Context.Reference<ServeAdmissionRequest | undefined>("spindle/ServeAdmission", {
  defaultValue: () => undefined,
})

// All connections in this process can observe claims held by its supervisors.
export const localHolders = new Set<string>()

// Server rule 23: a tree whose local provider was installed by a holder that has ended is held.
export const holdScripted = (sql: SqlClient, holderId: string | null) =>
  sql`UPDATE threads SET work_held = 1 WHERE script_holder = ${holderId}`

// A deletion that fails leaves the row for observers to find dead. serve reports it (M5-2 fix round 1).
export const releaseHolder = (sql: SqlClient, holder: Holder) =>
  Effect.gen(function* () {
    yield* Effect.ignore(
      sql.withTransaction(
        Effect.andThen(holdScripted(sql, holder.id), sql`DELETE FROM holders WHERE id = ${holder.id}`),
      ),
    )
    if (holder.pid === processId) {
      localHolders.delete(holder.id)
    }
  }).pipe(unyielding)

const startedText = (micros: number) => new Date(Math.floor(micros / 1000)).toISOString()

// Rule 2: a refused command names the server's pid and start time.
class ServerLeased extends Data.TaggedError("ServerLeased")<{
  readonly pid: number
  readonly startedAt: number
}> {
  override get message() {
    return `the server in process ${this.pid}, started ${startedText(this.startedAt)}, holds this database. Use its HTTP routes, or stop that server first.`
  }
}

// Rule 1: a server refuses a database on which another live process runs work.
class DatabaseHeld extends Data.TaggedError("DatabaseHeld")<{ readonly pid: number }> {
  override get message() {
    return `process ${this.pid} runs work on this database, so it cannot be served. Let that command finish, or stop it first.`
  }
}

// Rule 3 and decision 6: only processAlive frees a lease, and time never decides. The lease a holder of this process
// took is its own. M5-2 fix round 2: any other lease under this process's pid is dead, because two live processes of one
// PID namespace never share a pid, so the process that took it has exited, as a server restarted as a container's PID 1
// finds. Any other lease is live while its pid probes alive, so a recycled pid keeps it until that process exits.
// Processes in different PID namespaces that share one file are outside what processAlive decides (ownership M1-6).
const liveLease = (sql: SqlClient, own: ReadonlySet<string>) =>
  Effect.gen(function* () {
    const [lease] = yield* sql<{ holder_id: string; pid: number; started_at: number }>`
      SELECT holder_id, pid, started_at FROM server_lease`
    if (lease === undefined || own.has(lease.holder_id) || lease.pid <= 0 || lease.pid === processId) {
      return undefined
    }
    return (yield* processAlive(lease.pid)) ? lease : undefined
  })

// Rules 1 and 2: a command that runs work or writes recovery state refuses while another process holds a live lease.
export const refuseLease = (sql: SqlClient, own: ReadonlySet<string> = new Set()) =>
  Effect.flatMap(liveLease(sql, own), (lease) =>
    lease ? Effect.fail(new ServerLeased({ pid: lease.pid, startedAt: lease.started_at })) : Effect.void,
  )

// Rule 2: recover checks the lease in its own write transaction, and refuses.
export const refusingLease = <A, E, R>(sql: SqlClient, write: Effect.Effect<A, E, R>) =>
  sql.withTransaction(Effect.andThen(refuseLease(sql), write))

// Rule 2: a repair checks the lease in the write transaction that would commit it, so status reports without repairing.
export const leasedElsewhere = (sql: SqlClient, own: ReadonlySet<string>) =>
  Effect.map(liveLease(sql, own), (lease) => lease !== undefined)

const refuseHolders = (sql: SqlClient) =>
  Effect.gen(function* () {
    for (const { pid } of yield* sql<{ pid: number }>`SELECT DISTINCT pid FROM holders`) {
      if (pid > 0 && pid !== processId && (yield* processAlive(pid))) {
        return yield* new DatabaseHeld({ pid })
      }
    }
  })

// Rule 1: serve finds no live lease and no live holder of another process before it writes its holder. A holder row
// with this process's pid outlived its writer, as recovery reads it (thread ownership, M1c-4 decision 2), because serve
// registers no holder before this check.
export const refuseServe = (sql: SqlClient) => Effect.andThen(refuseLease(sql), refuseHolders(sql))

// M4-26: used both as the read-only preflight before opening a write lock (before WAL switch or migration) and as
// the in-transaction refusal check inside admitAndMigrate's BEGIN IMMEDIATE transaction. A file from before 0003 or
// 0024 lacks holders or server_lease, so only present tables are queried. Wrapping schema discovery and the selected
// ownership check in a BEGIN read snapshot ensures a concurrent serve that migrates and writes server_lease mid-preflight
// cannot expose its new holders row without server_lease; inside admitAndMigrate's BEGIN IMMEDIATE transaction, the
// nested SAVEPOINT sees the committed lease and refuses with ServerLeased rather than DatabaseHeld.
const refusePresentBoth = (sql: SqlClient) =>
  Effect.gen(function* () {
    const rows = yield* sql<{ kind: "lease" | "holder"; pid: number; started_at: number | null }>`
      SELECT 'lease' AS kind, pid, started_at FROM server_lease
      UNION ALL
      SELECT 'holder' AS kind, pid, NULL AS started_at FROM holders`
    for (const row of rows) {
      if (
        row.kind === "lease" &&
        row.started_at !== null &&
        row.pid > 0 &&
        row.pid !== processId &&
        (yield* processAlive(row.pid))
      ) {
        return yield* new ServerLeased({ pid: row.pid, startedAt: row.started_at })
      }
    }
    const seen = new Set<number>()
    for (const row of rows) {
      if (row.kind === "holder" && row.pid > 0 && row.pid !== processId && !seen.has(row.pid)) {
        seen.add(row.pid)
        if (yield* processAlive(row.pid)) {
          return yield* new DatabaseHeld({ pid: row.pid })
        }
      }
    }
  })

export const refuseServeIfPresent = (sql: SqlClient) =>
  sql
    .withTransaction(
      Effect.gen(function* () {
        const tables = yield* sql<{ name: string }>`SELECT name FROM sqlite_schema WHERE type = 'table'
          AND name IN ('server_lease', 'holders')`
        const names = new Set(tables.map((table) => table.name))
        if (names.has("server_lease") && names.has("holders")) {
          yield* refusePresentBoth(sql)
          return
        }
        if (names.has("server_lease")) {
          yield* refuseLease(sql)
        }
        if (names.has("holders")) {
          yield* refuseHolders(sql)
        }
      }),
    )
    .pipe(Effect.provideService(BeginTransaction, "BEGIN"), unyielding)

// M5-2 fix round 2: the runs a server's holder still claims, read just before that holder's release. The server's live
// lease keeps every other process from settling them, so each one found is a run whose settlement did not commit.
export const unsettledRuns = (sql: SqlClient, holderId: string) =>
  Effect.map(
    sql<{ id: string }>`SELECT id FROM threads WHERE run_state = 'running' AND holder_id = ${holderId} ORDER BY id`,
    (threads) => threads.map((thread) => `its run on thread ${thread.id} did not settle`),
  )

// Fix round 1, finding 2: the rows a server's shutdown left, read after its supervisor closed. A writer that holds the
// database past the busy timeout keeps out the holder deletion, and with it the lease's.
export const leftBehind = (sql: SqlClient, holderId: string) =>
  Effect.gen(function* () {
    const holder = yield* sql`SELECT 1 FROM holders WHERE id = ${holderId}`
    const lease = yield* sql`SELECT 1 FROM server_lease WHERE holder_id = ${holderId}`
    return [...(holder.length ? ["its holder row remains"] : []), ...(lease.length ? ["its lease remains"] : [])]
  })

// Rule 3: serve's lease replaces a dead one in the transaction that checked it. It references its holder row, so the
// transaction that deletes that row deletes the lease too.
export const writeLease = (sql: SqlClient, holder: Holder) =>
  Effect.gen(function* () {
    yield* sql`DELETE FROM server_lease`
    const lease = { slot: 1, holder_id: holder.id, pid: holder.pid, started_at: yield* nowMicros }
    yield* sql`INSERT INTO server_lease ${sql.insert(lease)}`
  })

/** @internal */
export type { ServerLeased, DatabaseHeld }
