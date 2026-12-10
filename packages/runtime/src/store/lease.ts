import { Context, Data, Effect } from "effect"
import type { SqlClient } from "effect/sql/SqlClient"
import { processAlive, processId } from "#platform"
import { nowMicros } from "#runtime/store/database.ts"
import type { Holder } from "#runtime/store/model.ts"

// Client API design note rules 1 to 3: the serving process's lease on its database. Every check here runs inside its
// caller's write transaction, so the check and the write that follows commit together. unsettledRuns and leftBehind only
// read.

// Rule 1: set by serve while it builds its supervisor, so that supervisor's holder takes the lease.
export const Serving = Context.Reference<boolean>("spindle/Serving", { defaultValue: () => false })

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

// M4-26: serve reads the same refusal when it opens its file, before the open switches the journal mode, moves an older
// migration record, migrates, or binds the project, so a refused serve writes nothing. It only reads, outside any
// transaction, and reads only the tables the file has: one from before 0003 or 0024 lacks holders or server_lease.
// refuseServe in acquireHolder's write transaction stays the check that decides.
export const refuseServeIfPresent = (sql: SqlClient) =>
  Effect.gen(function* () {
    const tables = yield* sql<{ name: string }>`SELECT name FROM sqlite_schema WHERE type = 'table'
      AND name IN ('server_lease', 'holders')`
    const names = new Set(tables.map((table) => table.name))
    if (names.has("server_lease")) {
      yield* refuseLease(sql)
    }
    if (names.has("holders")) {
      yield* refuseHolders(sql)
    }
  })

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
